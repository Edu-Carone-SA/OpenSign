/**
 * E2E test for the OpenSign MCP server against the live deployment.
 *
 * Speaks MCP over stdio exactly like a real MCP client (initialize ->
 * tools/list -> tools/call), then asserts on the results and cross-checks
 * the document state through the REST API.
 *
 * Requires env: OPENSIGN_EMAIL + OPENSIGN_PASSWORD (service account).
 * The signature request is sent to the service account's own address, so
 * no external human gets mail from this test.
 */
import { spawn } from 'node:child_process';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const SERVER = new URL('../server.mjs', import.meta.url).pathname;
const REQ_TIMEOUT = 60000;

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

function assert(cond, msg) {
  if (!cond) fail(msg);
}

// -- minimal MCP stdio client -------------------------------------------------
class McpClient {
  constructor() {
    this.proc = spawn('node', [SERVER], {
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    let buf = '';
    this.proc.stdout.on('data', (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      }
    });
    this.proc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  }

  request(method, params) {
    const id = this.nextId++;
    const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, REQ_TIMEOUT);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(msg);
    });
  }

  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'e2e-test', version: '1.0.0' },
    });
    this.notify('notifications/initialized', {});
    return res;
  }

  async callTool(name, args) {
    return this.request('tools/call', { name, arguments: args });
  }

  close() {
    this.proc.kill();
  }
}

function resultJson(res) {
  assert(!res.isError, `tool returned isError: ${JSON.stringify(res)}`);
  const t = res.content?.[0]?.text;
  assert(t, 'tool returned no text content');
  return JSON.parse(t);
}

// -- test pdf -----------------------------------------------------------------
async function makeTestPdf() {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('OpenSign MCP E2E test document', { x: 60, y: 720, size: 16, font, color: rgb(0, 0, 0) });
  page.drawText(`run ${new Date().toISOString()}`, { x: 60, y: 690, size: 10, font });
  return Buffer.from(await pdf.save()).toString('base64');
}

// -- run ------------------------------------------------------------------------
const email = process.env.OPENSIGN_EMAIL;
const password = process.env.OPENSIGN_PASSWORD;
assert(email && password, 'OPENSIGN_EMAIL/OPENSIGN_PASSWORD must be set');

const client = new McpClient();
try {
  const init = await client.initialize();
  console.log('PASS initialize:', init.serverInfo.name, init.serverInfo.version);

  const tools = await client.request('tools/list', {});
  const names = tools.tools.map((t) => t.name);
  console.log('PASS tools/list:', names.join(', '));
  for (const expected of [
    'opensign_health',
    'opensign_request_signature',
    'opensign_get_document',
    'opensign_list_documents',
    'opensign_download_signed',
    'opensign_send_reminder',
  ]) {
    assert(names.includes(expected), `missing tool ${expected}`);
  }

  // health
  const health = resultJson(await client.callTool('opensign_health', {}));
  assert(health.status === 'ok' && health.authenticated === true, `health: ${JSON.stringify(health)}`);
  console.log('PASS health');

  // request_signature (signer = the service account itself)
  const b64 = await makeTestPdf();
  const pdfPath = new URL('./tmp-e2e.pdf', import.meta.url).pathname;
  const { writeFileSync } = await import('node:fs');
  writeFileSync(pdfPath, Buffer.from(b64, 'base64'));

  const title = `MCP E2E ${new Date().toISOString().slice(0, 19)}`;
  const req = resultJson(
    await client.callTool('opensign_request_signature', {
      pdf_path: pdfPath,
      title,
      signers: [{ name: 'Atlas OpenSign MCP', email }],
      note: 'e2e smoke test',
      expiry_days: 7,
    })
  );
  const docId = req.document_id;
  assert(docId, 'no document_id returned');
  assert(req.pages === 1, `expected 1 page, got ${req.pages}`);
  assert(req.sent?.length === 1, 'expected 1 signer result');
  assert(req.sent[0].mail_status === 'success', `mail status: ${req.sent[0].mail_status}`);
  assert(req.sent[0].signing_link.startsWith('https://sign.agov.app/login/'), 'bad signing link');
  console.log('PASS request_signature:', docId, '| mail:', req.sent[0].mail_status, '| link ok');

  // get_document
  const doc = resultJson(await client.callTool('opensign_get_document', { document_id: docId }));
  assert(doc.title === title, `title mismatch: ${doc.title}`);
  assert(doc.completed === false, 'should not be completed');
  assert(doc.signers?.[0]?.email === email, 'signer email mismatch');
  console.log('PASS get_document:', JSON.stringify(doc.signers));

  // list_documents contains it
  const list = resultJson(await client.callTool('opensign_list_documents', { limit: 5 }));
  assert(list.documents.some((d) => d.document_id === docId), 'doc not in list');
  console.log('PASS list_documents');

  // download_signed before completion -> must fail cleanly
  const dl = await client.callTool('opensign_download_signed', {
    document_id: docId,
    output_path: new URL('./tmp-should-not-exist.pdf', import.meta.url).pathname,
  });
  assert(dl.isError === true, 'download of unsigned doc should fail');
  console.log('PASS download_signed (rejects unsigned)');

  // error path: bogus document id
  const bad = await client.callTool('opensign_get_document', { document_id: 'doesnotexist123' });
  assert(bad.isError === true, 'bogus id should error');
  console.log('PASS get_document (rejects unknown id)');

  console.log(`\nE2E OK - document: https://sign.agov.app/ (id ${docId})`);
} finally {
  client.close();
}
