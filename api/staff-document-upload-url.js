const BUCKET = 'loan-documents';
const MAX_BYTES = 8 * 1024 * 1024;
const DOCUMENT_TYPES = new Set(['Government ID','TRN','Recent photograph','Proof of address / JP letter','3 months payslips','2 months bank statements','Work ID']);
const json = (res, status, body) => res.status(status).setHeader('Content-Type','application/json; charset=utf-8').send(JSON.stringify(body));
const privilegedHeaders = key => key.startsWith('sb_secret_') ? { apikey:key } : { apikey:key, Authorization:`Bearer ${key}` };

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow','POST'); return json(res,405,{error:'Method not allowed.'}); }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/,'');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !anonKey || !serviceKey) return json(res,503,{error:'Staff document uploads are not configured on the server.'});
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  if (!token) return json(res,401,{error:'Sign in to the staff dashboard before uploading.'});
  const { applicationId,fileName,contentType,size,documentType } = req.body || {};
  if (typeof applicationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(applicationId)) return json(res,400,{error:'Invalid application reference.'});
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 180 || !DOCUMENT_TYPES.has(documentType) || !Number.isInteger(size) || size < 1 || size > MAX_BYTES) return json(res,400,{error:'Choose a listed document type and a file no larger than 8 MB.'});
  const extension = fileName.split('.').pop().toLowerCase();
  const isPdf = contentType === 'application/pdf' && extension === 'pdf';
  const isJpg = contentType === 'image/jpeg' && ['jpg','jpeg'].includes(extension);
  if (documentType === '2 months bank statements' ? !isPdf : !(isPdf || isJpg)) return json(res,400,{error:documentType === '2 months bank statements' ? 'Bank statements must be PDF files.' : 'Documents must be PDF or JPG files.'});
  try {
    const userResponse = await fetch(`${base}/auth/v1/user`,{headers:{apikey:anonKey,Authorization:`Bearer ${token}`}});
    if (!userResponse.ok) return json(res,401,{error:'Your staff session expired. Sign in again.'});
    const user = await userResponse.json();
    const staffResponse = await fetch(`${base}/rest/v1/admin_users?select=role&user_id=eq.${encodeURIComponent(user.id)}&limit=1`,{headers:{apikey:anonKey,Authorization:`Bearer ${token}`}});
    if (!staffResponse.ok) return json(res,502,{error:'Could not verify staff permissions.'});
    const [staff] = await staffResponse.json();
    if (!staff || !['admin','desk1','desk2','desk3'].includes(staff.role)) return json(res,403,{error:'Authorized staff access is required.'});
    const applicationResponse = await fetch(`${base}/rest/v1/loan_applications?select=id&id=eq.${encodeURIComponent(applicationId)}&deleted_at=is.null&limit=1`,{headers:privilegedHeaders(serviceKey)});
    if (!applicationResponse.ok) return json(res,502,{error:'Could not verify access to this application.'});
    if (!(await applicationResponse.json()).length) return json(res,404,{error:'Application not found in your authorized workspace.'});
    const path = `${applicationId}/${crypto.randomUUID()}.${extension}`;
    const signedResponse = await fetch(`${base}/storage/v1/object/upload/sign/${BUCKET}/${path}`,{method:'POST',headers:{...privilegedHeaders(serviceKey),'Content-Type':'application/json'},body:JSON.stringify({})});
    const signed = await signedResponse.json().catch(()=>({}));
    if (!signedResponse.ok || !signed.url || !signed.token) return json(res,502,{error:'Could not prepare the secure upload.'});
    return json(res,200,{path,token:signed.token,uploadUrl:`${base}/storage/v1${signed.url}`,name:fileName.trim(),contentType,documentType,size});
  } catch {
    return json(res,502,{error:'Could not contact secure document storage.'});
  }
}
