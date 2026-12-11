import { randomBytes,createHash } from 'node:crypto';
import { missingRequiredDocuments,sendApplicantEmail } from '../../lib/applicant-email.js';

const json = (res,status,body) => res.status(status).setHeader('Content-Type','application/json; charset=utf-8').send(JSON.stringify(body));
const serviceHeaders = key => key.startsWith('sb_secret_') ? {apikey:key} : {apikey:key,Authorization:`Bearer ${key}`};
const DAY = 24*60*60*1000;
const jamaicaDayNumber = value => {
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Jamaica',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(value));
  const date = Object.fromEntries(parts.map(part=>[part.type,part.value]));
  return Math.floor(Date.UTC(Number(date.year),Number(date.month)-1,Number(date.day))/DAY);
};

async function requestJson(url,headers,options={}) {
  const response = await fetch(url,{...options,headers:{...headers,...options.headers}});
  const text = await response.text();
  let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!response.ok) throw new Error(typeof body === 'object' ? body?.message || body?.error_description || `Supabase returned ${response.status}` : `Supabase returned ${response.status}`);
  return body;
}

async function getApplication(base,headers,id) {
  const query = new URLSearchParams({select:'id,first_name,last_name,email,status,uploaded_documents,incomplete_since,incomplete_cycle_id',id:`eq.${id}`,limit:'1'});
  return (await requestJson(`${base}/rest/v1/loan_applications?${query}`,headers))?.[0] || null;
}

async function createEvent(base,headers,applicationId,eventType,cycleId=null) {
  const response = await fetch(`${base}/rest/v1/application_email_events`,{
    method:'POST',headers:{...headers,'Content-Type':'application/json',Prefer:'resolution=ignore-duplicates,return=representation'},
    body:JSON.stringify({application_id:applicationId,event_type:eventType,incomplete_cycle_id:cycleId})
  });
  if (!response.ok) throw new Error(`Could not queue ${eventType} email.`);
  const inserted = await response.json();
  if (inserted?.length) return inserted[0];
  const query = new URLSearchParams({select:'id,application_id,event_type,incomplete_cycle_id,email_status,attempt_count',application_id:`eq.${applicationId}`,event_type:`eq.${eventType}`,incomplete_cycle_id:cycleId ? `eq.${cycleId}` : 'is.null',limit:'1'});
  return (await requestJson(`${base}/rest/v1/application_email_events?${query}`,headers))?.[0] || null;
}

async function createSecureUploadLink(base,headers,applicationId) {
  const rawToken = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = new Date(Date.now()+7*DAY).toISOString();
  await requestJson(`${base}/rest/v1/document_upload_requests`,headers,{
    method:'POST',headers:{'Content-Type':'application/json',Prefer:'return=minimal'},
    body:JSON.stringify({application_id:applicationId,token_hash:tokenHash,expires_at:expiresAt,created_by:null})
  });
  const origin = (process.env.PUBLIC_SITE_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '')).replace(/\/$/,'');
  if (!origin) throw new Error('Set PUBLIC_SITE_URL in Vercel to create applicant upload links.');
  return `${origin}/upload-documents.html#token=${rawToken}`;
}

async function patchEvent(base,headers,id,fields) {
  await requestJson(`${base}/rest/v1/application_email_events?id=eq.${encodeURIComponent(id)}`,headers,{
    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(fields)
  });
}

async function processEvent(base,headers,event,knownApplication=null) {
  if (!event || !['pending','failed'].includes(event.email_status)) return 'skipped';
  const claimResponse = await fetch(`${base}/rest/v1/application_email_events?id=eq.${encodeURIComponent(event.id)}&email_status=in.(pending,failed)`,{
    method:'PATCH',headers:{...headers,'Content-Type':'application/json',Prefer:'return=representation'},
    body:JSON.stringify({email_status:'sending',attempt_count:(event.attempt_count || 0)+1,last_error:null})
  });
  if (!claimResponse.ok || !(await claimResponse.json()).length) return 'skipped';
  try {
    const application = knownApplication || await getApplication(base,headers,event.application_id);
    if (!application) throw new Error('Application record not found.');
    const reminder = event.event_type.startsWith('incomplete_reminder_');
    if (reminder && (application.status !== 'incomplete' || application.incomplete_cycle_id !== event.incomplete_cycle_id)) {
      await patchEvent(base,headers,event.id,{email_status:'skipped',last_error:'Skipped because the application is no longer in this incomplete cycle.'});
      return 'skipped';
    }
    const missing = reminder ? missingRequiredDocuments(application) : [];
    if (reminder && !missing.length) {
      await patchEvent(base,headers,event.id,{email_status:'skipped',last_error:'Skipped because all required documents are now present.'});
      return 'skipped';
    }
    const uploadUrl = reminder ? await createSecureUploadLink(base,headers,event.application_id) : '';
    const deadline = reminder ? new Date(new Date(application.incomplete_since).getTime()+4*DAY) : null;
    const providerId = await sendApplicantEmail(application,event,{missing,uploadUrl,deadline});
    await patchEvent(base,headers,event.id,{email_status:'sent',provider_message_id:providerId,sent_at:new Date().toISOString(),last_error:null});
    return 'sent';
  } catch (error) {
    await patchEvent(base,headers,event.id,{email_status:'failed',last_error:String(error.message || 'Email delivery failed').slice(0,500)}).catch(()=>{});
    return 'failed';
  }
}

async function listDueEvents(base,headers) {
  const query = new URLSearchParams({select:'id,application_id,event_type,incomplete_cycle_id,email_status,attempt_count,created_at',email_status:'in.(pending,failed)',order:'created_at.asc',limit:'100'});
  return requestJson(`${base}/rest/v1/application_email_events?${query}`,headers);
}

async function processIncompleteApplication(base,headers,application,stats) {
  if (!application.incomplete_since || !application.incomplete_cycle_id || application.status !== 'incomplete') return;
  const missing = missingRequiredDocuments(application);
  if (!missing.length) return;
  const ageDays = jamaicaDayNumber(Date.now())-jamaicaDayNumber(application.incomplete_since);
  if (ageDays < 1) return;
  const types = ['incomplete_reminder_1','incomplete_reminder_2','incomplete_reminder_3'];
  const eventsQuery = new URLSearchParams({select:'event_type,email_status',application_id:`eq.${application.id}`,incomplete_cycle_id:`eq.${application.incomplete_cycle_id}`,event_type:'in.(incomplete_reminder_1,incomplete_reminder_2,incomplete_reminder_3)'});
  const existing = await requestJson(`${base}/rest/v1/application_email_events?${eventsQuery}`,headers);
  const sentTypes = new Set(existing.filter(item=>item.email_status==='sent').map(item=>item.event_type));
  const nextReminder = types.findIndex(type=>!sentTypes.has(type));
  if (nextReminder >= 0 && ageDays >= nextReminder+1) {
    const event = await createEvent(base,headers,application.id,types[nextReminder],application.incomplete_cycle_id);
    const result = await processEvent(base,headers,event,application);
    stats[`reminder${nextReminder+1}_${result}`]++;
    return; // Send no more than one reminder in a daily run.
  }
  if (ageDays >= 4 && sentTypes.size === 3) {
    const cancel = await requestJson(`${base}/rest/v1/rpc/cancel_incomplete_application_after_reminders`,headers,{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({p_application_id:application.id,p_cycle_id:application.incomplete_cycle_id})
    });
    if (cancel === true) stats.cancelled++;
  }
}

export default async function handler(req,res) {
  if (req.method !== 'GET' && req.method !== 'POST') { res.setHeader('Allow','GET, POST'); return json(res,405,{error:'Method not allowed.'}); }
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) return json(res,401,{error:'Unauthorized.'});
  const base = (process.env.SUPABASE_URL || '').replace(/\/$/,'');
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !secret || !process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) return json(res,503,{error:'Configure SUPABASE_URL, SUPABASE_SECRET_KEY, RESEND_API_KEY, and EMAIL_FROM in Vercel.'});
  const headers = serviceHeaders(secret);
  const stats = {status_sent:0,status_failed:0,reminder1_sent:0,reminder1_failed:0,reminder1_skipped:0,reminder2_sent:0,reminder2_failed:0,reminder2_skipped:0,reminder3_sent:0,reminder3_failed:0,reminder3_skipped:0,cancelled:0,cancellation_email_sent:0,cancellation_email_failed:0};
  try {
    for (const event of await listDueEvents(base,headers)) {
      if (event.event_type.startsWith('incomplete_reminder_')) continue;
      const result = await processEvent(base,headers,event);
      if (event.event_type === 'incomplete_cancelled') stats[`cancellation_email_${result}`] = (stats[`cancellation_email_${result}`] || 0)+1;
      else if (result === 'sent') stats.status_sent++;
      else if (result === 'failed') stats.status_failed++;
    }
    const query = new URLSearchParams({select:'id,first_name,last_name,email,status,uploaded_documents,incomplete_since,incomplete_cycle_id',status:'eq.incomplete',deleted_at:'is.null',order:'incomplete_since.asc.nullslast',limit:'500'});
    const applications = await requestJson(`${base}/rest/v1/loan_applications?${query}`,headers);
    for (const application of applications) await processIncompleteApplication(base,headers,application,stats);
    for (const event of await listDueEvents(base,headers)) {
      if (event.event_type !== 'incomplete_cancelled') continue;
      const result = await processEvent(base,headers,event);
      if (result === 'sent') stats.cancellation_email_sent++;
      if (result === 'failed') stats.cancellation_email_failed++;
    }
    return json(res,200,{ok:true,processed:applications.length,stats});
  } catch (error) {
    console.error('Applicant email automation failed:',error);
    return json(res,502,{error:error.message || 'Applicant email automation failed.',stats});
  }
}
