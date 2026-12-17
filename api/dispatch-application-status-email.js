import { sendApplicantEmail } from '../lib/applicant-email.js';

const json = (res,status,body) => res.status(status).setHeader('Content-Type','application/json; charset=utf-8').send(JSON.stringify(body));
const serviceHeaders = key => key.startsWith('sb_secret_') ? { apikey:key } : { apikey:key,Authorization:`Bearer ${key}` };

async function ensureEmailEvent(base,headers,applicationId,eventType) {
  const query = new URLSearchParams({select:'id',application_id:`eq.${applicationId}`,event_type:`eq.${eventType}`,limit:'1'});
  let response = await fetch(`${base}/rest/v1/application_email_events?${query}`,{headers});
  if (!response.ok) return {ok:false,status:response.status};
  if ((await response.json()).length) return {ok:true};
  response = await fetch(`${base}/rest/v1/application_email_events`,{
    method:'POST',headers:{...headers,'Content-Type':'application/json',Prefer:'return=minimal'},
    body:JSON.stringify({application_id:applicationId,event_type:eventType})
  });
  if (!response.ok && response.status !== 409) return {ok:false,status:response.status};
  // Confirm the queued event after an insert or a concurrent duplicate race.
  response = await fetch(`${base}/rest/v1/application_email_events?${query}`,{headers});
  if (!response.ok) return {ok:false,status:response.status};
  return {ok:(await response.json()).length > 0,status:response.status};
}

export default async function handler(req,res) {
  if (req.method !== 'POST') { res.setHeader('Allow','POST'); return json(res,405,{error:'Method not allowed.'}); }
  const base = (process.env.SUPABASE_URL || '').replace(/\/$/,'');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const token = (req.headers.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  const applicationId = req.body?.applicationId;
  const requestedEventType = req.body?.eventType || null;
  if (!base || !anonKey || !secret) return json(res,503,{error:'Applicant email delivery is not configured.'});
  if (!token) return json(res,401,{error:'Please sign in again.'});
  if (typeof applicationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(applicationId)) return json(res,400,{error:'Invalid application reference.'});
  if (requestedEventType && requestedEventType !== 'applicant_cancelled') return json(res,400,{error:'Unsupported status email type.'});
  const authHeaders = {apikey:anonKey,Authorization:`Bearer ${token}`};
  const privileged = serviceHeaders(secret);
  try {
    const userResponse = await fetch(`${base}/auth/v1/user`,{headers:authHeaders});
    if (!userResponse.ok) return json(res,401,{error:'Your staff session expired. Sign in again.'});
    const user = await userResponse.json();
    const staffResponse = await fetch(`${base}/rest/v1/admin_users?select=role&user_id=eq.${encodeURIComponent(user.id)}&limit=1`,{headers:authHeaders});
    if (!staffResponse.ok) return json(res,502,{error:'Could not verify staff permissions.'});
    if (!(await staffResponse.json()).length) return json(res,403,{error:'Authorized staff access is required.'});
    const accessQuery = new URLSearchParams({select:'id,status',id:`eq.${applicationId}`,limit:'1'});
    const accessResponse = await fetch(`${base}/rest/v1/loan_applications?${accessQuery}`,{headers:authHeaders});
    if (!accessResponse.ok) return json(res,502,{error:'Could not verify access to the application.'});
    const [application] = await accessResponse.json();
    if (!application) return json(res,404,{error:'Application not found in your staff workspace.'});
    const eventType = requestedEventType || (application.status === 'processing' ? 'processing_started' : application.status === 'fraud' ? 'fraud_cancelled' : null);
    if (!eventType) return json(res,409,{error:'This application has no sendable status email.'});
    if (requestedEventType === 'applicant_cancelled' && application.status !== 'cancelled') return json(res,409,{error:'The application must be cancelled before its email is sent.'});
    if (!requestedEventType && !['processing','fraud'].includes(application.status)) return json(res,409,{error:'The application is no longer in the email-triggering status.'});
    const queued = await ensureEmailEvent(base,privileged,applicationId,eventType);
    if (!queued.ok) {
      console.error('Could not ensure applicant status email queue event:',queued.status,eventType,applicationId);
      const label = eventType === 'applicant_cancelled' ? 'cancellation' : 'status';
      const hint = [400,404].includes(queued.status) ? ' Apply the latest applicant email queue migration in Supabase.' : '';
      return json(res,502,{error:`Could not queue the applicant ${label} email (Supabase ${queued.status}).${hint}`});
    }
    const query = new URLSearchParams({select:'id,application_id,event_type,email_status,attempt_count',application_id:`eq.${applicationId}`,event_type:`eq.${eventType}`,email_status:'in.(pending,failed)',order:'created_at.asc',limit:'5'});
    const eventResponse = await fetch(`${base}/rest/v1/application_email_events?${query}`,{headers:privileged});
    if (!eventResponse.ok) return json(res,502,{error:'Could not load the queued status email.'});
    const events = await eventResponse.json();
    let sent = 0;
    for (const event of events) {
      const claim = await fetch(`${base}/rest/v1/application_email_events?id=eq.${encodeURIComponent(event.id)}&email_status=in.(pending,failed)`,{
        method:'PATCH',headers:{...privileged,'Content-Type':'application/json',Prefer:'return=representation'},
        body:JSON.stringify({email_status:'sending',attempt_count:(event.attempt_count || 0)+1,last_error:null})
      });
      if (!claim.ok || !(await claim.json()).length) continue;
      try {
        // Staff access was verified above using this signed-in session. Use the
        // same authorized session for applicant PII; this also avoids service
        // key/API-key configuration differences breaking immediate delivery.
        const applicationQuery = new URLSearchParams({select:'id,first_name,last_name,email',id:`eq.${applicationId}`,limit:'1'});
        const applicationResponse = await fetch(`${base}/rest/v1/loan_applications?${applicationQuery}`,{headers:authHeaders});
        if (!applicationResponse.ok) {
          const details = await applicationResponse.json().catch(()=>({}));
          throw new Error(details.message || `Could not load applicant email details (Supabase ${applicationResponse.status}).`);
        }
        const [application] = await applicationResponse.json();
        if (!application) throw new Error('Application not found.');
        const providerId = await sendApplicantEmail(application,event);
        const sentUpdate = await fetch(`${base}/rest/v1/application_email_events?id=eq.${encodeURIComponent(event.id)}&email_status=eq.sending`,{
          method:'PATCH',headers:{...privileged,'Content-Type':'application/json',Prefer:'return=representation'},
          body:JSON.stringify({email_status:'sent',provider_message_id:providerId,sent_at:new Date().toISOString(),last_error:null})
        });
        if (!sentUpdate.ok || !(await sentUpdate.json().catch(()=>[])).length) throw new Error(`Email was sent but its queue status could not be saved (Supabase ${sentUpdate.status}).`);
        sent++;
      } catch (error) {
        await fetch(`${base}/rest/v1/application_email_events?id=eq.${encodeURIComponent(event.id)}&email_status=eq.sending`,{
          method:'PATCH',headers:{...privileged,'Content-Type':'application/json'},
          body:JSON.stringify({email_status:'failed',last_error:String(error.message || 'Email delivery failed').slice(0,500)})
        });
        return json(res,502,{error:`Status was saved, but the applicant email failed: ${error.message}`});
      }
    }
    return json(res,200,{ok:true,sent});
  } catch (error) {
    console.error('Applicant status email dispatch failed:',String(error?.message || error).slice(0,500));
    return json(res,502,{error:'Could not dispatch the application status email.'});
  }
}
