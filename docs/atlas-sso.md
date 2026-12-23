# Atlas SSO for OpenSign (sign.agov.app)

Self-hosted OpenSign (free edition) ships no SSO — it is a SaaS-only feature
("first party" runtime config + a removed client login flow). This branch is
the Atlas internal patch (AGPL, internal use) that restores a standard OIDC
authorization-code flow against **Authentik** (`auth.agov.app`), following the
same pattern used for Mattermost and Twenty.

## Architecture

```text
Login page ──"Sign in with SSO"──> Parse.Cloud ssoState (HMAC-signed state, 10min TTL)
        │
        └─> redirect auth.agov.app/application/o/authorize/?client_id=opensign
            &redirect_uri=https://sign.agov.app/sso&response_type=code&scope=openid email profile
                        │  (user authenticates at Authentik / Entra ID)
        ┌───────────────┘
/sso (SSOVerify.jsx) <── 302 ?code&state
        │
        └─> Parse.Cloud ssoSign {code, state}
              ├─ verify state (HMAC MASTER_KEY)
              ├─ POST token endpoint (client_secret from env) -> access_token
              ├─ GET userinfo -> email (must match SSO_EMAIL_DOMAINS)
              ├─ link authData.sso to _User (create if missing)
              ├─ POST /login with authData (runs SSOAuth adapter -> userinfo)
              └─ provision contracts_Users + partners_Tenant (same as usersignup)
        │
        └─> users/me + Parse.User.become + localStorage + navigate dashboard
```

## Patch surface

- `apps/OpenSignServer/cloud/parsefunction/ssoSignin.js` (new) — `ssoSign`
- `apps/OpenSignServer/cloud/main.js` — registers `ssoSign` + `ssoState`
- `apps/OpenSignServer/auth/authadapter.js` — `SSO_USERINFO_URL` override +
  accepts `sub` (Authentik sub_mode=user_email) in userinfo validation
- `apps/OpenSign/src/pages/SSOVerify.jsx` (new) — OIDC callback page at `/sso`
- `apps/OpenSign/src/pages/Login.jsx` — SSO button, gated by runtime config
- `apps/OpenSign/src/App.jsx` — `/sso` route

## Runtime toggle (no rebuild needed)

The button appears only when `window.RUNTIME_CONFIG` enables it; the client
entrypoint builds that from the container env `APP_RUNTIME_CONFIG_BASE64`
(base64url JSON):

```json
{"schemaVersion":1,"brandKey":"opensign","features":{"sso":true},
 "auth":{"ssoAuthorizationUrl":"https://auth.agov.app/application/o/authorize/",
         "ssoAudience":"opensign","ssoCallbackUrl":"https://sign.agov.app/sso"}}
```

Server envs (ECS task definition):

- `SSO_TOKEN_URL=https://auth.agov.app/application/o/token/`
- `SSO_USERINFO_URL=https://auth.agov.app/application/o/userinfo/`
- `SSO_CLIENT_ID=opensign`
- `SSO_CLIENT_SECRET` → SSM `/clm/opensign/SSO_CLIENT_SECRET` (SecureString)
- `SSO_REDIRECT_URI=https://sign.agov.app/sso`
- `SSO_EMAIL_DOMAINS=atlasgov.com`
- `SSO_DEFAULT_COMPANY=Atlas Governance`

## Deploy

```bash
ECR=136770599935.dkr.ecr.us-east-2.amazonaws.com
TAG=atlas-<short-sha>
docker buildx build --platform linux/amd64 -t $ECR/opensign-client:$TAG \
  -f apps/OpenSign/Dockerhubfile --load . && docker push $ECR/opensign-client:$TAG
docker buildx build --platform linux/amd64 -t $ECR/opensign-server:$TAG \
  -f apps/OpenSignServer/Dockerhubfile --load . && docker push $ECR/opensign-server:$TAG
aws ecs register-task-definition --cli-input-json file://<task-def.json>
aws ecs update-service --region us-east-2 --cluster opensign-cluster \
  --service opensign --task-definition opensign:<rev>
```

Rollout is stop-then-start (min 0 / max 100): expect a ~5-8 min window with
HTTP 503 while the old task drains (300s deregistration delay + EFS mongo
lock). Never deploy two tasks concurrently.

## Authentik provider

`deploy/create-authentik-provider.sh` (needs an admin API token in `$AK`)
creates provider `opensign` + application, and stores the client_secret
directly in SSM. Recipe details and pitfalls:
`Edu-Carone-SA/mattermost → docs/authentik-sso-integration.md`.

## E2E verification (before asking Edu)

1. Throwaway user in Authentik with `@atlasgov.com` email.
2. Browser: sign.agov.app → "Sign in with SSO" → Authentik login → back to
   `/sso` → dashboard lands.
3. Fingerprint failures per the Mattermost doc (302 = code issued; 200 HTML =
   denied at authorize).

## Upstream

Fork of OpenSignLabs/OpenSign `main`. Patch is additive; rebase by replaying
the `atlas-sso` commits.
