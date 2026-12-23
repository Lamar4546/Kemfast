import { createHash } from 'node:crypto';

const json = (res, status, body) => res.status(status).setHeader('Content-Type','application/json; charset=utf-8').send(JSON.stringify(body));
const serviceHeaders = key => key.startsWith('sb_secret_') ? {apikey:key} : {apikey:key,Authorization:`Bearer ${key}`};
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);
const required = ['Government ID','TRN','Recent photograph','Proof of address / JP letter','3 months payslips','2 months bank statements'];
function whatsappNumber(value) {
  const digits = String(value || '').replace(/\D/g,'');
  if (digits.length === 7) return `1876${digits}`;
  if (digits.length === 10 && /^(876|658)/.test(digits)) return `1${digits}`;
  return digits.length === 11 && /^1(876|658)/.test(digits) ? digits : null;
}

export default async function handler(req,res) {
  if (req.method !== 'POST') { res.setHeader('Allow','POST'); return json(res,405,{error:'Method not allowed.'}); }
  const base = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/$/,'');
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  const {applicationId,channel,url} = req.body || {};
  if (!base || !anon || !secret) return json(res,503,{error:'Secure application access is not configured.'});
  if (!token) return json(res,401,{error:'Please sign in again.'});
  if (typeof applicationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(applicationId) || !['email','whatsapp'].includes(channel)) return json(res,400,{error:'Invalid delivery request.'});
  let link, linkToken;
  try {
    link = new URL(url);
    const expectedOrigin = new URL(process.env.PUBLIC_SITE_URL).origin;
    linkToken = new URLSearchParams(link.hash.slice(1)).get('token');
    if (link.origin !== expectedOrigin || link.pathname !== '/upload-documents.html' || !/^[a-f0-9]{64}$/i.test(linkToken || '')) throw new Error();
  } catch { return json(res,400,{error:'Create a valid secure upload link first. Check PUBLIC_SITE_URL if this persists.'}); }
  const auth = {apikey:anon,Authorization:`Bearer ${token}`};
  const privileged = serviceHeaders(secret);
  try {
    const userResponse = await fetch(`${base}/auth/v1/user`,{headers:auth});
    if (!userResponse.ok) return json(res,401,{error:'Your session expired. Sign in again.'});
    const user = await userResponse.json();
    const staff = await fetch(`${base}/rest/v1/admin_users?select=role&user_id=eq.${encodeURIComponent(user.id)}&limit=1`,{headers:auth});
    if (!staff.ok || !(await staff.json()).some(item=>['admin','desk1','desk2','desk3'].includes(item.role))) return json(res,403,{error:'Authorized staff access is required.'});
    const access = await fetch(`${base}/rest/v1/loan_applications?select=id,first_name,email,phone,uploaded_documents,whatsapp_document_updates_consent&id=eq.${encodeURIComponent(applicationId)}&limit=1`,{headers:auth});
    if (!access.ok) return json(res,502,{error:'Could not verify application access.'});
    const [app] = await access.json();
    if (!app) return json(res,404,{error:'Application not found in your workspace.'});
    const hash = createHash('sha256').update(linkToken).digest('hex');
    const requestQuery = new URLSearchParams({select:'id',application_id:`eq.${applicationId}`,token_hash:`eq.${hash}`,revoked_at:'is.null',expires_at:`gt.${new Date().toISOString()}`,limit:'1'});
    const request = await fetch(`${base}/rest/v1/document_upload_requests?${requestQuery}`,{headers:privileged});
    if (!request.ok || !(await request.json()).length) return json(res,409,{error:'This upload link has expired or was replaced. Create a new link.'});
    const name = app.first_name || 'Applicant';
    const missing = required.filter(type=>!(Array.isArray(app.uploaded_documents) ? app.uploaded_documents : []).some(file=>file?.document_type === type));
    const message = `Please use this secure link to upload your ${missing.length ? `outstanding documents (${missing.join(', ')})` : 'requested documents'}.`;
    if (channel === 'email') {
      if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) return json(res,503,{error:'Configure RESEND_API_KEY and EMAIL_FROM in Vercel.'});
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(app.email || '')) return json(res,400,{error:'The application has no valid email address.'});
      const response = await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json','Idempotency-Key':`document-link/${hash}/email`},body:JSON.stringify({from:process.env.EMAIL_FROM,to:[app.email],subject:'Secure document upload | KemLan Financing',text:`Dear ${name},\n\n${message}\n\n${link.href}\n\nKemLan Financing Limited`,html:`<p>Dear ${escapeHtml(name)},</p><p>${escapeHtml(message)}</p><p><a href="${escapeHtml(link.href)}">Upload documents securely</a></p><p>KemLan Financing Limited</p>`})});
      if (!response.ok) return json(res,502,{error:'Email delivery failed. Check the Resend configuration and delivery logs.'});
    } else {
      const {WHATSAPP_ACCESS_TOKEN:accessToken,WHATSAPP_PHONE_NUMBER_ID:phoneId,WHATSAPP_GRAPH_API_VERSION:version,WHATSAPP_TEMPLATE_NAME:template,WHATSAPP_TEMPLATE_LANGUAGE:language} = process.env;
      if (!accessToken || !phoneId || !version || !template || !language) return json(res,503,{error:'Configure the WhatsApp Cloud API and approved template in Vercel.'});
      if (!app.whatsapp_document_updates_consent) return json(res,403,{error:'The applicant has not consented to WhatsApp document updates.'});
      const phone = whatsappNumber(app.phone);
      if (!phone) return json(res,400,{error:'The application has no valid Jamaican WhatsApp number.'});
      const response = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`,{method:'POST',headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',to:phone,type:'template',template:{name:template,language:{code:language},components:[{type:'body',parameters:[{type:'text',text:name},{type:'text',text:message},{type:'text',text:link.href}]}]}})});
      if (!response.ok) return json(res,502,{error:'WhatsApp delivery failed. Check the Cloud API template and delivery logs.'});
    }
    return json(res,200,{sent:true});
  } catch { return json(res,502,{error:'The upload link could not be sent. Please try again.'}); }
}
