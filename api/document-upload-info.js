import { createHash } from 'node:crypto';

const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));
const TOKEN_PATTERN = /^[0-9a-f]{64}$/i;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const token = req.body?.token;
  if (!base || !anonKey) return json(res, 503, { error: 'The upload service is not configured.' });
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return json(res, 400, { error: 'This upload link is invalid.' });

  const tokenHash = createHash('sha256').update(token).digest('hex');
  try {
    const response = await fetch(`${base}/rest/v1/rpc/resolve_document_upload_request`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_token_hash: tokenHash })
    });
    if (!response.ok) return json(res, 502, { error: 'Could not check this upload link. Please contact Kemlan Financing.' });
    const [request] = await response.json();
    if (!request) return json(res, 410, { error: 'This upload link has expired or was replaced. Ask Kemlan Financing for a new link.' });
    return json(res, 200, { firstName: request.applicant_first_name, expiresAt: request.expires_at });
  } catch {
    return json(res, 502, { error: 'Could not check this upload link. Please try again.' });
  }
}
