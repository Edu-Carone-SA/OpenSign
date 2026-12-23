# OpenSign MCP Server (Atlas)

MCP server that lets AI agents work with the Atlas OpenSign deployment at
[sign.agov.app](https://sign.agov.app): request e-signatures on a PDF, track
signing status, download the signed document and send reminders.

It speaks the same Parse REST API + cloud functions the OpenSign web client
uses. **No master key is ever used** - a dedicated service account
(`opensign-mcp@atlasgov.com`) authenticates with its own session token.

## Tools

| Tool | What it does |
| --- | --- |
| `opensign_health` | Connectivity + service-account login check. Run first when diagnosing. |
| `opensign_request_signature` | Upload a local PDF, place signature blocks, create the document and email every signer their link. **Sends real email.** |
| `opensign_get_document` | Status of one document: signers, completion, decline, expiry, recent audit trail. |
| `opensign_list_documents` | Latest documents created by the service account. |
| `opensign_download_signed` | Save the completed signed PDF (and it only works once completed). |
| `opensign_send_reminder` | Re-email the signing link to one pending signer. **Sends real email.** |

Signature placement: each signer gets one required `signature` widget.
Default position is the **last page at x=0.6, y=0.85** (fractions of the page,
top-left origin). Override per signer with `blocks: [{page, x, y}]`.
Page geometry is read from the PDF itself (pdf-lib), and positions are
converted to PDF points exactly like the web editor does.

## Setup

```bash
git clone https://github.com/Edu-Carone-SA/OpenSign.git   # branch atlas-sso
cd OpenSign/mcp
npm install
```

### Credentials

Service account password is in AWS SSM (account 136770599935, us-east-2):
`/clm/opensign/MCP_USER_PASSWORD` (SecureString).

Environment variables:

```
OPENSIGN_HOST=https://sign.agov.app          # default
OPENSIGN_APP_ID=opensign                     # default
OPENSIGN_EMAIL=opensign-mcp@atlasgov.com     # service account
OPENSIGN_PASSWORD=<from SSM>                 # or OPENSIGN_SESSION_TOKEN
```

The server logs in with `loginuser` on demand, caches the session token in
memory and transparently re-logins when the token expires (Parse 209).
Session tokens are long-lived (revocable, ~1 year).

### Run (stdio MCP)

```bash
node server.mjs
```

Example client config (any MCP host: Claude, Hermes agents, etc.):

```json
{
  "mcpServers": {
    "opensign": {
      "command": "node",
      "args": ["/absolute/path/OpenSign/mcp/server.mjs"],
      "env": {
        "OPENSIGN_EMAIL": "opensign-mcp@atlasgov.com",
        "OPENSIGN_PASSWORD": "<from SSM>"
      }
    }
  }
}
```

### Example: agent asks for a signature

```json
{
  "tool": "opensign_request_signature",
  "arguments": {
    "pdf_path": "/tmp/contract-acme.pdf",
    "title": "Atlas - NDA Acme Ltda",
    "signers": [
      { "name": "Maria Silva", "email": "maria@acme.com" },
      { "name": "Edu Carone", "email": "eduardo@atlasgov.com", "blocks": [{ "page": 1, "x": 0.6, "y": 0.5 }] }
    ],
    "note": "Please sign before Friday.",
    "expiry_days": 15
  }
}
```

Then poll `opensign_get_document` with the returned `document_id`; when
`completed: true`, `opensign_download_signed` fetches the PDF.

## How it maps to OpenSign internals

For maintenance, the exact REST flow (all verified against the live
deployment, 2026-12-23):

1. Upload: `POST /api/app/files/<name>` (binary body, session token).
2. Signer contact: find-or-create `contracts_Contactbook` - **query the class
   first** (`where={"CreatedBy":<user ptr>,"Email":...}`): the `savecontact`
   cloud function is create-only and throws `137 Contact already exists`.
3. Document: `POST functions/createdocumentfromapp` (note: cloud function
   names are **all lowercase**) with `{document: {...}}`. Placeholders:
   `[{Id, signerObjId: <contact objectId>, Role: "signer", placeHolder:
   [{pageNumber, pos: [<widget>]}]}]`, `Signers`: contactbook pointers.
   Widget: `{xPosition, yPosition (PDF points), key: <int>, type: "signature",
   scale: 1, Width: 150, Height: 60, options: {name: "signature-<rand>-N",
   status: "required"}}`.
4. Email: `POST functions/sendmailv3` per signer `{recipient, subject, text,
   html, extUserId}` - the signing link is
   `https://sign.agov.app/login/<base64(docId/email/contactId)>` (standard
   base64, same as the web client's `btoa`).
5. Status: `GET classes/contracts_Document/<id>` - completion flag is
   **`IsCompleted`** (not `IsSignsCompleted`), per-signer history in
   `AuditTrail`, use `include=Signers` to expand signer pointers into contact
   objects.
6. Signed PDF: `SignedUrl` from a single-object query is re-signed by
   `DocumentAfterFind` (~200s TTL - fetch immediately) or mint a fresh one
   with `POST functions/getsignedurl {docId}`.

## Tests

```bash
# end-to-end against the live deployment (signer = the service account
# itself, so no external human receives mail):
OPENSIGN_EMAIL=opensign-mcp@atlasgov.com \
OPENSIGN_PASSWORD=$(aws ssm get-parameter --region us-east-2 \
  --name /clm/opensign/MCP_USER_PASSWORD --with-decryption \
  --query Parameter.Value --output text) \
  node test/e2e.mjs

# after a document has been signed (e.g. by opening the signing_link):
node test/post-sign.mjs <document_id>
```

`e2e.mjs` asserts the full request path plus error paths (unsigned download,
unknown id). The signing link itself is validated in a real browser (see the
opensign-ecs-ops skill runbook).
