#!/bin/bash
# Creates the Authentik OIDC provider + application for OpenSign (sign.agov.app)
# and stores the client_secret in SSM. Run with: AK=<admin api token> bash create-authentik-provider.sh
# Never echo the token or the secret.
set -euo pipefail
BASE=https://auth.agov.app/api/v3
REGION=us-east-2

auth() { curl -s -H "Authorization: Bearer $AK" -H "Content-Type: application/json" "$@"; }

echo "[1/5] resolve authorization + invalidation flows"
AUTHFLOW=$(auth "$BASE/flows/instances/default-provider-authorization-implicit-consent/" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("pk"), d; print(d["pk"])')
INVALFLOW=$(auth "$BASE/flows/instances/default-provider-invalidation-flow/" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("pk"), d; print(d["pk"])')
echo "  flow pk: $AUTHFLOW"

echo "[2/5] create provider"
CREATE=$(auth -X POST "$BASE/providers/oauth2/" -d '{
  "name": "OpenSign",
  "client_id": "opensign",
  "client_type": "confidential",
  "authorization_flow": "'"$AUTHFLOW"'",
  "invalidation_flow": "'"$INVALFLOW"'",
  "redirect_uris": [{"matching_mode": "strict", "url": "https://sign.agov.app/sso"}],
  "sub_mode": "user_email",
  "property_mappings": []
}')
PK=$(echo "$CREATE" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert "pk" in d, d; print(d["pk"])')
echo "  provider pk: $PK"
echo "$CREATE" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("  client_secret -> SSM only (len %d)" % len(d["secret"])) if d.get("secret") else None' || true

# store secret in SSM immediately, never to disk or stdout
SECRET=$(echo "$CREATE" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("secret"), "no secret in response"; print(d["secret"])')
aws ssm put-parameter --region "$REGION" --name /clm/opensign/SSO_CLIENT_SECRET \
    --type SecureString --overwrite --value "$SECRET" >/dev/null
SECRET=""
echo "  secret stored in SSM /clm/opensign/SSO_CLIENT_SECRET"

echo "[3/5] PATCH grant_types (broken without this)"
auth -X PATCH "$BASE/providers/oauth2/$PK/" -d '{"grant_types": ["authorization_code"]}' >/dev/null

echo "[4/5] link scope mappings (userinfo 403 without this)"
MAPPINGS=$(auth "$BASE/propertymappings/all/?page_size=100" \
  | python3 -c 'import json,sys
ms = json.load(sys.stdin)["results"]
wanted = ["scope-openid","scope-email","scope-profile"]
pks = [m["pk"] for m in ms if any(m.get("managed","").endswith(w) for w in wanted)]
print(json.dumps(pks))')
auth -X PATCH "$BASE/providers/oauth2/$PK/" -d '{"property_mappings": '"$MAPPINGS"'}' >/dev/null
echo "  mappings: $MAPPINGS"

echo "[5/5] create application (provider answers Permission denied without one)"
auth -X POST "$BASE/core/applications/" -d '{
  "name": "OpenSign",
  "slug": "opensign",
  "provider": '"$PK"',
  "meta_launch_url": "https://sign.agov.app/"
}' | python3 -c 'import json,sys; d=json.load(sys.stdin); print("  application pk:", d.get("pk"), d.get("slug"))'

echo "DONE provider+app created."
echo "verify: curl -s https://auth.agov.app/application/o/opensign/.well-known/openid-configuration"
