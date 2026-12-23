#!/bin/bash
# Local E2E of the patched OpenSign server image against a mock OIDC IdP.
# Verifies: boot, ssoState, ssoSign (full code->token->userinfo->user+provisioning),
# negative cases, and the created records.
set -uo pipefail
cd "$(dirname "$0")/.."
ECR=136770599935.dkr.ecr.us-east-2.amazonaws.com
TAG=${TAG_OVERRIDE:-atlas-db48ff17}
PLATFORM=${PLATFORM_OVERRIDE:-linux/amd64}
IMG=${IMG_OVERRIDE:-$ECR/opensign-server:$TAG}
echo "image: $IMG (platform $PLATFORM)"

echo "[1/6] cleanup + network"
docker rm -f os-mongo os-server os-mock-idp >/dev/null 2>&1 || true
docker network create osnet >/dev/null 2>&1 || true

echo "[2/6] mongo + mock IdP"
docker run -d --name os-mongo --network osnet \
  -e MONGO_INITDB_ROOT_USERNAME=opensign -e MONGO_INITDB_ROOT_PASSWORD=testpass mongo:7 >/dev/null
docker run -d --name os-mock-idp --network osnet -p 18080:18080 \
  --platform linux/amd64 python:3.12-slim \
  python3 -c 'import http.server,json,sys
VALID="mock-access-token"
class H(http.server.BaseHTTPRequestHandler):
  def _j(self,c,o):
    b=json.dumps(o).encode(); self.send_response(c); self.send_header("Content-Type","application/json"); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
  def do_POST(self):
    self._j(200,{"access_token":VALID,"token_type":"Bearer"}) if self.path=="/token" else self._j(404,{"error":"nf"})
  def do_GET(self):
    if self.path=="/userinfo" and self.headers.get("Authorization")=="Bearer "+VALID:
      self._j(200,{"sub":"test@atlasgov.com","email":"test@atlasgov.com","name":"Test User"})
    else: self._j(401,{"error":"invalid_token"})
  def log_message(self,f,*a): pass
http.server.HTTPServer(("0.0.0.0",18080),H).serve_forever()' >/dev/null

echo "[3/6] server (platform $PLATFORM)"
docker run -d --name os-server --network osnet -p 18081:8080 --platform $PLATFORM \
  -e APP_ID=opensign -e MASTER_KEY=localtestmaster \
  -e MONGODB_URI='mongodb://opensign:testpass@os-mongo:27017/opensign?authSource=admin' \
  -e PARSE_MOUNT=/app -e PORT=8080 -e SERVER_URL=http://localhost:8080/app \
  -e PUBLIC_URL=http://localhost:18081 -e appName=open_sign_server -e USE_LOCAL=TRUE \
  -e SMTP_ENABLE=false -e PASS_PHRASE=localtestphrase \
  -e SSO_TOKEN_URL=http://os-mock-idp:18080/token \
  -e SSO_USERINFO_URL=http://os-mock-idp:18080/userinfo \
  -e SSO_CLIENT_ID=testclient -e SSO_CLIENT_SECRET=testsecret \
  -e SSO_REDIRECT_URI=http://localhost:18081/sso \
  -e SSO_EMAIL_DOMAINS=atlasgov.com \
  $IMG >/dev/null

echo "[4/6] wait boot"
ok=""
for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost:18081/app/functions/ssoState \
    -H 'X-Parse-Application-Id: opensign' -H 'Content-Type: application/json' -d '{}')
  [ "$code" = "200" ] && ok=1 && break
  sleep 5
done
if [ -z "$ok" ]; then echo "BOOT FAILED"; docker logs os-server 2>&1 | tail -30; exit 1; fi
echo "  booted after ~$((i*5))s"

echo "[5/6] ssoState + ssoSign"
STATE=$(curl -s -X POST http://localhost:18081/app/functions/ssoState \
  -H 'X-Parse-Application-Id: opensign' -H 'Content-Type: application/json' -d '{}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["state"])')
echo "  state: ${STATE:0:24}..."

RESULT=$(curl -s -X POST http://localhost:18081/app/functions/ssoSign \
  -H 'X-Parse-Application-Id: opensign' -H 'Content-Type: application/json' \
  -d "{\"code\":\"anycode\",\"state\":\"$STATE\"}")
echo "  ssoSign: $(echo $RESULT | head -c 200)"
echo "$RESULT" | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; assert r["sessionToken"] and r["email"]=="test@atlasgov.com", r; print("  PASS: sessionToken + email ok")'

echo "[6/6] negatives + provisioning records"
BAD=$(curl -s -X POST http://localhost:18081/app/functions/ssoSign \
  -H 'X-Parse-Application-Id: opensign' -H 'Content-Type: application/json' \
  -d '{"code":"anycode","state":"123.deadbeef"}')
echo "  bad state: $(echo $BAD | head -c 120)"
echo "$BAD" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("error"), d; print("  PASS: tampered state rejected")'

USERS=$(curl -s -G 'http://localhost:18081/app/users' \
  -H 'X-Parse-Application-Id: opensign' -H 'X-Parse-Master-Key: localtestmaster' \
  --data-urlencode 'where={"email":"test@atlasgov.com"}')
echo "$USERS" | python3 -c 'import json,sys; r=json.load(sys.stdin)["results"]; assert len(r)==1 and r[0]["username"]=="test@atlasgov.com", r; print("  PASS: _User created, username=email")'

EXT=$(curl -s -G 'http://localhost:18081/app/classes/contracts_Users' \
  -H 'X-Parse-Application-Id: opensign' -H 'X-Parse-Master-Key: localtestmaster' \
  --data-urlencode 'where={"Email":"test@atlasgov.com"}')
echo "$EXT" | python3 -c 'import json,sys; r=json.load(sys.stdin)["results"]; assert len(r)==1, r; u=r[0]; assert u["UserRole"]=="contracts_User" and u["TenantId"], u; print("  PASS: contracts_Users + Tenant provisioned, role contracts_User")'

TEN=$(curl -s -G 'http://localhost:18081/app/classes/partners_Tenant' \
  -H 'X-Parse-Application-Id: opensign' -H 'X-Parse-Master-Key: localtestmaster' \
  --data-urlencode 'where={"IsActive":true}')
echo "$TEN" | python3 -c 'import json,sys; r=json.load(sys.stdin)["results"]; assert len(r)>=1, r; print("  PASS: partners_Tenant active:", r[0]["TenantName"])'

# replay: same code again must still work through the mock (no state reuse restriction) but tampered state must fail (done above)
echo "LOCAL_E2E_DONE"
