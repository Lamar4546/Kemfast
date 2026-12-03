const BUCKET = 'loan-documents';
const json = (res, status, body) => res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));
const privilegedHeaders = key => key.startsWith('sb_secret_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function dateValue(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{4})[:/-](\d{2})[:/-](\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/);
  if (!match) return Number.isNaN(Date.parse(value)) ? null : Date.parse(value);
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4] || 0), Number(match[5] || 0), Number(match[6] || 0));
}

function summarize(result, file) {
  const groups = result.metadata || {};
  const merged = Object.assign({}, ...Object.values(groups).filter(value => value && typeof value === 'object' && !Array.isArray(value)));
  const pick = (...names) => {
    for (const name of names) if (typeof merged[name] === 'string' && merged[name].trim()) return merged[name].trim().slice(0, 160);
    return null;
  };
  const created = pick('CreateDate', 'CreationDate', 'DateTimeOriginal');
  const modified = pick('ModifyDate', 'ModDate', 'MetadataDate');
  const producer = pick('Producer', 'Software', 'CreatorTool', 'Creator');
  const credentials = result.contentCredentials && typeof result.contentCredentials === 'object' ? result.contentCredentials : {};
  const flags = [];
  let verdict = 'limited';
  if (credentials.state === 'invalid' && credentials.reason === 'changed') {
    verdict = 'possible_tampering';
    flags.push('Embedded Content Credentials indicate the file changed after it was signed.');
  }
  const editorPattern = /ilovepdf|smallpdf|acrobat|pdf.?edit|photoshop|gimp|canva/i;
  if (producer && editorPattern.test(producer)) flags.push(`Editing software appears in file metadata: ${producer}`);
  const createdTime = dateValue(created);
  const modifiedTime = dateValue(modified);
  if (createdTime !== null && modifiedTime !== null && modifiedTime - createdTime > 24 * 60 * 60 * 1000) {
    flags.push('The file’s recorded modified date is later than its creation date.');
  }
  if (verdict !== 'possible_tampering' && flags.length) verdict = 'needs_review';
  if (verdict === 'limited' && (created || modified || producer || credentials.state)) verdict = 'no_clear_signals';
  return {
    provider: 'ExifTools.com',
    method: 'Metadata and signed Content Credentials screening',
    verdict,
    checkedAt: new Date().toISOString(),
    fileName: file.name,
    mimeType: file.content_type,
    created,
    modified,
    producer,
    contentCredentials: credentials.state ? { state: String(credentials.state).slice(0, 40), reason: typeof credentials.reason === 'string' ? credentials.reason.slice(0, 80) : null } : null,
    flags,
    note: 'Metadata clues are not proof of fraud. A missing clue does not prove a document is genuine; staff must review the file and confirm it with the issuer when needed.'
  };
}

async function extractMetadata(url, key) {
  let response = await fetch('https://exiftools.com/api/v1/extract', {
    method: 'POST',
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url })
  });
  let result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 202) throw new Error(response.status === 401 ? 'ExifTools rejected the API key.' : 'ExifTools could not analyze this document.');
  for (let attempt = 0; result.status === 'processing' && result.uuid && attempt < 4; attempt++) {
    await wait(1000);
    response = await fetch(`https://exiftools.com/api/v1/extract/${encodeURIComponent(result.uuid)}`, { headers: { 'X-API-Key': key } });
    result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error('Could not retrieve the document analysis result from ExifTools.');
  }
  if (result.status !== 'completed') throw new Error('Document analysis is still processing. Try again in a few seconds.');
  return result;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const exifKey = process.env.EXIFTOOLS_API_KEY;
  if (!base || !anonKey || !serviceKey) return json(res, 503, { error: 'Secure document checking is not configured. Add SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SECRET_KEY to Vercel.' });
  if (!exifKey) return json(res, 503, { error: 'Add EXIFTOOLS_API_KEY to the Vercel production environment, then redeploy.' });
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token) return json(res, 401, { error: 'Please sign in again.' });
  const { applicationId, path } = req.body || {};
  if (typeof applicationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(applicationId) || typeof path !== 'string' || !path.startsWith(`${applicationId}/`) || path.includes('..')) {
    return json(res, 400, { error: 'Invalid document reference.' });
  }
  try {
    const userResponse = await fetch(`${base}/auth/v1/user`, { headers: { apikey: anonKey, Authorization: `Bearer ${token}` } });
    if (!userResponse.ok) return json(res, 401, { error: 'Your session expired. Sign in again.' });
    const user = await userResponse.json();
    const roleResponse = await fetch(`${base}/rest/v1/admin_users?select=role&user_id=eq.${encodeURIComponent(user.id)}&limit=1`, { headers: { apikey: anonKey, Authorization: `Bearer ${token}` } });
    if (!roleResponse.ok) return json(res, 502, { error: 'Could not verify staff permissions.' });
    const [staff] = await roleResponse.json();
    if (!staff || !['admin', 'desk1', 'desk2'].includes(staff.role)) return json(res, 403, { error: 'Document checks are available to Admin, Desk 1, and Desk 2.' });
    const applicationResponse = await fetch(`${base}/rest/v1/loan_applications?select=id,assigned_desk,uploaded_documents&id=eq.${encodeURIComponent(applicationId)}&limit=1`, { headers: { apikey: anonKey, Authorization: `Bearer ${token}` } });
    if (!applicationResponse.ok) return json(res, 502, { error: 'Could not verify the application documents.' });
    const [application] = await applicationResponse.json();
    const file = application?.uploaded_documents?.find(item => item?.path === path);
    if (!file) return json(res, 404, { error: 'Document not found for this application.' });
    if (!['application/pdf', 'image/jpeg'].includes(file.content_type)) return json(res, 400, { error: 'Only PDF and JPG uploads can be checked.' });

    const objectPath = path.split('/').map(encodeURIComponent).join('/');
    const signResponse = await fetch(`${base}/storage/v1/object/sign/${BUCKET}/${objectPath}`, {
      method: 'POST', headers: { ...privilegedHeaders(serviceKey), 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 300 })
    });
    const signed = await signResponse.json().catch(() => ({}));
    if (!signResponse.ok || !signed.signedURL) return json(res, 502, { error: 'Could not open this document from secure storage.' });
    const metadata = await extractMetadata(`${base}/storage/v1${signed.signedURL}`, exifKey);
    const summary = summarize(metadata, file);
    const saveResponse = await fetch(`${base}/rest/v1/application_document_checks`, {
      method: 'POST', headers: { ...privilegedHeaders(serviceKey), 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ application_id: applicationId, document_path: path, document_name: String(file.name || 'Applicant document').slice(0, 180), result: summary, checked_by: user.id, staff_role: staff.role })
    });
    if (!saveResponse.ok) {
      const saveError = await saveResponse.json().catch(() => ({}));
      const code = String(saveError.code || '');
      if (code === 'PGRST205' || code === '42P01') return json(res, 502, { error: 'The document was analyzed, but Supabase could not find application_document_checks. Apply supabase/migrations/20261203010000_document_completeness_and_checks.sql in SQL Editor, then retry.' });
      if (code === '42501') return json(res, 502, { error: 'The document was analyzed, but Supabase denied permission to save the check. Apply supabase/migrations/20261203030000_document_check_insert_access.sql in SQL Editor, then retry.' });
      return json(res, 502, { error: `The document was analyzed, but the result could not be saved${code ? ` (${code})` : ''}. Apply the document-check migration in Supabase and retry.` });
    }
    return json(res, 200, summary);
  } catch (error) {
    return json(res, 502, { error: error.message || 'Could not contact secure document analysis.' });
  }
}
