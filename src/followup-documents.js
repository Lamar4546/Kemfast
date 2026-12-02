const API_KEY = import.meta.env?.VITE_SUPABASE_ANON_KEY;
const token = new URLSearchParams(window.location.hash.slice(1)).get('token') || '';
const intro = document.querySelector('#followup-intro');
const errorBox = document.querySelector('#followup-error');
const successBox = document.querySelector('#followup-success');
const form = document.querySelector('#followup-form');
const typeInput = document.querySelector('#document-type');
const fileInput = document.querySelector('#document-file');
const submitButton = document.querySelector('#upload-document-button');
const expiryNote = document.querySelector('#expiry-note');
const uploadedSection = document.querySelector('#uploaded-list-section');
const uploadedList = document.querySelector('#uploaded-list');

async function postJson(url, body) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Something went wrong. Please try again.');
  return result;
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function fileTypeError(file, documentType) {
  if (!file) return 'Choose a document to upload.';
  const extension = file.name.split('.').pop().toLowerCase();
  const isPdf = extension === 'pdf' && file.type === 'application/pdf';
  const isJpg = ['jpg', 'jpeg'].includes(extension) && file.type === 'image/jpeg';
  if (documentType === '2 months bank statements' ? !isPdf : !(isPdf || isJpg)) {
    return documentType === '2 months bank statements' ? 'Bank statements must be PDF files.' : 'Choose a PDF or JPG file.';
  }
  if (file.size < 1 || file.size > 8 * 1024 * 1024) return 'Each document must be 8 MB or smaller.';
  return '';
}

function displayExpiry(value) {
  return new Intl.DateTimeFormat('en-JM', { dateStyle: 'long', timeStyle: 'short' }).format(new Date(value));
}

async function loadUploadLink() {
  if (!token) throw new Error('This upload link is incomplete. Ask Kemlan Financing to send you a new one.');
  const info = await postJson('/api/document-upload-info', { token });
  intro.textContent = `Hi ${info.firstName || 'there'}, you can send the documents requested by our team here. You can upload files one at a time; you do not need to upload every document at once.`;
  expiryNote.textContent = `This secure link expires ${displayExpiry(info.expiresAt)}.`;
  expiryNote.hidden = false;
  form.hidden = false;
}

typeInput.addEventListener('change', () => {
  fileInput.value = '';
  fileInput.accept = typeInput.value === '2 months bank statements' ? 'application/pdf,.pdf' : 'application/pdf,image/jpeg,.pdf,.jpg,.jpeg';
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  const file = fileInput.files[0];
  const documentType = typeInput.value;
  const validationError = fileTypeError(file, documentType);
  if (!documentType || validationError) {
    showError(validationError || 'Choose a document type.');
    return;
  }
  if (!API_KEY) {
    showError('The upload service is unavailable. Please call (876) 790-7674 for assistance.');
    return;
  }

  errorBox.hidden = true;
  successBox.hidden = true;
  submitButton.disabled = true;
  submitButton.textContent = 'Preparing secure upload…';
  try {
    const signed = await postJson('/api/followup-document-upload-url', {
      token, fileName: file.name, contentType: file.type, size: file.size, documentType
    });
    submitButton.textContent = 'Uploading document…';
    const uploaded = await fetch(signed.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': file.type, apikey: API_KEY, Authorization: `Bearer ${API_KEY}` },
      body: file
    });
    if (!uploaded.ok) throw new Error('The file could not be uploaded. Check your connection and try again.');

    submitButton.textContent = 'Attaching to your application…';
    await postJson('/api/record-followup-document', {
      token,
      document: {
        path: signed.path,
        name: signed.name,
        content_type: signed.contentType,
        size: signed.size,
        document_type: signed.documentType
      }
    });

    const item = document.createElement('li');
    item.textContent = `${documentType} · ${file.name}`;
    uploadedList.prepend(item);
    uploadedSection.hidden = false;
    successBox.textContent = 'Document received and added to your application. You can send another file whenever you are ready.';
    successBox.hidden = false;
    form.reset();
    fileInput.accept = 'application/pdf,image/jpeg,.pdf,.jpg,.jpeg';
  } catch (error) {
    showError(error.message || 'The document could not be added. Please try again.');
  } finally {
    submitButton.disabled = false;
    submitButton.innerHTML = 'Upload document <span aria-hidden="true">→</span>';
  }
});

loadUploadLink().catch(error => {
  intro.textContent = 'We could not open this document upload link.';
  showError(error.message);
});
