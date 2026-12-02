import { createHash } from 'node:crypto';

const MAX_BYTES = 8 * 1024 * 1024;
const DOCUMENT_TYPES = new Set(['Government ID', 'TRN', 'Recent photograph', 'Proof of address / JP letter', '3 months payslips', '2 months bank statements', 'Work ID']);
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;
const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!base || !anonKey) return json(res, 503, { error: 'The upload service is not configured.' });

  const { token, document } = req.body || {};
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return json(res, 400, { error: 'This upload link is invalid.' });
  if (!document || typeof document.path !== 'string' || typeof document.name !== 'string' || document.name.length > 180 ||
      !DOCUMENT_TYPES.has(document.document_type) || !Number.isInteger(document.size) || document.size < 1 || document.size > MAX_BYTES ||
      !['application/pdf', 'image/jpeg'].includes(document.content_type)) {
    return json(res, 400, { error: 'The uploaded document details are invalid.' });
  }
  if (document.document_type === '2 months bank statements' && document.content_type !== 'application/pdf') {
    return json(res, 400, { error: 'Bank statements must be PDF files.' });
  }
  const extension = document.name.split('.').pop().toLowerCase();
  if ((document.content_type === 'application/pdf' && extension !== 'pdf') || (document.content_type === 'image/jpeg' && !['jpg', 'jpeg'].includes(extension))) {
    return json(res, 400, { error: 'Documents must be PDF or JPG files.' });
  }

  const tokenHash = createHash('sha256').update(token).digest('hex');
  try {
    const response = await fetch(`${base}/rest/v1/rpc/record_followup_document`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_token_hash: tokenHash, p_document: document })
    });
    const recorded = await response.json().catch(() => false);
    if (!response.ok) return json(res, 502, { error: 'The file uploaded, but could not be attached to the application. Please contact Kemlan Financing.' });
    if (recorded !== true) return json(res, 410, { error: 'This upload link expired before the document could be saved. Ask Kemlan Financing for a new link.' });
    return json(res, 200, { ok: true });
  } catch {
    return json(res, 502, { error: 'The file uploaded, but could not be attached to the application. Please try again.' });
  }
}
