const STEPS = [...document.querySelectorAll('.form-step')];
const FORM = document.querySelector('#application-form');
const NEXT = document.querySelector('#next-button');
const BACK = document.querySelector('#back-button');
const SEND = document.querySelector('#submit-button');
const ERROR = document.querySelector('#form-error');
const SUPABASE_URL = import.meta.env?.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env?.VITE_SUPABASE_ANON_KEY || import.meta.env?.VITE_SUPABASE_PUBLISHABLE_KEY;
const UPLOAD_INPUTS = [...document.querySelectorAll('.document-upload input[type="file"]')];
const UPLOAD_LIST = document.querySelector('#upload-list');
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_COUNT = 8;
const STEP_LABELS = ['Personal & address', 'Employment & income', 'Loan request', 'References & documents'];
const SOURCE_PARAMS = new URLSearchParams(window.location.search);
const APPLICATION_SOURCE = [SOURCE_PARAMS.get('source'), SOURCE_PARAMS.get('utm_source')]
  .some(value => value?.toLowerCase() === 'qr') ? 'qr' : 'website';
let currentStep = 0;
const PUBLIC_DRAFT_KEY = 'kemlan_public_application_draft_v1';
const draftStatus = document.querySelector('#application-draft-status');
let publicDraftTimer = null;

const policyDialog = document.querySelector('#policy-document-dialog');
const policyFrame = document.querySelector('#policy-document-frame');
const policyTitle = document.querySelector('#policy-document-title');
const policyNewTab = document.querySelector('#policy-document-new-tab');
if (policyDialog && policyFrame && policyTitle && policyNewTab) {
  document.querySelectorAll('.policy-document-link').forEach(link => {
    link.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      policyTitle.textContent = link.dataset.policyTitle || 'Policy document';
      policyFrame.title = policyTitle.textContent;
      policyFrame.src = link.href;
      policyNewTab.href = link.href;
      policyDialog.showModal();
    });
  });
  document.querySelector('#close-policy-document')?.addEventListener('click', () => policyDialog.close());
  policyDialog.addEventListener('click', event => {
    if (event.target === policyDialog) policyDialog.close();
  });
  policyDialog.addEventListener('close', () => { policyFrame.src = 'about:blank'; });
}

function savePublicDraft() {
  window.clearTimeout(publicDraftTimer);
  publicDraftTimer = window.setTimeout(() => {
    try {
      const values = {};
      for (const input of FORM.elements) {
        if (!input.name || input.type === 'file' || ['submit','button'].includes(input.type)) continue;
        if (input.type === 'checkbox' || input.type === 'radio') {
          if (!values[input.name]) values[input.name] = [];
          if (input.checked) values[input.name].push(input.value);
        } else values[input.name] = input.value;
      }
      sessionStorage.setItem(PUBLIC_DRAFT_KEY, JSON.stringify({ values, currentStep, savedAt:Date.now() }));
      if (draftStatus) draftStatus.textContent = 'Draft saved in this browser tab. Selected files need to be chosen again if you return later.';
    } catch {
      if (draftStatus) draftStatus.textContent = 'Autosave is unavailable in this browser. Keep this page open until you submit.';
    }
  }, 350);
}

function restorePublicDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(PUBLIC_DRAFT_KEY) || 'null');
    if (!draft?.values || Date.now() - Number(draft.savedAt || 0) > 7 * 24 * 60 * 60 * 1000) {
      sessionStorage.removeItem(PUBLIC_DRAFT_KEY);
      return;
    }
    currentStep = Math.max(0,Math.min(STEPS.length - 1,Number(draft.currentStep) || 0));
    for (const input of FORM.elements) {
      if (!input.name || input.type === 'file' || !(input.name in draft.values)) continue;
      if (input.type === 'checkbox' || input.type === 'radio') input.checked = (draft.values[input.name] || []).includes(input.value);
      else input.value = draft.values[input.name];
    }
    if (draftStatus) draftStatus.textContent = 'Your saved draft has been restored in this browser tab. Selected files need to be chosen again.';
  } catch {
    sessionStorage.removeItem(PUBLIC_DRAFT_KEY);
  }
}

FORM.addEventListener('input', savePublicDraft);
FORM.addEventListener('change', savePublicDraft);

function sanitizePublicNumberInput(input) {
  if (input.name === 'net_pay' || input.name === 'loan_amount') {
    let value = input.value.replace(/[^0-9.]/g, '');
    if (value.startsWith('.')) value = `0${value}`;
    const decimalAt = value.indexOf('.');
    if (decimalAt >= 0) value = `${value.slice(0, decimalAt)}.${value.slice(decimalAt + 1).replace(/\./g, '').slice(0, 2)}`;
    input.value = value;
    input.setCustomValidity('');
    return;
  }
  if (['phone','other_phone','company_phone','supervisor_phone','family_ref_phone','other_ref_phone'].includes(input.name)) {
    input.value = input.value.replace(/[^0-9+() -]/g, '').replace(/(?!^)[+]/g, '').slice(0, 24);
    const digits = input.value.replace(/\D/g, '').length;
    input.setCustomValidity(input.value.trim() && (digits < 7 || digits > 15) ? 'Enter a phone number with 7 to 15 digits.' : '');
    return;
  }
  if (input.name === 'trn') {
    const digits = input.value.replace(/\D/g, '').slice(0, 9);
    input.value = digits.replace(/(\d{3})(?=\d)/g, '$1-');
    input.setCustomValidity('');
  }
}

FORM.addEventListener('input', event => {
  if (!(event.target instanceof HTMLInputElement)) return;
  sanitizePublicNumberInput(event.target);
});

function updateStep() {
  STEPS.forEach((step, i) => step.classList.toggle('active', i === currentStep));
  const count = String(currentStep + 1).padStart(2, '0');
  document.querySelector('#progress-fill').style.width = `${((currentStep + 1) / STEPS.length) * 100}%`;
  document.querySelector('#progress-label').textContent = `Step ${currentStep + 1} of ${STEPS.length}`;
  document.querySelector('#section-label').textContent = STEP_LABELS[currentStep];
  document.querySelector('#step-count').innerHTML = `${count} <i>/</i> ${String(STEPS.length).padStart(2, '0')}`;
  document.querySelector('#side-number').textContent = count;
  document.querySelector('#side-title').textContent = ['A little about you.', 'Tell us about your work.', 'What do you need?', 'Almost there.'][currentStep];
  document.querySelector('#side-copy').textContent = ['Let’s start with your contact details and where you live.', 'Share your work and take-home pay details.', 'Tell us how much you need and what it is for.', 'Add your references and tick the documents you have ready.'][currentStep];
  BACK.hidden = currentStep === 0;
  NEXT.hidden = currentStep === STEPS.length - 1;
  SEND.hidden = currentStep !== STEPS.length - 1;
  ERROR.hidden = true;
}

function validateStep() {
  for (const input of STEPS[currentStep].querySelectorAll('input, select, textarea')) {
    if (!input.checkValidity()) {
      const label = input.closest('label')?.querySelector('span')?.textContent?.replace('*', '').trim()
        || input.name.replaceAll('_', ' ')
        || 'this field';
      input.setAttribute('aria-invalid', 'true');
      ERROR.textContent = `Please complete or check “${label}” before continuing.`;
      ERROR.hidden = false;
      input.scrollIntoView({ behavior: 'smooth', block: 'center' });
      window.setTimeout(() => {
        input.focus({ preventScroll: true });
        input.reportValidity();
      }, 250);
      return false;
    }
    if (['net_pay','loan_amount'].includes(input.name)) {
      const amount = Number(input.value);
      const minimum = input.name === 'loan_amount' ? 1 : 0;
      if (!Number.isFinite(amount) || amount < minimum || amount > 9999999999.99) {
        input.setCustomValidity(input.name === 'loan_amount' ? 'Enter an amount greater than zero.' : 'Enter a valid pay amount.');
        input.setAttribute('aria-invalid', 'true');
        ERROR.textContent = input.validationMessage;
        ERROR.hidden = false;
        input.scrollIntoView({ behavior: 'smooth', block: 'center' });
        input.focus({ preventScroll: true });
        return false;
      }
    }
  }
  return true;
}

FORM.addEventListener('input', event => {
  const input = event.target;
  if (input instanceof HTMLElement && input.matches('input, select, textarea') && input.checkValidity()) {
    input.removeAttribute('aria-invalid');
    ERROR.hidden = true;
  }
});
FORM.addEventListener('change', event => {
  const input = event.target;
  if (input instanceof HTMLElement && input.matches('input, select, textarea') && input.checkValidity()) {
    input.removeAttribute('aria-invalid');
    ERROR.hidden = true;
  }
});

NEXT.addEventListener('click', () => {
  if (!validateStep()) return;
  currentStep = Math.min(currentStep + 1, STEPS.length - 1);
  updateStep();
  savePublicDraft();
  document.querySelector('#application').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
BACK.addEventListener('click', () => { currentStep = Math.max(currentStep - 1, 0); updateStep(); savePublicDraft(); });

function selectedFiles() {
  const files = UPLOAD_INPUTS.flatMap(input => [...input.files].map(file => ({ file, documentType: input.closest('.document-upload').dataset.documentType })));
  if (files.length > MAX_FILE_COUNT) throw new Error(`Choose no more than ${MAX_FILE_COUNT} documents.`);
  for (const { file, documentType } of files) {
    const extension = file.name.split('.').pop().toLowerCase();
    const isPdf = extension === 'pdf' && file.type === 'application/pdf';
    const isJpg = ['jpg', 'jpeg'].includes(extension) && file.type === 'image/jpeg';
    if (documentType === '2 months bank statements' ? !isPdf : !(isPdf || isJpg)) {
      throw new Error(documentType === '2 months bank statements' ? 'Bank statements must be uploaded as PDF files.' : 'Use PDF or JPG files only.');
    }
    if (file.size > MAX_FILE_BYTES) throw new Error('Each document must be 8 MB or smaller.');
  }
  return files;
}

UPLOAD_INPUTS.forEach(input => input.addEventListener('change', () => {
  try {
    const files = selectedFiles();
    UPLOAD_LIST.classList.remove('upload-error');
    UPLOAD_LIST.textContent = files.length ? `${files.length} optional ${files.length === 1 ? 'file' : 'files'} selected: ${files.map(({ file, documentType }) => `${documentType} — ${file.name}`).join('; ')}` : '';
  } catch (error) {
    input.value = '';
    UPLOAD_LIST.textContent = error.message;
    UPLOAD_LIST.classList.add('upload-error');
  }
}));

async function uploadDocuments(files, applicationId) {
  const uploads = [];
  const failed = [];
  for (const { file, documentType } of files) {
    try {
      if (!SUPABASE_ANON_KEY) throw new Error('Document storage is not configured.');
      const signResponse = await fetch('/api/document-upload-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ applicationId, fileName: file.name, contentType: file.type, size: file.size, documentType })
      });
      const signed = await signResponse.json().catch(() => ({}));
      if (!signResponse.ok) throw new Error(signed.error || 'Could not prepare a secure document upload.');
      const uploadHeaders = { 'Content-Type': file.type, apikey: SUPABASE_ANON_KEY };
      if (!SUPABASE_ANON_KEY.startsWith('sb_publishable_')) uploadHeaders.Authorization = `Bearer ${SUPABASE_ANON_KEY}`;
      const uploadResponse = await fetch(signed.uploadUrl, {
        method: 'PUT',
        headers: uploadHeaders,
        body: file
      });
      if (!uploadResponse.ok) throw new Error('Secure storage did not accept this file.');
      uploads.push({ path: signed.path, name: signed.name, document_type: signed.documentType, content_type: signed.contentType, size: signed.size });
    } catch {
      failed.push(file.name);
    }
  }
  return { uploads, failed };
}

FORM.addEventListener('submit', async event => {
  event.preventDefault();
  if (!validateStep()) return;
  let files;
  try { files = selectedFiles(); }
  catch (error) { ERROR.textContent = error.message; ERROR.hidden = false; return; }
  SEND.disabled = true;
  SEND.textContent = files.length ? 'Uploading & sending…' : 'Sending…';
  ERROR.hidden = true;
  const data = new FormData(FORM);
  const values = Object.fromEntries(data.entries());
  values.documents = data.getAll('documents');
  delete values.document_uploads;
  values.terms_accepted = true;
  values.application_source = APPLICATION_SOURCE;
  delete values.consent;
  values.marketing_consent = data.has('marketing_consent');
  values.whatsapp_document_updates_consent = data.has('whatsapp_document_updates_consent');
  // The required Terms and Privacy Policy agreement includes the AI review
  // disclosure displayed next to it on the final form step.
  values.ai_processing_consent = data.has('consent');
  values.net_pay = Number(values.net_pay);
  values.loan_amount = Number(values.loan_amount);
  try {
    values.id = crypto.randomUUID();
    const uploadResult = await uploadDocuments(files, values.id);
    values.uploaded_documents = uploadResult.uploads;
    const response = await fetch('/api/submit-application', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values)
    });
    const submission = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(submission.error || 'We could not connect to the application service. Check your internet connection and try again.');
    const requiredDocumentTypes = ['Government ID', 'TRN', 'Recent photograph', 'Proof of address / JP letter', '3 months payslips', '2 months bank statements'];
    const uploadedTypes = new Set(files.map(({ documentType }) => documentType));
    const missingTypes = requiredDocumentTypes.filter(type => !uploadedTypes.has(type));
    const documentMessage = document.querySelector('#success-document-message');
    documentMessage.hidden = missingTypes.length === 0;
    if (missingTypes.length) {
      let followupSent = false;
      if (values.whatsapp_document_updates_consent && submission.whatsappConsentStored !== false) {
        try {
          const followupResponse = await fetch('/api/incomplete-application-whatsapp', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ applicationId: values.id })
          });
          const followup = await followupResponse.json().catch(() => ({}));
          followupSent = followupResponse.ok && followup.sent === true;
        } catch { /* Submission is complete; Desk 1 can follow up manually if messaging is unavailable. */ }
      }
      const followupText = followupSent
        ? 'A WhatsApp message with a secure upload link has been sent.'
        : values.whatsapp_document_updates_consent
          ? 'Our team will follow up with a secure upload link.'
          : 'Please contact Kemlan Financing to arrange a secure upload link.';
      const uploadNote = uploadResult.failed.length ? ` Some selected files could not be uploaded (${uploadResult.failed.join(', ')}); you can send them later using a secure link.` : '';
      documentMessage.textContent = `Your application is submitted and marked incomplete until these required files are received: ${missingTypes.join(', ')}. ${followupText}${uploadNote}`;
    }
    FORM.hidden = true;
    sessionStorage.removeItem(PUBLIC_DRAFT_KEY);
    document.querySelector('#success-panel').hidden = false;
  } catch (error) {
    ERROR.textContent = error instanceof TypeError
      ? 'We could not reach the application service. Your application has not been confirmed as submitted. Check your internet connection and try again, or call (876) 790-7674.'
      : error.message || 'Something went wrong. Please try again or call (876) 790-7674.';
    ERROR.hidden = false;
    SEND.disabled = false;
    SEND.innerHTML = 'Submit application <span>→</span>';
  }
});

document.querySelector('#new-application').addEventListener('click', () => {
  sessionStorage.removeItem(PUBLIC_DRAFT_KEY);
  FORM.reset(); FORM.hidden = false; document.querySelector('#success-panel').hidden = true; document.querySelector('#success-document-message').hidden = true;
  UPLOAD_LIST.textContent = '';
  currentStep = 0; SEND.disabled = false; SEND.innerHTML = 'Submit application <span>→</span>'; updateStep();
});

const trn = FORM.elements.trn;
trn.addEventListener('input', () => sanitizePublicNumberInput(trn));
const dob = FORM.elements.date_of_birth;
const adultCutoff = new Date(); adultCutoff.setFullYear(adultCutoff.getFullYear() - 18);
dob.max = adultCutoff.toISOString().slice(0, 10);
restorePublicDraft();
FORM.querySelectorAll('input').forEach(sanitizePublicNumberInput);
updateStep();

const offer = document.querySelector('#qr-offer');
function celebrateOffer() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const confetti = offer.querySelector('.offer-confetti');
  const colors = ['#075b7e', '#11a89d', '#f4b942', '#f17b63', '#75c8dc'];
  confetti.replaceChildren(...Array.from({ length: 44 }, () => {
    const piece = document.createElement('i');
    piece.style.setProperty('--x', `${Math.random() * 100}%`);
    piece.style.setProperty('--delay', `${Math.random() * 0.65}s`);
    piece.style.setProperty('--duration', `${1.7 + Math.random() * 0.9}s`);
    piece.style.setProperty('--turn', `${Math.random() * 600 - 300}deg`);
    piece.style.setProperty('--piece-color', colors[Math.floor(Math.random() * colors.length)]);
    piece.className = Math.random() > 0.5 ? 'confetti-ribbon' : 'confetti-dot';
    return piece;
  }));
  window.setTimeout(() => confetti.replaceChildren(), 2900);
}
if (APPLICATION_SOURCE === 'qr') {
  window.setTimeout(() => { offer.showModal(); celebrateOffer(); }, 350);
}
document.querySelector('#close-offer').addEventListener('click', () => offer.close());
document.querySelector('#offer-apply').addEventListener('click', () => offer.close());
offer.addEventListener('click', event => { if (event.target === offer) offer.close(); });
