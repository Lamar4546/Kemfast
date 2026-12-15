const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!base || !anonKey) return json(res, 503, { error: 'The application service is temporarily unavailable. Please call (876) 790-7674 for help.' });

  const application = req.body;
  if (!application || typeof application !== 'object' || Array.isArray(application) || typeof application.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(application.id)) {
    return json(res, 400, { error: 'The application details could not be read. Please refresh the page and try again.' });
  }

  try {
    const response = await fetch(`${base}/rest/v1/loan_applications`, {
      method: 'POST',
      headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify(application),
      signal: AbortSignal.timeout(20000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = String(result.message || result.details || '');
      if (/whatsapp_document_updates_consent|ai_processing_consent|schema cache/i.test(message)) {
        const retryApplication = { ...application };
        const removeWhatsappConsent = /whatsapp_document_updates_consent|schema cache/i.test(message);
        const removeAiConsent = /ai_processing_consent|schema cache/i.test(message);
        if (removeWhatsappConsent) delete retryApplication.whatsapp_document_updates_consent;
        if (removeAiConsent) delete retryApplication.ai_processing_consent;
        const retry = await fetch(`${base}/rest/v1/loan_applications`, {
          method: 'POST',
          headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify(retryApplication),
          signal: AbortSignal.timeout(20000)
        });
        if (retry.ok) return json(res, 201, {
          submitted: true,
          whatsappConsentStored: !removeWhatsappConsent,
          aiConsentStored: !removeAiConsent
        });
      }
      return json(res, response.status >= 500 ? 502 : response.status, { error: 'We could not save your application. Please try again, or call (876) 790-7674 for help.' });
    }
    return json(res, 201, { submitted: true, whatsappConsentStored: true, aiConsentStored: true });
  } catch {
    return json(res, 502, { error: 'We could not reach the application service. Please check your connection and try again, or call (876) 790-7674 for help.' });
  }
}
