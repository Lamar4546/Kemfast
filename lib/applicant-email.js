const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' })[char]);
const applicantName = application => [application.first_name,application.last_name].filter(Boolean).join(' ').trim() || 'Applicant';
const dateLabel = value => new Intl.DateTimeFormat('en-JM',{dateStyle:'long',timeZone:'America/Jamaica'}).format(new Date(value));
const signatureText = 'Client Relations Team\nSuite 5, 9A Garelli Avenue, New Kingston, Kingston 10, Jamaica, W.I.\nTelephone: +1 (876) 618-1704\nMobile: +1 (876) 790-7674\nEmail: accounts@kemlanfinancing.com\nWebsite: www.kemlanfinancing.com';
const signatureHtml = `<table role="presentation" style="margin-top:24px;border-collapse:collapse;font-family:Arial,sans-serif;color:#173747"><tr><td style="padding:0 12px 10px 0;vertical-align:top"><img src="https://form.kemlanfinancing.com/favicon.png" width="46" height="46" alt="KemLan Financing" style="display:block;width:46px;height:46px"></td><td style="vertical-align:top"><strong style="color:#075b7e">KEMLAN FINANCING</strong><br><em>Client Relations Team</em><br>Suite 5, 9A Garelli Avenue, New Kingston, Kingston 10, Jamaica, W.I.<br>Telephone: <a href="tel:+18766181704" style="color:#075b7e">+1 (876) 618-1704</a><br>Mobile: <a href="tel:+18767907674" style="color:#075b7e">+1 (876) 790-7674</a><br>Email: <a href="mailto:accounts@kemlanfinancing.com" style="color:#075b7e">accounts@kemlanfinancing.com</a><br>Website: <a href="https://www.kemlanfinancing.com" style="color:#075b7e">www.kemlanfinancing.com</a></td></tr></table>`;

export function buildApplicantEmail(eventType, application, { missing = [], uploadUrl = '', deadline = null } = {}) {
  const name = applicantName(application);
  const reference = String(application.id || '').slice(0,8).toUpperCase();
  let subject;
  let paragraphs;
  if (eventType === 'processing_started') {
    subject = 'Your KemLan Financing application is being processed';
    paragraphs = [
      'Your application has entered processing and our team has started reviewing the information and documents submitted.',
      'This update confirms that review has begun; it does not mean the application has been approved. We will contact you if we need anything further.'
    ];
  } else if (eventType === 'fraud_cancelled') {
    subject = 'An update about your KemLan Financing application';
    paragraphs = [
      'Following our review, your application has been flagged for suspected fraud and has been cancelled. It will not proceed further.',
      'This decision applies to this application.'
    ];
  } else if (eventType === 'applicant_cancelled') {
    subject = 'Your KemLan Financing application has been cancelled';
    paragraphs = [
      'As requested, your KemLan Financing application has been cancelled and will not proceed further.',
      'This cancellation applies to this application.'
    ];
  } else if (eventType.startsWith('incomplete_reminder_')) {
    subject = 'Documents needed to complete your KemLan Financing application';
    paragraphs = [
      'Your application is still incomplete. Please upload the following outstanding documents using your secure link:',
      `Please submit these documents by ${dateLabel(deadline)}. If we do not receive them by then, the application will be cancelled.`
    ];
  } else if (eventType === 'incomplete_cancelled') {
    subject = 'Your KemLan Financing application has been cancelled';
    paragraphs = [
      'Your application has been cancelled because the required documents were not received by the stated deadline.',
      'This cancellation applies to this application.'
    ];
  } else {
    throw new Error('Unsupported applicant email type.');
  }
  const listText = missing.length ? `\n${missing.map(item => `• ${item}`).join('\n')}\n` : '';
  const linkText = uploadUrl ? `\nSecure upload link: ${uploadUrl}\n` : '';
  const text = `Dear ${name},\n\n${paragraphs.join('\n\n')}${listText}${linkText}\nApplication reference: ${reference}\n\nKind regards,\n${signatureText}`;
  const listHtml = missing.length ? `<ul>${missing.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '';
  const linkHtml = uploadUrl ? `<p><a href="${escapeHtml(uploadUrl)}" style="display:inline-block;padding:12px 18px;border-radius:8px;background:#075b7e;color:#fff;text-decoration:none;font-weight:bold">Upload missing documents</a></p><p style="font-size:12px;color:#647985">This secure link expires in 7 days. You may upload documents one at a time.</p>` : '';
  const deadlineHtml = deadline ? `<strong>${escapeHtml(dateLabel(deadline))}</strong>` : '';
  const htmlParagraphs = paragraphs.map((paragraph,index) => eventType.startsWith('incomplete_reminder_') && index === 1
    ? `<p>Please submit these documents by ${deadlineHtml}. If we do not receive them by then, the application will be cancelled.</p>`
    : `<p>${escapeHtml(paragraph)}</p>`).join('');
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.65;color:#173747"><p>Dear ${escapeHtml(name)},</p>${htmlParagraphs}${listHtml}${linkHtml}<p>Application reference: <strong>${escapeHtml(reference)}</strong></p><p>Kind regards,</p>${signatureHtml}</div>`;
  return { subject, text, html, applicantName:name };
}

export async function sendApplicantEmail(application, event, options = {}) {
  const resendKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!resendKey || !from) throw new Error('Email is not configured. Add RESEND_API_KEY and EMAIL_FROM in Vercel.');
  if (!application.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(application.email)) throw new Error('Applicant does not have a valid email address.');
  const message = buildApplicantEmail(event.event_type,application,options);
  const response = await fetch('https://api.resend.com/emails',{
    method:'POST',
    headers:{ Authorization:`Bearer ${resendKey}`,'Content-Type':'application/json','Idempotency-Key':`kemlan-applicant/${event.id}` },
    body:JSON.stringify({from,to:[application.email],subject:message.subject,text:message.text,html:message.html})
  });
  const result = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(String(result.message || 'Email provider could not send the message.').slice(0,500));
  return result.id || null;
}

export const REQUIRED_DOCUMENTS = ['Government ID','TRN','Recent photograph','Proof of address / JP letter','3 months payslips','2 months bank statements'];
export function missingRequiredDocuments(application) {
  const uploaded = new Set((Array.isArray(application.uploaded_documents) ? application.uploaded_documents : []).map(file => file?.document_type));
  return REQUIRED_DOCUMENTS.filter(type => !uploaded.has(type));
}
