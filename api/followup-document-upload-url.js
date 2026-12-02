import { createHash, randomUUID } from 'node:crypto';

const BUCKET = 'loan-documents';
const MAX_BYTES = 8 * 1024 * 1024;
const DOCUMENT_TYPES = new Set(['Government ID', 'TRN', 'Recent photograph', 'Proof of address / JP letter', '3 months payslips', '2 months bank statements', 'Work ID']);
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;
const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));
const privilegedHeaders = key => key.startsWith('sb_secret_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !anonKey || !serviceKey) return json(res, 503, { error: 'Secure document storage is not configured.' });

  const { token, fileName, contentType, size, documentType } = req.body || {};
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return json(res, 400, { error: 'This upload link is invalid.' });
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 180 || !DOCUMENT_TYPES.has(documentType) || !Number.isInteger(size) || size < 1 || size > MAX_BYTES) {
    return json(res, 400, { error: 'Choose a document type and a file that is 8 MB or smaller.' });
  }
  const extension = fileName.split('.').pop().toLowerCase();
  const isPdf = contentType === 'application/pdf' && extension === 'pdf';
  const isJpg = contentType === 'image/jpeg' && ['jpg', 'jpeg'].includes(extension);
  if (documentType === '2 months bank statements' ? !isPdf : !(isPdf || isJpg)) {
    return json(res, 400, { error: documentType === '2 months bank statements' ? 'Bank statements must be PDF files.' : 'Documents must be PDF or JPG files.' });
  }

  const tokenHash = createHash('sha256').update(token).digest('hex');
  try {
    const resolveResponse = await fetch(`${base}/rest/v1/rpc/resolve_document_upload_request`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_token_hash: tokenHash })
    });
    if (!resolveResponse.ok) return json(res, 502, { error: 'Could not verify this upload link.' });
    const [request] = await resolveResponse.json();
    if (!request) return json(res, 410, { error: 'This upload link has expired or was replaced. Ask Kemlan Financing for a new link.' });

    const path = `${request.application_id}/${randomUUID()}.${extension}`;
    const signResponse = await fetch(`${base}/storage/v1/object/upload/sign/${BUCKET}/${path}`, {
      method: 'POST',
      headers: { ...privilegedHeaders(serviceKey), 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const signed = await signResponse.json().catch(() => ({}));
    if (!signResponse.ok || !signed.url || !signed.token) return json(res, 502, { error: 'Could not prepare the secure upload. Please try again.' });
    return json(res, 200, { uploadUrl: `${base}/storage/v1${signed.url}`, uploadToken: signed.token, path, name: fileName.trim(), contentType, size, documentType });
  } catch {
    return json(res, 502, { error: 'Could not prepare the secure upload. Please try again.' });
  }
}
