const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const serviceHeaders = key => key.startsWith('sb_secret_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };

async function updateRejectionEmailDelivery(base, headers, applicationId, historyId, status, error = null) {
  // The caller has already verified the staff session, the application, and
  // the rejected status-history event. Use the server-only key for this single
  // audit-row update so delivery does not depend on a staff RPC grant/schema cache.
  const query = new URLSearchParams({
    id: `eq.${historyId}`,
    application_id: `eq.${applicationId}`,
    new_status: 'eq.rejected',
    rejection_email_status: status === 'sending' ? 'in.(pending,failed)' : 'eq.sending'
  });
  const patch = status === 'sending'
    ? { rejection_email_status: 'sending', rejection_email_error: null }
    : {
        rejection_email_status: status,
        rejection_email_sent_at: status === 'sent' ? new Date().toISOString() : null,
        rejection_email_error: status === 'failed' ? String(error || 'Email delivery failed').slice(0, 500) : null
      };
  return fetch(`${base}/rest/v1/application_status_history?${query}`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(patch)
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }

  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!base || !anonKey) return json(res, 503, { error: 'Configure the Supabase URL and anon key in Vercel.' });
  if (!secret) return json(res, 503, { error: 'Configure SUPABASE_SECRET_KEY in Vercel to enable secure rejection email delivery.' });
  if (!resendKey || !from) return json(res, 503, { error: 'Rejection email is not configured. Add RESEND_API_KEY and EMAIL_FROM in Vercel.' });

  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  const applicationId = req.body?.applicationId;
  if (!token) return json(res, 401, { error: 'Please sign in again.' });
  if (typeof applicationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(applicationId)) return json(res, 400, { error: 'Invalid application reference.' });

  const authHeaders = { apikey: anonKey, Authorization: `Bearer ${token}` };
  const privilegedHeaders = serviceHeaders(secret);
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

    const historyResponse = await fetch(`${base}/rest/v1/application_status_history?select=id,new_status,rejection_email_status&application_id=eq.${encodeURIComponent(applicationId)}&order=changed_at.desc&limit=1`, { headers: authHeaders });
    if (!historyResponse.ok) {
      const details = await historyResponse.text().catch(() => '');
      console.error('Rejection email history lookup failed:', historyResponse.status, details.slice(0, 1000));
      return json(res, 502, { error: `Could not verify the rejection event (Supabase ${historyResponse.status}). Check the status-history migration and staff access policy.` });
    }
    const history = (await historyResponse.json())[0];
    if (!history || history.new_status !== 'rejected' || !history.rejection_email_status) return json(res, 409, { error: 'No pending rejection email exists for this application.' });
    if (history.rejection_email_status === 'sent') return json(res, 200, { ok: true, alreadySent: true });

    const claimResponse = await updateRejectionEmailDelivery(base, privilegedHeaders, applicationId, history.id, 'sending');
    if (!claimResponse.ok) {
      const details = await claimResponse.text().catch(() => '');
      console.error('Rejection email delivery claim failed:', claimResponse.status, details.slice(0, 1000));
      return json(res, 502, { error: `Could not prepare the rejection email for delivery (Supabase ${claimResponse.status}). Check SUPABASE_SECRET_KEY and the rejection email delivery columns.` });
    }
    const claimedRows = await claimResponse.json().catch(() => []);
    if (!claimedRows.length) return json(res, 409, { error: 'This rejection email is already being sent or has already been handled.' });

    const reference = escapeHtml(application.id.slice(0, 8).toUpperCase());
    const applicantName = escapeHtml([application.first_name, application.last_name].filter(Boolean).join(' ').trim() || 'Applicant');
    const plainApplicantName = [application.first_name, application.last_name].filter(Boolean).join(' ').trim() || 'Applicant';
    const signatureText = 'Client Relations Team\nSuite 5, 9A Garelli Avenue, New Kingston, Kingston 10, Jamaica, W.I.\nTelephone: +1 (876) 618-1704\nMobile: +1 (876) 790-7674\nEmail: accounts@kemlanfinancing.com\nWebsite: www.kemlanfinancing.com';
    const text = `Dear ${plainApplicantName},\n\nThank you for applying to KemLan Financing Limited.\n\nAfter reviewing your application under our credit scoring and risk assessment criteria, we regret to advise that it has not been approved at this time. Our review considers your income, financial obligations, document verification, and overall risk profile.\n\nThis decision is final for this application. You may reapply in the future if your financial circumstances or supporting documents materially change.\n\nKind regards,\n${signatureText}\n\nApplication reference: ${reference}`;
    const signatureHtml = `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:24px;border-collapse:collapse;font-family:Georgia,'Times New Roman',serif;color:#173747"><tr><td colspan="2" style="padding:0 0 12px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="padding-right:9px;vertical-align:middle"><img src="https://form.kemlanfinancing.com/favicon.png" width="48" height="48" alt="KemLan Financing" style="display:block;width:48px;height:48px"></td><td style="vertical-align:middle"><div style="font-family:Arial,sans-serif;font-size:17px;font-weight:bold;letter-spacing:1px;color:#075b7e">KEMLAN</div><div style="font-family:Arial,sans-serif;font-size:12px;font-weight:bold;letter-spacing:2px;color:#12aaa1">FINANCING</div><div style="font-family:Arial,sans-serif;font-size:7px;letter-spacing:1px;color:#52727e">OPPORTUNITY STARTS HERE</div></td></tr></table></td></tr><tr><td colspan="2" style="padding:0 0 5px;font-weight:bold;font-style:italic">Client Relations Team</td></tr><tr><td colspan="2" style="padding:0 0 5px">Suite 5, 9A Garelli Avenue, New Kingston, Kingston 10, Jamaica, W.I.</td></tr><tr><td style="padding:0 5px 5px 0">Telephone:</td><td style="padding:0 0 5px"><a href="tel:+18766181704" style="color:#075b7e">+1 (876) 618-1704</a></td></tr><tr><td style="padding:0 5px 5px 0">Mobile:</td><td style="padding:0 0 5px"><a href="tel:+18767907674" style="color:#075b7e">+1 (876) 790-7674</a></td></tr><tr><td style="padding:0 5px 5px 0">Email:</td><td style="padding:0 0 5px"><a href="mailto:accounts@kemlanfinancing.com" style="color:#075b7e">accounts@kemlanfinancing.com</a></td></tr><tr><td colspan="2" style="padding-top:2px">Website: <a href="https://www.kemlanfinancing.com" style="color:#075b7e">www.kemlanfinancing.com</a></td></tr></table>`;
    const emailResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': `loan-rejection/${history.id}` },
      body: JSON.stringify({
        from,
        to: [application.email],
        subject: 'Update on your KemLan Financing application',
        text,
        html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#173747"><p>Dear ${applicantName},</p><p>Thank you for applying to KemLan Financing Limited.</p><p>After reviewing your application under our credit scoring and risk assessment criteria, we regret to advise that it has not been approved at this time. Our review considers your income, financial obligations, document verification, and overall risk profile.</p><p>This decision is final for this application. You may reapply in the future if your financial circumstances or supporting documents materially change.</p><p>Application reference: <strong>${reference}</strong></p>${signatureHtml}</div>`
      })
    });
    const emailResult = await emailResponse.json().catch(() => ({}));
    if (!emailResponse.ok) {
      const reason = String(emailResult.message || 'The email provider could not send this message.').slice(0, 500);
      const failedStatus = await updateRejectionEmailDelivery(base, privilegedHeaders, applicationId, history.id, 'failed', reason);
      if (!failedStatus.ok) console.error('Could not record failed rejection email:', failedStatus.status, (await failedStatus.text().catch(() => '')).slice(0, 1000));
      return json(res, 502, { error: `The application was rejected, but the notification email failed: ${reason}` });
    }

    const saved = await updateRejectionEmailDelivery(base, privilegedHeaders, applicationId, history.id, 'sent');
    if (!saved.ok) return json(res, 502, { error: 'Email was sent, but its delivery status could not be recorded. Retrying is safe.' });
    if (!(await saved.json().catch(() => [])).length) return json(res, 502, { error: 'Email was sent, but its delivery status could not be recorded. Retrying is safe.' });
    return json(res, 200, { ok: true });
  } catch {
    return json(res, 502, { error: 'Could not send the rejection notification. Please retry from the application.' });
  }
}
