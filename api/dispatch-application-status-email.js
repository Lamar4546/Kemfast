import { sendApplicantEmail } from '../lib/applicant-email.js';

const json = (res,status,body) => res.status(status).setHeader('Content-Type','application/json; charset=utf-8').send(JSON.stringify(body));
const serviceHeaders = key => key.startsWith('sb_secret_') ? { apikey:key } : { apikey:key,Authorization:`Bearer ${key}` };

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
    const accessQuery = new URLSearchParams({select:'id',id:`eq.${applicationId}`,limit:'1'});
    const accessResponse = await fetch(`${base}/rest/v1/loan_applications?${accessQuery}`,{headers:authHeaders});
    if (!accessResponse.ok) return json(res,502,{error:'Could not verify access to the application.'});
    if (!(await accessResponse.json()).length) return json(res,404,{error:'Application not found in your staff workspace.'});
    if (requestedEventType === 'applicant_cancelled') {
      const applicationQuery = new URLSearchParams({select:'id,status',id:`eq.${applicationId}`,limit:'1'});
      const cancellationCheck = await fetch(`${base}/rest/v1/loan_applications?${applicationQuery}`,{headers:authHeaders});
      if (!cancellationCheck.ok) return json(res,502,{error:'Could not verify the cancelled application.'});
      const [cancelledApplication] = await cancellationCheck.json();
      if (cancelledApplication?.status !== 'cancelled') return json(res,409,{error:'The application must be cancelled before its email is sent.'});
      const existingQuery = new URLSearchParams({select:'id',application_id:`eq.${applicationId}`,event_type:'eq.applicant_cancelled',limit:'1'});
      const existingResponse = await fetch(`${base}/rest/v1/application_email_events?${existingQuery}`,{headers:privileged});
      if (!existingResponse.ok) return json(res,502,{error:'Could not check the cancellation email queue.'});
      if (!(await existingResponse.json()).length) {
        const queueResponse = await fetch(`${base}/rest/v1/application_email_events`,{
          method:'POST',headers:{...privileged,'Content-Type':'application/json',Prefer:'return=minimal'},
          body:JSON.stringify({application_id:applicationId,event_type:'applicant_cancelled'})
        });
        if (!queueResponse.ok) {
          const queueError = await queueResponse.json().catch(()=>({}));
          // Two quick clicks can race between the existence check and insert.
          // The unique index means one insert wins; let the other continue with it.
          if (queueResponse.status !== 409) {
            console.error('Could not queue applicant cancellation email:',queueResponse.status,queueError.message || queueError.details || queueError.code || '');
            const hint = queueResponse.status === 400 || queueResponse.status === 404
              ? ' Apply the applicant cancellation email migration in Supabase.'
              : '';
            return json(res,502,{error:`Could not queue the applicant cancellation email (Supabase ${queueResponse.status}).${hint}`});
          }
          const racedEvent = await fetch(`${base}/rest/v1/application_email_events?${existingQuery}`,{headers:privileged});
          if (!racedEvent.ok || !(await racedEvent.json()).length) return json(res,502,{error:'Could not confirm the applicant cancellation email in the queue.'});
        }
      }
    }
    const query = new URLSearchParams({select:'id,application_id,event_type,email_status,attempt_count',application_id:`eq.${applicationId}`,event_type:requestedEventType ? 'eq.applicant_cancelled' : 'in.(processing_started,fraud_cancelled)',email_status:'in.(pending,failed)',order:'created_at.asc',limit:'5'});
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
        await fetch(`${base}/rest/v1/application_email_events?id=eq.${encodeURIComponent(event.id)}`,{
          method:'PATCH',headers:{...privileged,'Content-Type':'application/json'},
          body:JSON.stringify({email_status:'sent',provider_message_id:providerId,sent_at:new Date().toISOString(),last_error:null})
        });
        sent++;
      } catch (error) {
        await fetch(`${base}/rest/v1/application_email_events?id=eq.${encodeURIComponent(event.id)}`,{
          method:'PATCH',headers:{...privileged,'Content-Type':'application/json'},
          body:JSON.stringify({email_status:'failed',last_error:String(error.message || 'Email delivery failed').slice(0,500)})
        });
        return json(res,502,{error:`Status was saved, but the applicant email failed: ${error.message}`});
      }
    }
    return json(res,200,{ok:true,sent});
  } catch {
    return json(res,502,{error:'Could not dispatch the application status email.'});
  }
}
