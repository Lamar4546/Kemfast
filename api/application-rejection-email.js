const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));
const privilegedHeaders = key => key.startsWith('sb_secret_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

async function patchHistory(base, serviceKey, id, fields, filter = '') {
  return fetch(`${base}/rest/v1/application_status_history?id=eq.${encodeURIComponent(id)}${filter}`, {
    method: 'PATCH',
    headers: { ...privilegedHeaders(serviceKey), 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(fields)
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }

  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!base || !anonKey || !serviceKey) return json(res, 503, { error: 'Configure the server-side Supabase URL, anon key, and secret key.' });
  if (!resendKey || !from) return json(res, 503, { error: 'Rejection email is not configured. Add RESEND_API_KEY and EMAIL_FROM in Vercel.' });

  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  const applicationId = req.body?.applicationId;
  if (!token) return json(res, 401, { error: 'Please sign in again.' });
  if (typeof applicationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(applicationId)) return json(res, 400, { error: 'Invalid application reference.' });

  const authHeaders = { apikey: anonKey, Authorization: `Bearer ${token}` };
  try {
    const userResponse = await fetch(`${base}/auth/v1/user`, { headers: authHeaders });
    if (!userResponse.ok) return json(res, 401, { error: 'Your staff session expired. Please sign in again.' });
    const user = await userResponse.json();
    const roleResponse = await fetch(`${base}/rest/v1/admin_users?select=role&user_id=eq.${encodeURIComponent(user.id)}&limit=1`, { headers: authHeaders });
    if (!roleResponse.ok) return json(res, 502, { error: 'Could not verify staff permissions.' });
    if (!(await roleResponse.json()).length) return json(res, 403, { error: 'Authorized staff access is required.' });

    // The validated staff session can read terminal/rejected applications under
    // the staff RLS policy. Use it for this read instead of relying on a service
    // key that may be a newer sb_secret_ key and not a legacy service-role JWT.
    const appResponse = await fetch(`${base}/rest/v1/loan_applications?select=id,first_name,last_name,email,status,deleted_at&id=eq.${encodeURIComponent(applicationId)}&limit=1`, { headers: authHeaders });
    if (!appResponse.ok) {
      const details = await appResponse.text().catch(() => '');
      console.error('Rejection email application lookup failed:', appResponse.status, details.slice(0, 1000));
      return json(res, 502, { error: `Could not load the application for email delivery (Supabase ${appResponse.status}).` });
    }
    const application = (await appResponse.json())[0];
    if (!application) return json(res, 404, { error: 'Application not found.' });
    if (application.status !== 'rejected' || application.deleted_at) return json(res, 409, { error: 'This application is no longer in Rejected status.' });
    if (!application.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(application.email)) return json(res, 422, { error: 'The applicant does not have a valid email address on file.' });

    const serviceHeaders = privilegedHeaders(serviceKey);
    const historyResponse = await fetch(`${base}/rest/v1/application_status_history?select=id,new_status,rejection_email_status&application_id=eq.${encodeURIComponent(applicationId)}&order=changed_at.desc&limit=1`, { headers: serviceHeaders });
    if (!historyResponse.ok) {
      const details = await historyResponse.text().catch(() => '');
      console.error('Rejection email history lookup failed:', historyResponse.status, details.slice(0, 1000));
      return json(res, 502, { error: `Could not verify the rejection event (Supabase ${historyResponse.status}). Check the server Supabase secret key and status-history migration.` });
    }
    const history = (await historyResponse.json())[0];
    if (!history || history.new_status !== 'rejected' || !history.rejection_email_status) return json(res, 409, { error: 'No pending rejection email exists for this application.' });
    if (history.rejection_email_status === 'sent') return json(res, 200, { ok: true, alreadySent: true });

    const claimResponse = await patchHistory(base, serviceKey, history.id, { rejection_email_status: 'sending', rejection_email_error: null }, '&rejection_email_status=in.(pending,failed)');
    if (!claimResponse.ok) {
      const details = await claimResponse.text().catch(() => '');
      console.error('Rejection email delivery claim failed:', claimResponse.status, details.slice(0, 1000));
      return json(res, 502, { error: `Could not prepare the rejection email for delivery (Supabase ${claimResponse.status}).` });
    }
    if (!(await claimResponse.json()).length) return json(res, 409, { error: 'The rejection email is already being sent.' });

    const reference = escapeHtml(application.id.slice(0, 8).toUpperCase());
    const text = `Your Kemlan Financing loan application (${reference}) has been rejected.`;
    const emailResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `loan-rejection/${history.id}` },
      body: JSON.stringify({
        from,
        to: [application.email],
        subject: 'Kemlan Financing application decision',
        text,
        html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#173747"><p>Your Kemlan Financing loan application (<strong>${reference}</strong>) has been rejected.</p></div>`
      })
    });
    const emailResult = await emailResponse.json().catch(() => ({}));
    if (!emailResponse.ok) {
      const reason = String(emailResult.message || 'The email provider could not send this message.').slice(0, 500);
      await patchHistory(base, serviceKey, history.id, { rejection_email_status: 'failed', rejection_email_error: reason });
      return json(res, 502, { error: `The application was rejected, but the notification email failed: ${reason}` });
    }

    const saved = await patchHistory(base, serviceKey, history.id, { rejection_email_status: 'sent', rejection_email_sent_at: new Date().toISOString(), rejection_email_error: null });
    if (!saved.ok) return json(res, 502, { error: 'Email was sent, but its delivery status could not be recorded. Retrying is safe.' });
    return json(res, 200, { ok: true });
  } catch {
    return json(res, 502, { error: 'Could not send the rejection notification. Please retry from the application.' });
  }
}
