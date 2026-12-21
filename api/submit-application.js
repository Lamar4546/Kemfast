const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));

function publicKeyHeaders(key) {
  const headers = { apikey: key, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  // Supabase publishable keys are API keys, not JWTs, so do not send them as
  // Authorization bearer tokens. Legacy anon keys are JWTs and can be sent as both.
  if (!key.startsWith('sb_publishable_')) headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function insertApplication(base, key, application) {
  const response = await fetch(`${base}/rest/v1/loan_applications`, {
    method: 'POST',
    headers: publicKeyHeaders(key),
    body: JSON.stringify(application),
    signal: AbortSignal.timeout(20000)
  });
  const result = await response.json().catch(() => ({}));
  return { response, result };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!base || !anonKey) return json(res, 503, { error: 'The application service is temporarily unavailable. Please call (876) 790-7674 for help.' });

  const application = req.body;
  if (!application || typeof application !== 'object' || Array.isArray(application) || typeof application.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(application.id)) {
    return json(res, 400, { error: 'The application details could not be read. Please refresh the page and try again.' });
  }

  try {
    const firstAttempt = await insertApplication(base, anonKey, application);
    let { response, result } = firstAttempt;
    if (!response.ok) {
      const message = [result.message, result.details, result.hint].filter(Boolean).join(' ');
      const schemaCacheError = /schema cache|PGRST204/i.test(message) || result.code === 'PGRST204';
      const missingWhatsappConsent = /whatsapp_document_updates_consent/i.test(message);
      const missingAiConsent = /ai_processing_consent/i.test(message);
      if (schemaCacheError || missingWhatsappConsent || missingAiConsent) {
        const retryApplication = { ...application };
        const removeWhatsappConsent = missingWhatsappConsent || schemaCacheError;
        const removeAiConsent = missingAiConsent || schemaCacheError;
        if (removeWhatsappConsent) delete retryApplication.whatsapp_document_updates_consent;
        if (removeAiConsent) delete retryApplication.ai_processing_consent;
        const retry = await insertApplication(base, anonKey, retryApplication);
        if (retry.response.ok) return json(res, 201, {
          submitted: true,
          whatsappConsentStored: !removeWhatsappConsent,
          aiConsentStored: !removeAiConsent
        });
        response = retry.response;
        result = retry.result;
      }
      const code = String(result.code || 'unknown').slice(0, 40);
      const category = /row-level security|permission denied|not allowed/i.test(String(result.message || '')) ? 'permission_or_policy'
        : /constraint|violates/i.test(String(result.message || '')) ? 'data_constraint'
          : /column|schema cache|PGRST204/i.test(String(result.message || '')) ? 'schema_mismatch' : 'supabase_error';
      console.error('Public application insert failed:', { status: response.status, code, category });
      return json(res, response.status >= 500 ? 502 : response.status, { error: 'We could not save your application. Please try again, or call (876) 790-7674 for help.' });
    }
    return json(res, 201, { submitted: true, whatsappConsentStored: true, aiConsentStored: true });
  } catch {
    return json(res, 502, { error: 'We could not reach the application service. Please check your connection and try again, or call (876) 790-7674 for help.' });
  }
}
