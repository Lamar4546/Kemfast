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

const OPTIONAL_PUBLIC_COLUMNS = new Set([
  'middle_name', 'other_phone', 'branch_department', 'promo_code', 'documents',
  'uploaded_documents', 'marketing_consent', 'ai_processing_consent',
  'whatsapp_document_updates_consent'
]);

function missingSchemaColumn(result) {
  if (result?.code !== 'PGRST204') return null;
  const message = [result.message, result.details, result.hint].filter(Boolean).join(' ');
  return message.match(/(?:the\s+)?['\"]([a-z_]+)['\"]\s+column/i)?.[1] || null;
}

function failedConstraint(result) {
  const message = [result?.message, result?.details, result?.hint].filter(Boolean).join(' ');
  return message.match(/constraint\s+["']([^"']+)["']/i)?.[1] || null;
}

function validateNumericFields(application) {
  if (!/^(?:\d{9}|\d{3}-\d{3}-\d{3})$/.test(String(application.trn || '').trim())) {
    return 'Enter the 9 digit TRN using numbers only.';
  }
  for (const [field, label] of [
    ['phone', 'Mobile number'], ['other_phone', 'Other phone'], ['company_phone', 'Company phone'],
    ['supervisor_phone', 'Supervisor phone'], ['family_ref_phone', 'Family reference phone'], ['other_ref_phone', 'Non-family reference phone']
  ]) {
    const value = String(application[field] || '').trim();
    if (!value && field === 'other_phone') continue;
    if (!/^[0-9+() -]+$/.test(value) || value.replace(/\D/g, '').length < 7 || value.replace(/\D/g, '').length > 15) {
      return `${label} must contain 7 to 15 digits and no letters.`;
    }
  }
  for (const [field, label, minimum] of [['net_pay', 'Net pay', 0], ['loan_amount', 'Amount requested', 1]]) {
    const amount = Number(application[field]);
    if (!Number.isFinite(amount) || amount < minimum || amount > 9999999999.99 || !/^\d+(?:\.\d{1,2})?$/.test(String(application[field] ?? ''))) {
      return `${label} must be a valid number with up to two decimal places.`;
    }
  }
  return null;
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
  const numericError = validateNumericFields(application);
  if (numericError) return json(res, 400, { error: numericError });

  try {
    let retryApplication = { ...application };
    let response;
    let result;
    let removedOptionalColumns = new Set();
    for (let attempt = 0; attempt < OPTIONAL_PUBLIC_COLUMNS.size + 1; attempt++) {
      ({ response, result } = await insertApplication(base, anonKey, retryApplication));
      if (response.ok) return json(res, 201, {
        submitted: true,
        whatsappConsentStored: !removedOptionalColumns.has('whatsapp_document_updates_consent'),
        aiConsentStored: !removedOptionalColumns.has('ai_processing_consent')
      });
      const missingColumn = missingSchemaColumn(result);
      if (!missingColumn || !OPTIONAL_PUBLIC_COLUMNS.has(missingColumn) || removedOptionalColumns.has(missingColumn)) break;
      delete retryApplication[missingColumn];
      removedOptionalColumns.add(missingColumn);
    }
    if (!response.ok) {
      const message = [result.message, result.details, result.hint].filter(Boolean).join(' ');
      const code = String(result.code || 'unknown').slice(0, 40);
      const category = /row-level security|permission denied|not allowed/i.test(String(result.message || '')) ? 'permission_or_policy'
        : /constraint|violates/i.test(String(result.message || '')) ? 'data_constraint'
          : /column|schema cache|PGRST204/i.test(String(result.message || '')) ? 'schema_mismatch' : 'supabase_error';
      console.error('Public application insert failed:', {
        status: response.status,
        code,
        category,
        missingOptionalColumn: missingSchemaColumn(result),
        constraint: failedConstraint(result)
      });
      return json(res, response.status >= 500 ? 502 : response.status, { error: 'We could not save your application. Please try again, or call (876) 790-7674 for help.' });
    }
  } catch {
    return json(res, 502, { error: 'We could not reach the application service. Please check your connection and try again, or call (876) 790-7674 for help.' });
  }
}
