#!/usr/bin/env python3
"""Minimal mock OIDC IdP for local E2E of the OpenSign ssoSign cloud function.

POST /token  -> {"access_token": "mock-access-token"}
GET  /userinfo (Bearer mock-access-token) -> {sub, email, name}

Replies 401 to anything else. Port 18080 on all interfaces.
"""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer

VALID_TOKEN = "mock-access-token"


class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path == "/token":
            self._json(200, {"access_token": VALID_TOKEN, "token_type": "Bearer"})
        else:
            self._json(404, {"error": "not found"})

    def do_GET(self):
        if self.path == "/userinfo":
            if self.headers.get("Authorization") == f"Bearer {VALID_TOKEN}":
                self._json(200, {
                    "sub": "test@atlasgov.com",
                    "email": "test@atlasgov.com",
                    "name": "Test User",
                })
            self._json(401, {"error": "invalid_token"})
        else:
            self._json(404, {"error": "not found"})

    def log_message(self, format, *args):  # noqa: A002 - stdlib signature
        print("[mock-idp]", self.address_string(), format % args, flush=True)


if __name__ == "__main__":
    print("mock IdP listening on 0.0.0.0:18080", flush=True)
    HTTPServer(("0.0.0.0", 18080), Handler).serve_forever()
