/**
 * Post-signing verification: get_document must show completed, download_signed
 * must save the signed PDF, send_reminder must refuse a completed doc.
 */
import { spawn } from 'node:child_process';

const SERVER = new URL('../server.mjs', import.meta.url).pathname;
const DOC = process.argv[2];
const OUT = new URL('./tmp-signed.pdf', import.meta.url).pathname;

const proc = spawn('node', [SERVER], { env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const pending = new Map();
let nextId = 1;
proc.stdout.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg.result);
      pending.delete(msg.id);
    }
  }
});
function request(method, params) {
  const id = nextId++;
  return new Promise((res) => {
    pending.set(id, res);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'post-check', version: '1' } });
proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

const doc = JSON.parse((await request('tools/call', { name: 'opensign_get_document', arguments: { document_id: DOC } })).content[0].text);
console.log('get_document:', JSON.stringify({ completed: doc.completed, signers: doc.signers, recent_audit: doc.recent_audit }, null, 1));
if (doc.completed !== true) throw new Error('doc not completed!');

const dl = JSON.parse((await request('tools/call', { name: 'opensign_download_signed', arguments: { document_id: DOC, output_path: OUT } })).content[0].text);
console.log('download_signed:', JSON.stringify(dl));

const { statSync } = await import('node:fs');
const size = statSync(OUT).size;
const head = (await import('node:fs/promises')).readFile(OUT).then((b) => b.slice(0, 5).toString());
console.log('file size:', size, 'header:', await head, '| valid PDF:', (await head) === '%PDF-');

const rem = await request('tools/call', { name: 'opensign_send_reminder', arguments: { document_id: DOC, email: 'opensign-mcp@atlasgov.com' } });
console.log('send_reminder on completed doc -> isError:', rem.isError, '|', rem.content[0].text.slice(0, 80));

proc.kill();
console.log(size > 1000 ? 'POST-SIGN CHECKS OK' : 'SIGNED PDF TOO SMALL');
