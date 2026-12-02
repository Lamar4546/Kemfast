import { createHash, randomBytes } from 'node:crypto';

const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!base || !anonKey) return json(res, 503, { error: 'The Supabase connection is not configured.' });
  if (!token) return json(res, 401, { error: 'Please sign in again.' });

  const { applicationId } = req.body || {};
  if (typeof applicationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(applicationId)) return json(res, 400, { error: 'Invalid application reference.' });

  const headers = { apikey: anonKey, Authorization: `Bearer ${token}` };
  try {
    const userResponse = await fetch(`${base}/auth/v1/user`, { headers });
    if (!userResponse.ok) return json(res, 401, { error: 'Your session expired. Sign in again.' });
    const user = await userResponse.json();

    const staffResponse = await fetch(`${base}/rest/v1/admin_users?select=user_id&user_id=eq.${encodeURIComponent(user.id)}&limit=1`, { headers });
    if (!staffResponse.ok) return json(res, 502, { error: 'Could not verify staff permissions.' });
    if (!(await staffResponse.json()).length) return json(res, 403, { error: 'Authorized staff access is required.' });

    const applicationResponse = await fetch(`${base}/rest/v1/loan_applications?select=id&id=eq.${encodeURIComponent(applicationId)}&limit=1`, { headers });
    if (!applicationResponse.ok) return json(res, 502, { error: 'Could not verify the application.' });
    if (!(await applicationResponse.json()).length) return json(res, 404, { error: 'Application not found.' });

    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const createResponse = await fetch(`${base}/rest/v1/rpc/create_document_upload_request`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_application_id: applicationId, p_token_hash: tokenHash, p_expires_at: expiresAt })
    });
    const createdId = await createResponse.json().catch(() => null);
    if (!createResponse.ok || typeof createdId !== 'string') return json(res, 502, { error: 'Could not create a secure upload link. Apply the latest Supabase schema and try again.' });

    const requestOrigin = process.env.PUBLIC_SITE_URL || req.headers.origin || `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
    let origin;
    try { origin = new URL(requestOrigin).origin; }
    catch { return json(res, 500, { error: 'The public website URL is not configured correctly.' }); }
    const uploadUrl = `${origin}/upload-documents.html#token=${rawToken}`;
    return json(res, 200, { url: uploadUrl, expiresAt });
  } catch {
    return json(res, 502, { error: 'Could not create a secure upload link.' });
  }
}
