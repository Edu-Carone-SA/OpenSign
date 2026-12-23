#!/usr/bin/env node
/**
 * OpenSign MCP server (Atlas deployment).
 *
 * Lets AI agents work with the self-hosted OpenSign at sign.agov.app:
 *   - request e-signatures on a PDF (upload -> signers -> widgets -> email)
 *   - track document status
 *   - download the signed PDF
 *   - send reminders
 *
 * Auth: a dedicated OpenSign service account (email+password, or an existing
 * session token). Everything goes over the standard Parse REST API that the
 * OpenSign web client itself uses - no master key is ever needed or accepted.
 *
 * Env:
 *   OPENSIGN_HOST            default https://sign.agov.app
 *   OPENSIGN_APP_ID          default opensign
 *   OPENSIGN_EMAIL           service account email (required unless token)
 *   OPENSIGN_PASSWORD        service account password (required unless token)
 *   OPENSIGN_SESSION_TOKEN   existing session token (optional, avoids login)
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';

const HOST = process.env.OPENSIGN_HOST || 'https://sign.agov.app';
const APP_ID = process.env.OPENSIGN_APP_ID || 'opensign';
const API = `${HOST}/api/app`;

// ---------------------------------------------------------------------------
// REST helpers
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

let sessionToken = process.env.OPENSIGN_SESSION_TOKEN || null;
let userId = null;

async function login() {
  if (process.env.OPENSIGN_SESSION_TOKEN) {
    sessionToken = process.env.OPENSIGN_SESSION_TOKEN;
    return sessionToken;
  }
  const email = process.env.OPENSIGN_EMAIL;
  const password = process.env.OPENSIGN_PASSWORD;
  if (!email || !password) {
    throw new ApiError(
      'Missing credentials: set OPENSIGN_EMAIL + OPENSIGN_PASSWORD (or OPENSIGN_SESSION_TOKEN).',
      'CONFIG'
    );
  }
  const res = await parseCall('functions/loginuser', {
    method: 'POST',
    body: { email, password },
  });
  const login = res?.result ?? res;
  if (!login?.sessionToken) {
    throw new ApiError(`loginuser returned no sessionToken: ${JSON.stringify(res).slice(0, 200)}`, 'AUTH');
  }
  sessionToken = login.sessionToken;
  userId = login.objectId || userId;
  return sessionToken;
}

async function parseCall(urlPath, { method = 'GET', body, query, session = true, retryAuth = true } = {}) {
  const headers = {
    'X-Parse-Application-Id': APP_ID,
    'Content-Type': 'application/json',
  };
  if (session && sessionToken) {
    headers['X-Parse-Session-Token'] = sessionToken;
  }
  let url = `${API}/${urlPath}`;
  if (query) {
    const qs = new URLSearchParams(query).toString();
    url += `?${qs}`;
  }
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json;
  try {
    json = await res.json();
  } catch {
    throw new ApiError(`${method} ${urlPath}: HTTP ${res.status}, non-JSON body`, res.status);
  }
  // Parse session tokens expire: transparently re-login once.
  if (json?.code === 209 && retryAuth && !process.env.OPENSIGN_SESSION_TOKEN) {
    sessionToken = null;
    await login();
    return parseCall(urlPath, { method, body, query, session, retryAuth: false });
  }
  if (json?.error !== undefined && json.error !== null) {
    throw new ApiError(`${method} ${urlPath}: [${json.code}] ${json.error}`, json.code);
  }
  return json;
}

// ---------------------------------------------------------------------------
// OpenSign domain helpers
// ---------------------------------------------------------------------------

/** Upload a local file via the Parse Files REST API. Returns {name, url}. */
async function uploadFile(filePath, contentType = 'application/pdf') {
  const data = await fs.readFile(filePath);
  const fileName = path.basename(filePath).replace(/[^\w.\-]/g, '_');
  const res = await fetch(`${API}/files/${encodeURIComponent(fileName)}`, {
    method: 'POST',
    headers: {
      'X-Parse-Application-Id': APP_ID,
      'X-Parse-Session-Token': sessionToken,
      'Content-Type': contentType,
    },
    body: data,
  });
  const json = await res.json().catch(() => ({}));
  if (!json?.url) {
    throw new ApiError(`file upload failed: HTTP ${res.status} ${JSON.stringify(json).slice(0, 200)}`, 'UPLOAD');
  }
  return json;
}

/** Page sizes (PDF points) of a local PDF - 1-based array. */
async function pdfPageSizes(filePath) {
  const bytes = await fs.readFile(filePath);
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
  return pdf.getPages().map((p) => {
    const { width, height } = p.getSize();
    return { width, height };
  });
}

/**
 * Find-or-create a contactbook entry for a signer. `savecontact` is
 * create-only (it throws 137 when the contact exists), so look it up first
 * via a class query (same query savecontact itself uses).
 */
async function ensureContact({ name, email, phone, company, jobTitle }) {
  const where = JSON.stringify({
    CreatedBy: { __type: 'Pointer', className: '_User', objectId: userId },
    IsDeleted: { $ne: true },
    Email: email.toLowerCase().replace(/\s/g, ''),
  });
  const found = await parseCall('classes/contracts_Contactbook', {
    query: { where, limit: 1 },
  });
  const existing = found?.results?.[0];
  if (existing?.objectId) {
    return existing;
  }
  const res = await parseCall('functions/savecontact', {
    method: 'POST',
    body: { name, email, phone, company, jobTitle },
  });
  return res?.result ?? res;
}

/** A signature widget in OpenSign's stored shape (positions in PDF points). */
function buildSignatureWidget({ xPosition, yPosition, index }) {
  const rand = crypto.randomBytes(3).toString('hex');
  return {
    xPosition: Math.round(xPosition * 100) / 100,
    yPosition: Math.round(yPosition * 100) / 100,
    isStamp: false,
    key: crypto.randomInt(10000000, 99999999),
    type: 'signature',
    scale: 1,
    Width: 150,
    Height: 60,
    options: {
      name: `signature-${rand}-${index}`,
      status: 'required',
    },
  };
}

/**
 * Build the Placeholders array for a request-signatures document:
 * one entry per signer, widgets grouped per page, coordinates in PDF points.
 */
function buildPlaceholders(signers, pageSizes) {
  return signers.map((signer, i) => {
    const blocks = signer.blocks && signer.blocks.length > 0 ? signer.blocks : [{}];
    const pages = new Map();
    blocks.forEach((block, j) => {
      const page = Math.min(Math.max(Math.trunc(block.page || pageSizes.length), 1), pageSizes.length);
      const size = pageSizes[page - 1];
      // x/y are fractions (0..1) of the page, top-left origin.
      const x = Math.min(Math.max(Number(block.x ?? 0.6), 0), 1);
      const y = Math.min(Math.max(Number(block.y ?? 0.85), 0), 1);
      if (!pages.has(page)) {
        pages.set(page, { pageNumber: page, pos: [] });
      }
      pages.get(page).pos.push(
        buildSignatureWidget({
          xPosition: x * size.width,
          yPosition: y * size.height,
          index: j + 1,
        })
      );
    });
    return {
      Id: crypto.randomUUID(),
      signerObjId: signer.contact.objectId,
      Role: 'signer',
      placeHolder: [...pages.values()].sort((a, b) => a.pageNumber - b.pageNumber),
    };
  });
}

/** The signer link - same format the web client emails: /login/<base64>. */
function signerLink(docId, email, contactId) {
  const payload = Buffer.from(`${docId}/${email}/${contactId}`, 'utf8').toString('base64');
  return `${HOST}/login/${payload}`;
}

function signatureEmailHtml({ docName, link, senderName, note, expiryDate }) {
  const noteHtml = note ? `<p style="color:#333;">${escapeHtml(note)}</p>` : '';
  return `
<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;border:1px solid #e0e0e0;border-radius:8px;">
  <h2 style="margin-top:0;">${escapeHtml(docName)}</h2>
  <p><strong>${escapeHtml(senderName)}</strong> requested your signature on this document.</p>
  ${noteHtml}
  ${expiryDate ? `<p style="color:#666;">Please sign before <strong>${escapeHtml(expiryDate)}</strong>.</p>` : ''}
  <p style="text-align:center;margin:32px 0;">
    <a href="${link}" style="background:#337ab7;color:#fff;text-decoration:none;padding:12px 32px;border-radius:6px;font-size:16px;">Review &amp; Sign</a>
  </p>
  <p style="color:#999;font-size:12px;">Sent via Atlas OpenSign (${HOST})</p>
</div>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: 'opensign-mcp',
  version: '0.1.0',
});

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (msg) => ({ content: [{ type: 'text', text: `ERROR: ${msg}` }], isError: true });

server.registerTool('opensign_health', {
  title: 'OpenSign health',
  description:
    'Check connectivity to OpenSign and that the configured service account can log in. Run this first when diagnosing.',
  inputSchema: {},
}, async () => {
    try {
      const health = await fetch(`${API}/health`).then((r) => r.json());
      await login();
      return text({ status: 'ok', server: health, host: HOST, authenticated: true });
    } catch (err) {
      return text({ status: 'error', host: HOST, error: err.message });
    }
});

const signerSchema = z.object({
  name: z.string().describe("Signer's full name (shows on the email and contact book)"),
  email: z.string().email().describe("Signer's email - receives the signature request"),
  phone: z.string().optional(),
  company: z.string().optional(),
  jobTitle: z.string().optional(),
  blocks: z
    .array(
      z.object({
        page: z.number().int().min(1).optional().describe('1-based page number (default: last page)'),
        x: z.number().min(0).max(1).optional().describe('Horizontal position as a fraction of page width (default 0.6)'),
        y: z.number().min(0).max(1).optional().describe('Vertical position as a fraction of page height (default 0.85)'),
      })
    )
    .optional()
    .describe('Where to place this signer signature block. Default: one block on the last page at x=0.6, y=0.85'),
});

server.registerTool('opensign_request_signature', {
  title: 'Request signatures on a PDF',
  description:
    'Upload a local PDF to OpenSign, create a signature request with one or more signers ' +
    '(each gets a required signature widget, by default on the last page), and email every ' +
    'signer their signing link. Returns the document id and each signer link. Sends real email.',
  inputSchema: {
    pdf_path: z.string().describe('Absolute or relative local path to the PDF to sign'),
    title: z.string().describe('Document title (shows to signers and in the document list)'),
    signers: z.array(signerSchema).min(1).describe('Signers, in signing order'),
    note: z.string().optional().describe('Optional message included in the signer email'),
    expiry_days: z.number().int().min(1).max(365).optional().describe('Days the signers have (default 15)'),
  },
}, async (args) => {
    try {
      await login();
      // 1. validate + page geometry
      const stat = await fs.stat(args.pdf_path).catch(() => null);
      if (!stat || !stat.isFile()) {
        return fail(`pdf_path not found: ${args.pdf_path}`);
      }
      if (stat.size > 20 * 1024 * 1024) {
        return fail('PDF is larger than the 20MB OpenSign limit.');
      }
      const pageSizes = await pdfPageSizes(args.pdf_path);
      if (pageSizes.length === 0) {
        return fail('PDF has no pages.');
      }
      // 2. upload
      const file = await uploadFile(args.pdf_path);
      // 3. contacts
      const signers = [];
      for (const s of args.signers) {
        const contact = await ensureContact(s);
        if (!contact?.objectId) {
          return fail(`could not create contact for ${s.email}: ${JSON.stringify(contact).slice(0, 200)}`);
        }
        signers.push({ ...s, contact });
      }
      // 4. document
      const placeholders = buildPlaceholders(signers, pageSizes);
      const now = new Date().toISOString();
      const doc = (await parseCall('functions/createdocumentfromapp', {
        method: 'POST',
        body: {
          document: {
            Name: args.title,
            URL: file.url,
            SignedUrl: file.url,
            Description: 'Created via OpenSign MCP',
            Note: args.note || '',
            SentToOthers: true,
            SendinOrder: false,
            AutomaticReminders: false,
            IsEnableOTP: false,
            AllowModifications: false,
            TimeToCompleteDays: args.expiry_days ?? 15,
            Placeholders: placeholders,
            Signers: signers.map((s) => ({
              __type: 'Pointer',
              className: 'contracts_Contactbook',
              objectId: s.contact.objectId,
            })),
            DocSentAt: { __type: 'Date', iso: now },
          },
        },
      })).result;
      const docId = doc?.objectId;
      if (!docId) {
        return fail(`createDocumentFromApp returned no objectId: ${JSON.stringify(doc).slice(0, 300)}`);
      }
      // 5. email each signer (in order; SendinOrder=false sends all at once)
      const extUserId = doc?.ExtUserPtr?.objectId || '';
      const expiry = new Date(Date.now() + (args.expiry_days ?? 15) * 86400000).toLocaleDateString('en-US', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
      const senderName = 'Atlas Agent';
      const results = [];
      for (const s of signers) {
        const link = signerLink(docId, s.email, s.contact.objectId);
        const html = signatureEmailHtml({
          docName: args.title,
          link,
          senderName,
          note: args.note,
          expiryDate: expiry,
        });
        const mail = (await parseCall('functions/sendmailv3', {
          method: 'POST',
          body: {
            extUserId,
            from: senderName,
            recipient: s.email,
            subject: `Action Required: sign "${args.title}"`,
            text: `Please sign "${args.title}" before ${expiry}: ${link}`,
            html,
          },
        })).result;
        results.push({ email: s.email, contact_id: s.contact.objectId, mail_status: mail?.status, signing_link: link });
      }
      return text({
        document_id: docId,
        title: args.title,
        pages: pageSizes.length,
        sent: results,
      });
    } catch (err) {
      return fail(err.message);
    }
});

server.registerTool('opensign_get_document', {
  title: 'Get document status',
  description: 'Fetch a document by id: title, signers, completion, decline and expiry status, recent audit trail.',
  inputSchema: {
    document_id: z.string().describe('OpenSign document id (objectId)'),
  },
}, async ({ document_id }) => {
    try {
      await login();
      const doc = await parseCall(`classes/contracts_Document/${document_id}`, {
        query: { keys: 'objectId,Name,Note,Signers,IsCompleted,IsDeclined,DeclineReason,ExpiryDate,DocSentAt,SentToOthers,TimeToCompleteDays,AuditTrail', include: 'Signers' },
      });
      const signers = (doc.Signers || []).map((s) => ({
        name: s.Name,
        email: s.Email,
        contact_id: s.objectId,
      }));
      const audit = (doc.AuditTrail || []).slice(-5).map((a) => ({
        activity: a.Activity,
        signer: a.SignedBy || a.UserPtr?.Email,
        time: a.LocalTime || a.ServerCreatedAt || a.createdAt,
      }));
      return text({
        document_id: doc.objectId,
        title: doc.Name,
        note: doc.Note || null,
        sent_to_others: !!doc.SentToOthers,
        completed: !!doc.IsCompleted,
        declined: !!doc.IsDeclined,
        decline_reason: doc.DeclineReason || null,
        expiry: doc.ExpiryDate?.iso || null,
        sent_at: doc.DocSentAt?.iso || null,
        signers,
        recent_audit: audit,
      });
    } catch (err) {
      return fail(err.message);
    }
});

server.registerTool('opensign_list_documents', {
  title: 'List recent documents',
  description: 'List the most recent documents created by the service account (newest first).',
  inputSchema: {
    limit: z.number().int().min(1).max(50).optional().describe('Max documents to return (default 10)'),
  },
}, async ({ limit }) => {
    try {
      await login();
      const res = await parseCall('classes/contracts_Document', {
        query: {
          limit: limit ?? 10,
          order: '-createdAt',
          keys: 'objectId,Name,IsCompleted,IsDeclined,ExpiryDate,createdAt,Signers,SentToOthers',
          include: 'Signers',
        },
      });
      const docs = (res.results || []).map((d) => ({
        document_id: d.objectId,
        title: d.Name,
        created: d.createdAt,
        completed: !!d.IsCompleted,
        declined: !!d.IsDeclined,
        signers: (d.Signers || []).map((s) => s.Email),
      }));
      return text({ count: docs.length, documents: docs });
    } catch (err) {
      return fail(err.message);
    }
});

server.registerTool('opensign_download_signed', {
  title: 'Download the signed PDF',
  description:
    'Download the completed, signed PDF of a document to a local path. Only works once all signers have signed.',
  inputSchema: {
    document_id: z.string().describe('OpenSign document id'),
    output_path: z.string().describe('Local path to write the signed PDF to'),
  },
}, async ({ document_id, output_path }) => {
    try {
      await login();
      // single-object query: DocumentAfterFind re-signs the file URL with a fresh token
      const doc = await parseCall(`classes/contracts_Document/${document_id}`, {
        query: { keys: 'objectId,Name,IsCompleted,SignedUrl,CertificateUrl' },
      });
      if (!doc.IsCompleted) {
        return fail('Document is not fully signed yet - nothing to download.');
      }
      let url = doc.SignedUrl;
      if (!url) {
        const signed = (await parseCall('functions/getsignedurl', {
          method: 'POST',
          body: { docId: document_id },
        })).result;
        url = signed?.url;
      }
      if (!url) {
        return fail('No signed PDF URL available yet - try again shortly.');
      }
      const res = await fetch(url);
      if (!res.ok) {
        // token may have expired between query and fetch; mint a fresh one
        const fresh = (await parseCall('functions/getsignedurl', {
          method: 'POST',
          body: { docId: document_id },
        })).result;
        const res2 = await fetch(fresh?.url || url);
        if (!res2.ok) {
          return fail(`signed PDF fetch failed: HTTP ${res2.status}`);
        }
        await fs.writeFile(output_path, Buffer.from(await res2.arrayBuffer()));
      } else {
        await fs.writeFile(output_path, Buffer.from(await res.arrayBuffer()));
      }
      return text({ document_id, saved_to: output_path, bytes: statSyncSafe(output_path) });
    } catch (err) {
      return fail(err.message);
    }
});

function statSyncSafe(p) {
  try {
    return statSync(p).size;
  } catch {
    return null;
  }
}

server.registerTool('opensign_send_reminder', {
  title: 'Send a signature reminder',
  description:
    'Re-email the signing link to one signer of a pending document. Sends real email - use sparingly.',
  inputSchema: {
    document_id: z.string().describe('OpenSign document id'),
    email: z.string().email().describe('Signer email to remind'),
  },
}, async ({ document_id, email }) => {
    try {
      await login();
      const doc = await parseCall(`classes/contracts_Document/${document_id}`, {
        query: { keys: 'objectId,Name,IsCompleted,Signers,ExpiryTime,ExpiryDate,TimeToCompleteDays,ExtUserPtr', include: 'Signers' },
      });
      if (doc.IsCompleted) {
        return fail('Document is already fully signed.');
      }
      const signer = (doc.Signers || []).find((s) => (s.Email || '').toLowerCase() === email.toLowerCase());
      if (!signer?.objectId) {
        return fail(`Signer ${email} not found on document ${document_id}.`);
      }
      const link = signerLink(document_id, signer.Email, signer.objectId);
      const html = signatureEmailHtml({
        docName: doc.Name,
        link,
        senderName: 'Atlas Agent',
        note: 'Reminder: this document is still waiting for your signature.',
        expiryDate: doc.ExpiryDate?.iso ? new Date(doc.ExpiryDate.iso).toLocaleDateString('en-US') : null,
      });
      const mail = (await parseCall('functions/sendmailv3', {
        method: 'POST',
        body: {
          extUserId: doc.ExtUserPtr?.objectId || '',
          from: 'Atlas Agent',
          recipient: signer.Email,
          subject: `Reminder: sign "${doc.Name}"`,
          text: `Reminder: please sign "${doc.Name}": ${link}`,
          html,
        },
      })).result;
      return text({ document_id, email: signer.Email, mail_status: mail?.status });
    } catch (err) {
      return fail(err.message);
    }
});

// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('opensign-mcp fatal:', err);
  process.exit(1);
});
