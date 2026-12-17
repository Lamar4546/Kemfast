import { createHash, randomBytes } from 'node:crypto';

const REQUIRED_DOCUMENT_TYPES = ['Government ID', 'TRN', 'Recent photograph', 'Proof of address / JP letter', '3 months payslips', '2 months bank statements'];
const CLAUDE_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001';
const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));
const serviceHeaders = key => key.startsWith('sb_secret_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };

function missingDocuments(application) {
  const uploaded = new Set((Array.isArray(application.uploaded_documents) ? application.uploaded_documents : []).map(file => file?.document_type));
  return REQUIRED_DOCUMENT_TYPES.filter(type => !uploaded.has(type));
}

function jamaicanWhatsAppNumber(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 7) return `1876${digits}`;
  if (digits.length === 10 && digits.startsWith('876')) return `1${digits}`;
  if (digits.length === 11 && digits.startsWith('1876')) return digits;
  return null;
}

async function anthropicDraft(missing) {
  const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID?.trim();
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', ...(workspaceId ? { 'anthropic-workspace-id': workspaceId } : {}) },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 180,
      system: 'Write a short, courteous WhatsApp message from Kemlan Financing. Tell the applicant their application is incomplete, list only the missing document names provided, and ask them to use the secure upload link that will be added after your draft. Do not invent a deadline, promise approval, mention sensitive data, or include a link. Return only the message text, at most 65 words.',
      messages: [{ role: 'user', content: `Missing required documents: ${missing.join(', ')}` }]
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error?.message || 'Claude could not draft the message.');
  const draft = result.content?.find(part => part.type === 'text')?.text?.trim();
  if (!draft || draft.length > 1000) throw new Error('Claude returned an invalid message draft.');
  return draft;
}

async function sendWhatsApp(phone, firstName, draft, uploadUrl) {
  const version = process.env.WHATSAPP_GRAPH_API_VERSION;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const url = `https://graph.facebook.com/${version}/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: phone, type: 'template',
      template: {
        name: process.env.WHATSAPP_TEMPLATE_NAME,
        language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE },
        components: [{ type: 'body', parameters: [
          { type: 'text', text: firstName },
          { type: 'text', text: draft },
          { type: 'text', text: uploadUrl }
        ] }]
      }
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error?.message || 'WhatsApp could not send the message.');
  return result.messages?.[0]?.id || null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  const base = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const anthropicReady = process.env.ANTHROPIC_API_KEY;
  const whatsAppReady = process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_GRAPH_API_VERSION && process.env.WHATSAPP_TEMPLATE_NAME && process.env.WHATSAPP_TEMPLATE_LANGUAGE;
  if (!base || !secret || !anthropicReady || !whatsAppReady || !process.env.PUBLIC_SITE_URL) return json(res, 503, { error: 'The automated WhatsApp follow-up is not fully configured.' });

  const applicationId = req.body?.applicationId;
  if (typeof applicationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(applicationId)) return json(res, 400, { error: 'Invalid application reference.' });

  const headers = { ...serviceHeaders(secret), 'Content-Type': 'application/json' };
  try {
    const appResponse = await fetch(`${base}/rest/v1/loan_applications?select=id,first_name,phone,status,uploaded_documents,whatsapp_document_updates_consent,whatsapp_document_followup_status&id=eq.${encodeURIComponent(applicationId)}&limit=1`, { headers });
    if (!appResponse.ok) return json(res, 502, { error: 'Could not check the submitted application.' });
    const [application] = await appResponse.json();
    if (!application) return json(res, 404, { error: 'Application not found.' });
    if (!application.whatsapp_document_updates_consent) return json(res, 200, { sent: false, reason: 'No WhatsApp consent.' });
    const missing = missingDocuments(application);
    if (!missing.length) return json(res, 200, { sent: false, reason: 'Application is complete.' });
    if (application.status !== 'incomplete') return json(res, 200, { sent: false, reason: 'Application is not incomplete.' });
    const phone = jamaicanWhatsAppNumber(application.phone);
    if (!phone) return json(res, 400, { error: 'Applicant phone number is not a valid Jamaican WhatsApp number.' });

    const claim = await fetch(`${base}/rest/v1/loan_applications?id=eq.${encodeURIComponent(applicationId)}&whatsapp_document_followup_status=in.(not_sent,failed)`, {
      method: 'PATCH', headers: { ...headers, Prefer: 'return=representation' }, body: JSON.stringify({ whatsapp_document_followup_status: 'sending', whatsapp_document_followup_error: null })
    });
    if (!claim.ok) return json(res, 502, { error: 'Could not reserve the follow-up message.' });
    if (!(await claim.json()).length) return json(res, 200, { sent: false, reason: 'A follow-up was already attempted.' });

    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    await fetch(`${base}/rest/v1/document_upload_requests?application_id=eq.${encodeURIComponent(applicationId)}&revoked_at=is.null`, { method: 'PATCH', headers, body: JSON.stringify({ revoked_at: new Date().toISOString() }) });
    const linkResponse = await fetch(`${base}/rest/v1/document_upload_requests`, {
      method: 'POST', headers: { ...headers, Prefer: 'return=minimal' },
      body: JSON.stringify({ application_id: applicationId, token_hash: tokenHash, expires_at: expiresAt, created_by: null })
    });
    if (!linkResponse.ok) throw new Error('Could not create the secure upload link. Apply the automated WhatsApp migration and retry.');
    const uploadUrl = `${new URL(process.env.PUBLIC_SITE_URL).origin}/upload-documents.html#token=${rawToken}`;

    const draft = await anthropicDraft(missing);
    const messageId = await sendWhatsApp(phone, application.first_name, draft, uploadUrl);
    const update = await fetch(`${base}/rest/v1/loan_applications?id=eq.${encodeURIComponent(applicationId)}`, {
      method: 'PATCH', headers, body: JSON.stringify({ whatsapp_document_followup_status: 'sent', whatsapp_document_followup_sent_at: new Date().toISOString(), whatsapp_document_followup_message_id: messageId, whatsapp_document_followup_error: null })
    });
    if (!update.ok) return json(res, 502, { error: 'WhatsApp sent, but the delivery record could not be updated.' });
    return json(res, 200, { sent: true });
  } catch (error) {
    await fetch(`${base}/rest/v1/loan_applications?id=eq.${encodeURIComponent(applicationId)}&whatsapp_document_followup_status=eq.sending`, {
      method: 'PATCH', headers, body: JSON.stringify({ whatsapp_document_followup_status: 'failed', whatsapp_document_followup_error: String(error.message || 'Follow-up failed').slice(0, 500) })
    }).catch(() => {});
    return json(res, 502, { error: error.message || 'The WhatsApp follow-up could not be sent.' });
  }
}
