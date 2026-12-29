import { applicationStatus, applicationWorkflowStage, CLOSED_APPLICATION_STATUSES, shouldShowOnMainDashboard, summarizeApplications, validateStatusTransition } from './application-status.js';

const URL = import.meta.env?.VITE_SUPABASE_URL;
const KEY = import.meta.env?.VITE_SUPABASE_ANON_KEY || import.meta.env?.VITE_SUPABASE_PUBLISHABLE_KEY;
const workspace = document.body.dataset.workspace || 'admin';
const isAdminWorkspace = workspace === 'admin';
// If a password was ever submitted through a stale GET form or copied into a
// URL, remove it immediately from the address bar and browser history.
if (location.search) {
  const unsafeParams = new URLSearchParams(location.search);
  if ([...unsafeParams.keys()].some(key => ['email','password','access_token','refresh_token'].includes(key.toLowerCase()))) {
    history.replaceState(null, '', `${location.pathname}${location.hash}`);
  }
}
const loginPanel = document.querySelector('#login-panel');
const dashboard = document.querySelector('#dashboard');
const loginForm = document.querySelector('#login-form');
const errorBox = document.querySelector('#admin-error');
const signout = document.querySelector('#signout');
const detailsModal = document.querySelector('#details-modal');
const documentPreviewModal = document.querySelector('#document-preview-modal');
const documentRequestButton = document.querySelector('#create-document-request');
const inviteCard = document.querySelector('#invite-card');
const inviteForm = document.querySelector('#invite-form');
const inviteStatus = document.querySelector('#invite-status');
const inviteToggle = document.querySelector('#toggle-invite');
const sidebarCollapseToggle = document.querySelector('.sidebar-collapse-toggle');
let accessToken = null;
let refreshToken = null;
let accessTokenExpiresAt = 0;
let tokenRefreshInFlight = null;
let selectedApplication = null;
let staffRole = null;
let staffLane = null;
let currentUserId = null;
let staffDirectory = [];
let currentPage = 1;
let activePage = 'dashboard';
let activeDesk = null;
let activeStage = null;
let notificationTimer = null;
let transferNotifications = [];
let transferUnreadCount = 0;
let claimedApplicationsLoadError = '';
let notificationSnapshotReady = false;
const seenTransferNotificationIds = new Set();
let dashboardRefreshInProgress = false;
let desk1SlaTimer = null;
let feedbackTimer = null;
let idleWarningTimer = null;
let idleLogoutTimer = null;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const IDLE_WARNING_MS = 2 * 60 * 1000;
let applicationRows = [];
let closedApplicationDeskOwners = new Map();
let activityRows = [];
const PAGE_SIZE = 20;
const REQUIRED_DOCUMENT_TYPES = ['Government ID', 'TRN', 'Recent photograph', 'Proof of address / JP letter', '3 months payslips', '2 months bank statements'];
const disbursedFilterOption = document.createElement('option');
disbursedFilterOption.value = 'disbursed'; disbursedFilterOption.textContent = 'Disbursed';
document.querySelector('#status-filter').append(disbursedFilterOption);
const deletedFilterOption = document.createElement('option');
deletedFilterOption.value = 'deleted'; deletedFilterOption.textContent = 'Deleted';
document.querySelector('#status-filter').append(deletedFilterOption);
const defaultStatusFilterOptions = [...document.querySelector('#status-filter').options];
const originalSidebarChildren = [...document.querySelector('#sidebar-nav').children];
const deletedDetailOption = document.createElement('option');
deletedDetailOption.value = 'deleted'; deletedDetailOption.textContent = 'Deleted · archived'; deletedDetailOption.disabled = true;
document.querySelector('#detail-status').append(deletedDetailOption);
const DECISION_REASON_OPTIONS = {
  rejected: ['Affordability criteria not met','Eligibility criteria not met','Required verification unsuccessful','Security requirements not met','Other'],
  fraud: ['Suspected altered document','Identity mismatch','Suspected false employment or income information','Inconsistent financial records','Suspected impersonation','Other'],
  cancelled_applicant: ['No longer requires loan','Withdrew application','Unwilling to proceed','Obtained alternative financing','Other'],
  cancelled_kemlan: ['Duplicate application','Applicant unresponsive','Requested documents not received','Administrative cancellation','Other']
};

function chooseDecisionReason(status, fixedCancelKind = null) {
  return new Promise(resolve => {
    let dialog = document.querySelector('#decision-reason-dialog');
    if (!dialog) {
      dialog = document.createElement('dialog'); dialog.id = 'decision-reason-dialog'; dialog.className = 'decision-reason-dialog';
      dialog.innerHTML = '<form method="dialog"><h2 class="decision-reason-title"></h2><p class="decision-reason-help">Choose a reason to record with this decision.</p><div class="decision-cancellation-options" hidden><button type="button" class="button button-outline" data-cancel-kind="kemlan">Cancelled by Kemlan</button><button type="button" class="button button-outline" data-cancel-kind="applicant">Cancelled by applicant</button></div><label class="decision-reason-label">Reason<select class="decision-reason-select" required><option value="">Choose a reason</option></select></label><div class="decision-other-reason" hidden><label for="decision-other-reason-text">Explain the reason</label><textarea id="decision-other-reason-text" class="decision-other-reason-text" rows="4" maxlength="1000" placeholder="Enter the decision reason"></textarea></div><div class="decision-reason-actions"><button type="button" class="button button-outline" data-reason-cancel>Go back</button><button type="submit" class="button button-primary" data-reason-confirm disabled>Confirm decision</button></div></form>';
      document.body.append(dialog);
    }
    const form = dialog.querySelector('form');
    const title = dialog.querySelector('.decision-reason-title');
    const selector = dialog.querySelector('.decision-reason-select');
    const kindOptions = dialog.querySelector('.decision-cancellation-options');
    const reasonLabel = dialog.querySelector('.decision-reason-label');
    const otherReason = dialog.querySelector('.decision-other-reason');
    const otherReasonText = dialog.querySelector('.decision-other-reason-text');
    const confirm = dialog.querySelector('[data-reason-confirm]');
    const back = dialog.querySelector('[data-reason-cancel]');
    let selectedKind = status === 'cancelled' ? (fixedCancelKind ? `cancelled_${fixedCancelKind}` : '') : status;
    title.textContent = status === 'cancelled' ? 'Cancel application' : status === 'fraud' ? 'Mark suspected fraud' : 'Reject application';
    kindOptions.hidden = status !== 'cancelled' || Boolean(fixedCancelKind);
    reasonLabel.hidden = status === 'cancelled' && !fixedCancelKind;
    otherReason.hidden = true;
    otherReasonText.value = '';
    otherReasonText.required = false;
    selector.replaceChildren(new Option('Choose a reason',''));
    confirm.disabled = true;
    const setKind = kind => {
      selectedKind = status === 'cancelled' ? `cancelled_${kind}` : status;
      selector.replaceChildren(new Option('Choose a reason',''));
      for (const option of DECISION_REASON_OPTIONS[selectedKind] || []) selector.add(new Option(option,option));
      kindOptions.hidden = true;
      reasonLabel.hidden = false;
      otherReason.hidden = true;
      otherReasonText.value = '';
      otherReasonText.required = false;
      confirm.disabled = true;
    };
    if (fixedCancelKind || status !== 'cancelled') {
      selector.replaceChildren(new Option('Choose a reason',''));
      for (const option of DECISION_REASON_OPTIONS[selectedKind] || []) selector.add(new Option(option,option));
    }
    for (const button of kindOptions.querySelectorAll('[data-cancel-kind]')) button.onclick = () => setKind(button.dataset.cancelKind);
    const updateConfirmState = () => {
      const needsOther = selector.value === 'Other';
      otherReason.hidden = !needsOther;
      otherReasonText.required = needsOther;
      confirm.disabled = !selector.value || (needsOther && !otherReasonText.value.trim());
    };
    selector.onchange = updateConfirmState;
    otherReasonText.oninput = updateConfirmState;
    let finished = false;
    const finish = value => {
      if (finished) return;
      finished = true;
      dialog.removeEventListener('close', onClose);
      resolve(value);
    };
    const onClose = () => finish(null);
    dialog.addEventListener('close', onClose, { once:true });
    back.onclick = () => { dialog.close(); finish(null); };
    form.onsubmit = event => {
      event.preventDefault();
      if (!selector.value || !selectedKind || (selector.value === 'Other' && !otherReasonText.value.trim())) return;
      const value = selector.value === 'Other' ? `Other: ${otherReasonText.value.trim()}` : selector.value;
      let note = value;
      let emailEventType = null;
      if (selectedKind === 'cancelled_kemlan') note = `Cancelled by Kemlan. Reason: ${value}`;
      if (selectedKind === 'cancelled_applicant') { note = `Cancelled at applicant request. Reason: ${value}`; emailEventType = 'applicant_cancelled'; }
      dialog.close(); finish({ note, emailEventType });
    };
    dialog.showModal();
  });
}
// Keep staff decisions outside the stage-specific transfer form. Reuse the
// existing staff card when present; admin.html gets the same card dynamically.
{
  document.querySelectorAll('#cancel-by-kemlan,#cancel-by-applicant').forEach(button => button.remove());
  const workflowCard = document.querySelector('#workflow-card');
  const rejectButton = document.querySelector('#reject-application');
  let decisionCard = document.querySelector('#staff-decision-card');
  if (!decisionCard) {
    decisionCard = document.createElement('section');
    decisionCard.id = 'staff-decision-card'; decisionCard.className = 'detail-action-card decision-action-card'; decisionCard.hidden = true;
    const heading = document.createElement('h3'); heading.textContent = 'Application decision'; decisionCard.append(heading);
    workflowCard.insertAdjacentElement('beforebegin', decisionCard);
  }
  const ensureDecisionButton = (id, label) => {
    let button = document.querySelector(`#${id}`);
    if (!button) {
      button = document.createElement('button'); button.id = id; button.type = 'button';
      button.className = id === 'reject-application' ? 'button button-danger' : 'button button-outline';
      button.textContent = label;
    }
    if (!decisionCard.contains(button)) decisionCard.append(button);
    return button;
  };
  ensureDecisionButton('reject-application','Reject application');
  ensureDecisionButton('fraud-application','Suspected fraud');
  ensureDecisionButton('cancel-application','Cancel application');
  if (!decisionCard.querySelector('.decision-cancellation-menu')) {
    const cancellationChoices = document.createElement('div'); cancellationChoices.className = 'decision-cancellation-menu'; cancellationChoices.hidden = true;
    cancellationChoices.innerHTML = '<button type="button" class="button button-outline" data-cancel-kind="kemlan">Cancelled by Kemlan</button><button type="button" class="button button-outline" data-cancel-kind="applicant">Cancelled by applicant</button>';
    decisionCard.append(cancellationChoices);
  }
  let decisionError = document.querySelector('#staff-decision-error');
  if (!decisionError) {
    decisionError = document.createElement('p'); decisionError.id = 'staff-decision-error';
    decisionError.className = 'form-error'; decisionError.setAttribute('role','alert'); decisionError.hidden = true;
    decisionCard.append(decisionError);
  } else if (!decisionCard.contains(decisionError)) decisionCard.append(decisionError);
}
const CREDIT_ASSESSMENT_SECTIONS = [
  { title: '1. File receipt and pre-assessment', fields: [
    { key: 'documents_received', label: 'Documents received from Desk 1', type: 'checks', options: ['Desk 1 verification report','Loan application form','Required documents'] },
    { key: 'security_type', label: 'Loan security route', type: 'select', options: ['Salary deduction','Guarantor','Standing order','Collateral','Not applicable'] }
  ] },
  { title: '2. Credit bureau review', fields: [
    { key: 'credit_report_required', label: 'Credit report required (mandatory above JMD $100,000)', type: 'yesno' },
    { key: 'credit_report_obtained', label: 'Credit report obtained', type: 'yesno' },
    { key: 'credit_report_attached', label: 'Credit report attached', type: 'yesno' },
    { key: 'active_credit_facilities', label: 'Active credit facilities', type: 'number' },
    { key: 'outstanding_debt', label: 'Outstanding debt (JMD)', type: 'currency' },
    { key: 'monthly_debt_commitments', label: 'Monthly debt commitments (JMD)', type: 'currency' },
    { key: 'recent_credit_enquiries', label: 'Recent credit enquiries', type: 'textarea' },
    { key: 'highest_credit_exposure', label: 'Highest credit exposure (JMD)', type: 'currency' },
    { key: 'adverse_findings', label: 'Adverse findings', type: 'textarea' },
    { key: 'declaration_match_review', label: 'Declaration match review', type: 'textarea' },
    { key: 'credit_comments', label: 'Credit bureau comments', type: 'textarea' }
  ] },
  { title: '3. Field verification', fields: [
    { key: 'field_verification_required', label: 'Field verification required', type: 'yesno' },
    { key: 'field_verification_triggers', label: 'Triggers identified', type: 'checks', options: ['Tier 1 · Standing order repayment','Tier 2 · No salary deduction and no acceptable guarantor','Tier 3 · Mandatory for all Tier 3 applications','Home address unclear or cannot be located','Applicant works from home','Employer cannot be independently verified','Proof of address cannot be verified','Material inconsistencies between the application, documents or credit report','Management instructed field verification'] }
  ] },
  { title: '4. Document authenticity review', fields: [
    { key: 'payslip_authenticity', label: 'Payslip authenticity', type: 'result' },
    { key: 'bank_statement_authenticity', label: 'Bank statement authenticity', type: 'result' },
    { key: 'proof_of_address_authenticity', label: 'Proof of address', type: 'result' },
    { key: 'salary_deduction_authenticity', label: 'Salary deduction form', type: 'result' },
    { key: 'authenticity_observations', label: 'Analyst observations', type: 'textarea' }
  ] },
  { title: '5. Employment and income analysis', fields: [
    { key: 'employer_verification_reviewed', label: 'Employer verification reviewed', type: 'yesno' },
    { key: 'income_consistent_with_occupation', label: 'Income consistent with occupation', type: 'yesno' },
    { key: 'base_net_salary', label: 'Base net salary (JMD monthly)', type: 'currency' },
    { key: 'stable_overtime', label: 'Stable overtime (JMD monthly)', type: 'currency' },
    { key: 'other_verified_income', label: 'Other verified income (JMD monthly)', type: 'currency' },
    { key: 'total_verified_monthly_income', label: 'Total verified monthly income (JMD)', type: 'currency' },
    { key: 'income_comments', label: 'Income comments', type: 'textarea' }
  ] },
  { title: '6. Bank statement analysis', fields: [
    { key: 'salary_review', label: 'Salary review', type: 'select', options: ['Salary consistent','Salary irregular','Deposits support declared income','Unable to verify'] },
    { key: 'financial_behaviour', label: 'Financial behaviour analysis', type: 'textarea' }
  ] },
  { title: '7. Affordability assessment', fields: [
    { key: 'verified_monthly_income', label: 'Verified monthly income (JMD)', type: 'currency' },
    { key: 'existing_monthly_debt', label: 'Existing monthly debt (JMD)', type: 'currency' },
    { key: 'verified_financial_obligations', label: 'Verified financial obligations (JMD)', type: 'currency' },
    { key: 'adjusted_disposable_income', label: 'Adjusted disposable income (JMD)', type: 'currency' },
    { key: 'maximum_affordable_repayment', label: '40% maximum affordable repayment (JMD)', type: 'currency' },
    { key: 'recommended_product', label: 'Recommended product', type: 'text' },
    { key: 'affordability_outcome', label: 'Affordability outcome', type: 'select', options: ['Affordable','Affordable with conditions','Not affordable'] }
  ] },
  { title: '8. Fraud risk assessment', fields: [
    { key: 'credit_adverse_indicators', label: 'Credit indicators present', type: 'checks', options: ['Default history','Accounts in collections','Legal or judgment history','Write-offs','High credit utilisation','Multiple recent enquiries'] },
    { key: 'financial_behaviour_indicators', label: 'Financial behaviour indicators', type: 'checks', options: ['Payday or microloan activity','Gambling activity','Frequent NSF charges','Returned payments','Evergreening','Survival borrowing','Large unexplained deposits','Suspicious transfers','Cash flow concerns'] },
    { key: 'fraud_risk_indicators', label: 'Fraud risk indicators', type: 'checks', options: ['Identity concern','Document alteration','Income inflation','Employment concern','Address concern','Undisclosed debt','Reference concern','Social media concern','Other'] },
    { key: 'risk_score_identity', label: 'Identity risk score (1–5)', type: 'score' },
    { key: 'risk_score_employment', label: 'Employment stability score (1–5)', type: 'score' },
    { key: 'risk_score_capacity', label: 'Financial capacity score (1–5)', type: 'score' },
    { key: 'risk_score_credit', label: 'Credit history score (1–5)', type: 'score' },
    { key: 'risk_score_fraud', label: 'Fraud exposure score (1–5)', type: 'score' },
    { key: 'fraud_risk_notes', label: 'Fraud risk notes', type: 'textarea' }
  ] },
  { title: '9. Security review', fields: [
    { key: 'salary_deduction_status', label: 'Salary deduction', type: 'select', options: ['Available','Pending','Not available'] },
    { key: 'guarantor_status', label: 'Guarantor', type: 'select', options: ['Acceptable','Required','Not required'] },
    { key: 'proof_of_address_status', label: 'Proof of address', type: 'select', options: ['Verified','Pending','Not verified'] },
    { key: 'additional_security_required', label: 'Additional security required', type: 'textarea' }
  ] },
  { title: '10. Overall risk and conditions', fields: [
    { key: 'overall_risk_classification', label: 'Overall risk classification', type: 'select', options: ['Very low','Low','Moderate','High','Very high'] },
    { key: 'conditions_prior_to_approval', label: 'Conditions prior to approval', type: 'checks', options: ['Obtain salary deduction','Confirm external loan balances','Updated payslip','Updated bank statement','Field verification','Address verification','Guarantor required','Additional identification','Management approval required','Other'] }
  ] },
  { title: '11. Credit recommendation and certification', fields: [
    { key: 'recommendation', label: 'Final credit recommendation', type: 'select', options: ['approve','approve_with_conditions','refer','decline'], optionLabels: ['Approve','Approve with conditions','Refer to management','Decline'], required: true },
    { key: 'recommended_term', label: 'Recommended term', type: 'text' },
    { key: 'analyst_name', label: 'Credit risk and fraud analyst', type: 'text' },
    { key: 'analyst_signature', label: 'Analyst signature / electronic sign-off', type: 'text' },
    { key: 'date_completed', label: 'Date completed', type: 'date' },
    { key: 'certification_confirmed', label: 'I certify that I completed this assessment independently using the file and applicable underwriting policies.', type: 'yesno', required: true },
    { key: 'analyst_report', label: 'Analyst report summary', type: 'textarea', required: true }
  ] }
];
const REPORT_LABELS = Object.fromEntries(CREDIT_ASSESSMENT_SECTIONS.flatMap(section => section.fields.map(field => [field.key, field.label])));
const RETIRED_REPORT_KEYS = new Set(['maximum_recommended_loan_amount']);
const DESK2_FORM_SECTIONS = [
  { title: '1. File received and pre-check', fields: [
    { key: 'documents_received', label: 'Items received from Desk 1', type: 'checks', options: ['Desk 1 verification report','Loan application form','Required documents'] },
    { key: 'security_type', label: 'Security route confirmed', type: 'select', options: ['Salary deduction','Guarantor','Standing order','Collateral','Not applicable'] },
    { key: 'preassessment_notes', label: 'Pre-check notes', type: 'textarea', hint: 'Record any missing items or points that need follow-up. This does not block a handoff.' }
  ] },
  { title: '2. Credit bureau and declaration check', fields: [
    { key: 'credit_report_required', label: 'Credit report required', type: 'select', options: ['Yes','No'], hint: 'The source report says this is mandatory for applications over JMD $100,000.' },
    { key: 'credit_report_obtained', label: 'Credit report obtained', type: 'select', options: ['Yes','No','Not applicable'] },
    { key: 'credit_report_attached', label: 'Credit report attached', type: 'select', options: ['Yes','No','Not applicable'] },
    { key: 'active_credit_facilities', label: 'Active credit facilities', type: 'number' },
    { key: 'outstanding_debt', label: 'Outstanding debt (JMD)', type: 'currency' },
    { key: 'monthly_debt_commitments', label: 'Monthly debt commitments (JMD)', type: 'currency' },
    { key: 'recent_credit_enquiries', label: 'Recent credit enquiries', type: 'textarea' },
    { key: 'highest_credit_exposure', label: 'Highest credit exposure (JMD)', type: 'currency' },
    { key: 'credit_adverse_indicators', label: 'Credit indicators found', type: 'checks', options: ['Default history','Accounts in collections','Legal or judgment history','Write-offs','High credit utilisation','Multiple recent enquiries'] },
    { key: 'declared_existing_loans_match', label: 'Existing loans match the application', type: 'select', options: ['Yes','No','Unable to confirm'] },
    { key: 'declared_monthly_debt_match', label: 'Monthly debt matches the application', type: 'select', options: ['Yes','No','Unable to confirm'] },
    { key: 'declared_defaults_match', label: 'Default history matches the application', type: 'select', options: ['Yes','No','Unable to confirm'] },
    { key: 'declared_collections_match', label: 'Collections history matches the application', type: 'select', options: ['Yes','No','Unable to confirm'] },
    { key: 'adverse_findings', label: 'Adverse findings and comments', type: 'textarea' }
  ] },
  { title: '3. Verification and document authenticity', fields: [
    { key: 'field_verification_required', label: 'Field verification required', type: 'select', options: ['Yes','No'] },
    { key: 'field_verification_triggers', label: 'Verification triggers', type: 'checks', options: ['Standing order repayment','No salary deduction and no acceptable guarantor','Tier 3 application','Home address unclear','Applicant works from home','Employer cannot be verified','Proof of address cannot be verified','Inconsistency between application or documents','Management requested verification'] },
    { key: 'payslip_authenticity', label: 'Payslip authenticity', type: 'select', options: ['Pass','Fail','Pending','Not applicable'] },
    { key: 'bank_statement_authenticity', label: 'Bank statement authenticity', type: 'select', options: ['Pass','Fail','Pending','Not applicable'] },
    { key: 'proof_of_address_authenticity', label: 'Proof of address authenticity', type: 'select', options: ['Pass','Fail','Pending','Not applicable'] },
    { key: 'salary_deduction_authenticity', label: 'Salary deduction form authenticity', type: 'select', options: ['Pass','Fail','Pending','Not applicable'] },
    { key: 'authenticity_observations', label: 'Analyst observations', type: 'textarea' }
  ] },
  { title: '4. Employment, income and bank statements', fields: [
    { key: 'employer_verification_reviewed', label: 'Employer verification reviewed', type: 'select', options: ['Yes','No'] },
    { key: 'income_consistent_with_occupation', label: 'Income consistent with occupation', type: 'select', options: ['Yes','No','Unable to confirm'] },
    { key: 'base_net_salary', label: 'Base net salary (JMD monthly)', type: 'currency' },
    { key: 'stable_overtime', label: 'Stable overtime (JMD monthly)', type: 'currency' },
    { key: 'other_verified_income', label: 'Other verified income (JMD monthly)', type: 'currency' },
    { key: 'total_verified_monthly_income', label: 'Total verified monthly income (JMD)', type: 'currency' },
    { key: 'income_comments', label: 'Income comments', type: 'textarea' },
    { key: 'salary_review', label: 'Salary deposits', type: 'select', options: ['Consistent','Irregular','Support declared income','Unable to verify'] },
    { key: 'financial_behaviour_indicators', label: 'Bank statement indicators', type: 'checks', options: ['Payday or microloan activity','Gambling activity','Frequent NSF charges','Returned payments','Evergreening','Survival borrowing','Large unexplained deposits','Suspicious transfers','Cash flow concerns'] },
    { key: 'financial_behaviour', label: 'Bank statement analysis', type: 'textarea' }
  ] },
  { title: '5. Affordability and security', fields: [
    { key: 'verified_monthly_income', label: 'Verified monthly income (JMD)', type: 'currency' },
    { key: 'existing_monthly_debt', label: 'Existing monthly debt (JMD)', type: 'currency' },
    { key: 'verified_financial_obligations', label: 'Verified financial obligations (JMD)', type: 'currency' },
    { key: 'adjusted_disposable_income', label: 'Adjusted disposable income (JMD)', type: 'currency' },
    { key: 'maximum_affordable_repayment', label: '40% maximum affordable repayment (JMD)', type: 'currency' },
    { key: 'recommended_product', label: 'Recommended product', type: 'text' },
    { key: 'affordability_outcome', label: 'Affordability outcome', type: 'select', options: ['Affordable','Affordable with conditions','Not affordable'] },
    { key: 'salary_deduction_status', label: 'Salary deduction', type: 'select', options: ['Available','Pending','Not available'] },
    { key: 'guarantor_status', label: 'Guarantor', type: 'select', options: ['Acceptable','Required','Not required'] },
    { key: 'proof_of_address_status', label: 'Proof of address', type: 'select', options: ['Verified','Pending','Not verified'] },
    { key: 'additional_security_required', label: 'Additional security required', type: 'textarea' }
  ] },
  { title: '6. Fraud risk and overall rating', fields: [
    { key: 'fraud_risk_indicators', label: 'Fraud risk indicators', type: 'checks', options: ['Identity concern','Document alteration','Income inflation','Employment concern','Address concern','Undisclosed debt','Reference concern','Social media concern','Other'] },
    { key: 'public_search_result', label: 'Public search result', type: 'select', options: ['No adverse matches found','Potential match needs review','Unable to verify','Not checked'] },
    { key: 'public_search_notes', label: 'Public search notes and sources', type: 'textarea' },
    { key: 'risk_score_identity', label: 'Identity risk (1–5)', type: 'select', options: ['1','2','3','4','5'] },
    { key: 'risk_score_employment', label: 'Employment stability (1–5)', type: 'select', options: ['1','2','3','4','5'] },
    { key: 'risk_score_capacity', label: 'Financial capacity (1–5)', type: 'select', options: ['1','2','3','4','5'] },
    { key: 'risk_score_credit', label: 'Credit history (1–5)', type: 'select', options: ['1','2','3','4','5'] },
    { key: 'risk_score_fraud', label: 'Fraud exposure (1–5)', type: 'select', options: ['1','2','3','4','5'] },
    { key: 'overall_risk_classification', label: 'Overall risk classification', type: 'select', options: ['Very low','Low','Moderate','High','Very high'] },
    { key: 'fraud_risk_notes', label: 'Risk notes', type: 'textarea' },
    { key: 'conditions_prior_to_approval', label: 'Conditions to recommend before approval', type: 'checks', options: ['Obtain salary deduction','Confirm external loan balances','Updated payslip','Updated bank statement','Field verification','Address verification','Guarantor required','Additional identification','Management approval','Other'] }
  ] },
  { title: '7. Recommendation and certification', fields: [
    { key: 'recommendation', label: 'Desk 2 recommendation', type: 'select', options: ['approve','approve_with_conditions','refer','decline'], optionLabels: ['Approve','Approve with conditions','Refer for further review','Decline'] },
    { key: 'recommended_term', label: 'Recommended term (optional)', type: 'text' },
    { key: 'analyst_report', label: 'Summary for Admin', type: 'textarea', hint: 'Summarize the applicant’s financial position, document checks, credit history, affordability, key risks, mitigating factors and your reasoning.' },
    { key: 'analyst_name', label: 'Analyst name', type: 'text' },
    { key: 'analyst_signature', label: 'Analyst sign-off', type: 'text' },
    { key: 'date_completed', label: 'Date completed', type: 'date' },
    { key: 'certification_confirmed', label: 'I completed this assessment independently using the available file and underwriting policy.', type: 'select', options: ['Yes','No'] }
  ] }
];
const DESK2_REPORT_LABELS = Object.fromEntries(DESK2_FORM_SECTIONS.flatMap(section => section.fields.map(field => [field.key, field.label])));
Object.assign(REPORT_LABELS, DESK2_REPORT_LABELS);

const DESK1_FORM_SECTIONS = [
  { title:'A. Documents received and loan security',fields:[
    {key:'desk1_government_id_review',label:'Government ID',type:'select',options:['Received and legible','Missing','Needs replacement / clearer copy','Not applicable']},
    {key:'desk1_trn_review',label:'TRN',type:'select',options:['Received and legible','Missing','Needs replacement / clearer copy','Not applicable']},
    {key:'desk1_photo_review',label:'Recent photograph',type:'select',options:['Received and legible','Missing','Needs replacement / clearer copy','Not applicable']},
    {key:'desk1_address_review',label:'Proof of address / JP letter',type:'select',options:['Received and legible','Missing','Needs replacement / clearer copy','Not applicable']},
    {key:'desk1_payslips_review',label:'Three months payslips',type:'select',options:['Received and legible','Missing','Needs replacement / clearer copy','Not applicable']},
    {key:'desk1_bank_statements_review',label:'Two months bank statements (PDF)',type:'select',options:['Received and legible','Missing','Needs replacement / clearer copy','Not applicable']},
    {key:'desk1_other_documents_review',label:'Other documents / notes',type:'textarea'},
    {key:'desk1_loan_security',label:'Loan security offered / discussed',type:'select',options:['Salary deduction','Guarantor','Standing order','Collateral','Other','Not discussed']}
  ] },
  { title: 'B. Applicant interview', fields: [
    { key:'loan_purpose_check',label:'Loan purpose',type:'textarea' },
    { key:'amount_covers_purpose',label:'Does the requested amount cover the stated purpose?',type:'select',options:['Yes','No'] },
    { key:'shortfall_plan',label:'If not, how will the shortfall be covered?',type:'textarea' },
    { key:'repayment_source',label:'Expected source of repayment',type:'textarea' },
    { key:'other_income_details',label:'Other income described by the applicant',type:'textarea' },
    { key:'off_payroll_loans',label:'Loans not listed on payslip?',type:'select',options:['Yes','No'] },
    { key:'off_payroll_loan_details',label:'If yes, lender, balance and monthly payment',type:'textarea' },
    { key:'applicant_additional_information',label:'Additional information from applicant',type:'textarea' },
    { key:'social_platform',label:'Social media platform (if relevant)',type:'text' },
    { key:'social_handle',label:'Handle / username',type:'text' }
  ] },
  { title:'C. Applicant identity verification',fields:[
    { key:'identity_checks',label:'Checks completed',type:'checks',options:['Live video call completed','Applicant confirmed they submitted the application','Applicant confirmed requested loan amount','Applicant clearly visible during call','Government ID presented on video','Face matches submitted identification','Screenshot of face and ID saved securely to customer file'] },
    { key:'identity_outcome',label:'Identity verification outcome',type:'select',options:['Successfully verified','Clarification required','Unable to verify'] },
    { key:'identity_notes',label:'Clarification or identity notes',type:'textarea' }
  ] },
  { title:'D. Customer behaviour observations',fields:[
    { key:'behaviour_observations',label:'Select observations that apply',type:'checks',options:['Cooperative','Friendly','Confident','Nervous or visibly uncomfortable','Defensive','Avoided answering questions','Responses inconsistent','Poor video or audio quality','Over-communicates or sends excessive documents','Refused or avoided video verification','Other'] },
    { key:'behaviour_details',label:'Objective examples and details',type:'textarea',hint:'Record observable facts. Avoid unsupported conclusions.' }
  ] },
  { title:'E. Employer verification',fields:[
    { key:'employer_company',label:'Company / employer name',type:'text' },
    { key:'employer_establishment',label:'Establishment',type:'select',options:['Known','Unknown'] },
    { key:'employer_checks',label:'Checks completed if establishment is unknown',type:'checks',options:['Google search','C.O.J.','Social media','Site visit'] },
    { key:'employer_contact_name',label:'Person spoken to',type:'text' },
    { key:'employer_contact_position',label:'Position',type:'text' },
    { key:'employer_contact_phone',label:'Telephone number',type:'text' },
    { key:'payroll_checks',label:'Employment / payroll checks completed',type:'checks',options:['Currently employed','Position confirmed','Employment status confirmed','Permanent','Contract','Probation','Salary frequency confirmed','Payroll date confirmed','Salary deduction available if required','Payslip / job letter matches employer records'] },
    { key:'employer_comments',label:'Employer verification comments',type:'textarea',hint:'If a check cannot be completed, record why and what follow-up is needed.' }
  ] },
  { title:'F. Reference verification',fields:[
    ...[1,2].flatMap(index=>[
      {key:`reference${index}_name`,label:`Reference ${index} name`,type:'text'},
      {key:`reference${index}_address`,label:`Reference ${index} home address`,type:'textarea'},
      {key:`reference${index}_phone`,label:`Reference ${index} contact number(s)`,type:'text'},
      {key:`reference${index}_relationship`,label:`Reference ${index} relationship to applicant`,type:'text'},
      {key:`reference${index}_alias`,label:`Reference ${index} applicant alias (if any)`,type:'text'},
      {key:`reference${index}_knowledge`,label:`How long and how often they speak with the applicant`,type:'textarea'},
      {key:`reference${index}_address_details`,label:`Applicant address or location details for verification`,type:'textarea'},
      {key:`reference${index}_transport`,label:`Applicant transportation method`,type:'checks',options:['Own vehicle','Company vehicle','Taxi','Public transportation','Walks']},
      {key:`reference${index}_proactivity`,label:`Proactivity communicating about commitments (1–5)`,type:'number'},
      {key:`reference${index}_lend_decision`,label:`Would the reference lend the applicant a small amount today?`,type:'select',options:['Yes','No','Unsure']},
      {key:`reference${index}_comments`,label:`Reference ${index} additional comments`,type:'textarea'}
    ]),
    {key:'reference_financial_link',label:'Do repeat cash-in / cash-out transactions appear between the customer and either reference?',type:'select',options:['Yes','No','Not checked']},
    {key:'reference_financial_link_notes',label:'Financial link notes and follow-up',type:'textarea',hint:'If a link appears, request new references according to the report.'}
  ] },
  { title:'G. Initial review red flags',fields:[
    {key:'desk1_red_flags',label:'Select concerns that apply',type:'checks',options:['Applicant identity / face / ID details do not match','ID appears altered, expired or unclear','Applicant details differ across application and documents','Duplicate application or possible multiple active applications','Applicant cannot be reached or contact details appear unreliable','Third party controls answers, phone, documents or interview','Applicant refuses or avoids identity or video checks','Employer cannot be independently verified','Employer denies employment or gives conflicting details','Payslip / job letter appears altered or inconsistent','Income, payroll dates or salary frequency cannot be confirmed','Requested repayment inconsistent with disclosed income / commitments','Existing loans / deductions may materially affect repayment capacity','Bank statement has unexplained credits, debits or unusual cash movement','Possible circular transfers / financial links with references','Address cannot be verified or differs across records','Loan purpose is vague, inconsistent or unsupported','Amount does not cover stated purpose and no credible plan is given','Reference cannot identify applicant or provides conflicting information','Potential coercion, impersonation or applicant does not understand loan terms','Required documents missing or materially incomplete','Other material concern']},
    {key:'desk1_red_flag_details',label:'Specific facts, evidence and recommended follow-up',type:'textarea',hint:'A red flag is a reason to clarify or escalate, not proof of misconduct. Record facts and source.'}
  ] },
  { title:'H. Missing items and follow-up',fields:[
    {key:'desk1_missing_items',label:'Outstanding items',type:'checks',options:['Government-issued ID','Recent photograph','Last 2 bank statements','Work ID','Last 3 payslips','Salary deduction form','TRN','Recent utility bill / proof of address','Guarantor information','Collateral / security documents','Employer clarification','Reference clarification','Other']},
    {key:'desk1_other_followup',label:'Other outstanding items / follow-up',type:'textarea'},
    {key:'desk1_followup_owner',label:'Follow-up owner',type:'text'},
    {key:'desk1_followup_due_date',label:'Due date',type:'date'},
    {key:'desk1_followup_status',label:'Follow-up status',type:'select',options:['Open','In progress','Completed','Not applicable']}
  ] },
  { title:'I. Handover to Desk 2',fields:[
    {key:'desk1_handover_notes',label:'Handover notes / outstanding matters',type:'textarea'},
    {key:'desk1_prepared_by',label:'Prepared / handed over by',type:'text'},
    {key:'desk1_date_completed',label:'Date completed',type:'date'},
    {key:'desk1_date_handed_over',label:'Date handed over',type:'date'}
  ] }
];
const DESK1_REPORT_LABELS = Object.fromEntries(DESK1_FORM_SECTIONS.flatMap(section => section.fields.map(field => [field.key,field.label])));
Object.assign(REPORT_LABELS,DESK1_REPORT_LABELS);

function missingRequiredDocuments(row) {
  const uploaded = new Set((Array.isArray(row.uploaded_documents) ? row.uploaded_documents : []).map(file => file?.document_type));
  return REQUIRED_DOCUMENT_TYPES.filter(type => !uploaded.has(type));
}

function renderCreditAssessment(row) {
  const root = document.querySelector('#credit-assessment-fields');
  root.replaceChildren();
  const intro = document.createElement('header'); intro.className = 'assessment-report-heading';
  const eyebrow = document.createElement('span'); eyebrow.textContent = 'DESK 2 · UNDERWRITING';
  const title = document.createElement('h2'); title.textContent = 'Credit risk & fraud assessment';
  const description = document.createElement('p'); description.textContent = 'Record the evidence reviewed, affordability findings, risk indicators, and final recommendation. Unselected items will print as not recorded.';
  const applicant = document.createElement('strong'); applicant.textContent = `${row.first_name || ''} ${row.last_name || ''} · JMD $${Number(row.loan_amount || 0).toLocaleString('en-JM')}`;
  intro.append(eyebrow, title, description, applicant); root.append(intro);
  for (const sectionData of CREDIT_ASSESSMENT_SECTIONS) {
    const section = document.createElement('fieldset'); section.className = 'assessment-report-section';
    const legend = document.createElement('legend'); legend.textContent = sectionData.title; section.append(legend);
    const grid = document.createElement('div'); grid.className = 'assessment-report-grid';
    for (const field of sectionData.fields) {
      const wrapper = document.createElement(field.type === 'checks' ? 'fieldset' : 'div');
      wrapper.className = `assessment-report-field${field.type === 'checks' ? ' report-check-group' : ''}${field.type === 'textarea' || field.type === 'checks' ? ' report-field-wide' : ''}`;
      if (field.type === 'checks') {
        const caption = document.createElement('legend'); caption.textContent = field.label; wrapper.append(caption);
        const options = document.createElement('div'); options.className = 'report-check-options';
        for (const option of field.options) {
          const label = document.createElement('label'); const input = document.createElement('input');
          input.type = 'checkbox'; input.name = field.key; input.value = option;
          label.append(input, document.createTextNode(option)); options.append(label);
        }
        wrapper.append(options);
      } else {
        const label = document.createElement('label'); label.htmlFor = `report-${field.key}`; label.textContent = field.label;
        let input;
        if (field.type === 'textarea') { input = document.createElement('textarea'); input.rows = 3; }
        else if (field.type === 'yesno' || field.type === 'result' || field.type === 'score' || field.type === 'select') {
          input = document.createElement('select');
          const choices = field.type === 'yesno' ? ['Yes','No'] : field.type === 'result' ? ['Pass','Fail','Pending','Not applicable'] : field.type === 'score' ? ['1','2','3','4','5'] : field.options;
          for (const [index, option] of choices.entries()) {
            const item = document.createElement('option'); item.value = option; item.textContent = field.optionLabels?.[index] || option; input.append(item);
          }
          const emptyChoice = document.createElement('option'); emptyChoice.value = ''; emptyChoice.textContent = 'Select…'; input.prepend(emptyChoice);
        } else {
          input = document.createElement('input');
          input.type = field.type === 'currency' || field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text';
          if (input.type === 'number') { input.min = '0'; input.step = '1'; input.inputMode = 'numeric'; }
        }
        input.id = `report-${field.key}`; input.name = field.key;
        if (field.required) input.required = true;
        if (field.type === 'currency') {
          const currency = document.createElement('div'); currency.className = 'currency-input-wrap';
          const prefix = document.createElement('span'); prefix.textContent = 'JMD $';
          currency.append(prefix,input); wrapper.append(label,currency);
        } else wrapper.append(label, input);
      }
      grid.append(wrapper);
    }
    section.append(grid); root.append(section);
  }
  const report = row.desk2_assessment || {};
  for (const field of CREDIT_ASSESSMENT_SECTIONS.flatMap(section => section.fields)) {
    const value = report[field.key];
    if (field.type === 'checks') {
      const selected = Array.isArray(value) ? value : [];
      root.querySelectorAll(`input[name="${field.key}"]`).forEach(input => { input.checked = selected.includes(input.value); });
    } else {
      const input = root.querySelector(`[name="${field.key}"]`);
      if (input && value !== null && value !== undefined) input.value = String(value);
    }
  }
  const requiredCreditReport = row.loan_amount > 100000 ? 'Yes' : 'No';
  const requiredInput = root.querySelector('[name="credit_report_required"]');
  if (requiredInput && !requiredInput.value) requiredInput.value = report.credit_report_required || requiredCreditReport;
  const dateInput = root.querySelector('[name="date_completed"]');
  if (dateInput && !dateInput.value) dateInput.value = new Date().toISOString().slice(0, 10);
}

function renderDesk2Assessment(row) {
  const root = document.querySelector('#credit-assessment-fields');
  root.replaceChildren();
  const heading = document.createElement('header'); heading.className = 'assessment-report-heading';
  const eyebrow = document.createElement('span'); eyebrow.textContent = 'DESK 2 · REVIEW';
  const title = document.createElement('h2'); title.textContent = 'Credit and risk assessment';
  const hint = document.createElement('p'); hint.textContent = 'Based on KemLan’s internal credit risk and fraud report. Complete the sections that apply; your draft saves automatically, and the application can be sent to Admin at any time.';
  const saveStatus = document.createElement('p'); saveStatus.id = 'desk2-assessment-save-status'; saveStatus.className = 'assessment-save-status'; saveStatus.setAttribute('aria-live','polite');
  saveStatus.textContent = row.desk2_assessment?._draft_saved_at ? `Draft saved ${dateTimeLabel(row.desk2_assessment._draft_saved_at)}. Continue where you left off.` : 'Draft autosave starts when you enter a response.';
  const printButton = document.createElement('button'); printButton.type = 'button'; printButton.className = 'button button-outline assessment-print-button'; printButton.textContent = 'Print assessment';
  printButton.addEventListener('click', () => printDesk2Assessment(selectedApplication || row,collectDesk2Assessment()));
  heading.append(eyebrow,title,hint,saveStatus,printButton); root.append(heading);
  const aiHandoff = document.createElement('section'); aiHandoff.className = 'desk2-ai-handoff-report';
  aiHandoff.innerHTML = '<div class="desk1-ai-handoff-heading"><h3>Desk 1 AI review</h3><p>Transferred with the application. Verify each observation and source before using it in your assessment.</p></div><div class="desk1-ai-review-result" aria-live="polite"></div>';
  const aiResults = aiHandoff.querySelector('.desk1-ai-review-result');
  const savedAiReview = row.desk1_verification_report?.ai_review;
  if (savedAiReview) renderDesk1AiReviewResult(aiResults,savedAiReview);
  else {
    const pending = document.createElement('p'); pending.className = 'desk1-ai-empty'; pending.textContent = 'No Desk 1 AI review is attached to this application.'; aiResults.append(pending);
    const query = new URLSearchParams({select:'desk1_verification_report',id:`eq.${row.id}`,limit:'1'});
    void fetch(`${URL}/rest/v1/loan_applications?${query}`,{cache:'no-store',headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`}})
      .then(async response => { if (!response.ok) throw new Error('Could not load the transferred Desk 1 report.'); return response.json(); })
      .then(([saved]) => {
        const review = saved?.desk1_verification_report?.ai_review;
        if (!review) return;
        row.desk1_verification_report = saved.desk1_verification_report;
        if (selectedApplication?.id === row.id) selectedApplication.desk1_verification_report = saved.desk1_verification_report;
        aiResults.replaceChildren(); renderDesk1AiReviewResult(aiResults,review);
      })
      .catch(error => { pending.textContent = error.message; });
  }
  root.append(aiHandoff);
  const report = row.desk2_assessment || {};
  for (const [sectionIndex,sectionData] of DESK2_FORM_SECTIONS.entries()) {
    const section = document.createElement('details'); section.className = 'assessment-report-section desk2-quick-section';
    section.open = sectionIndex === 0;
    const title = document.createElement('summary'); title.textContent = sectionData.title; section.append(title);
    const grid = document.createElement('div'); grid.className = 'assessment-report-grid';
    for (const field of sectionData.fields) {
      const wrapper = document.createElement('div');
      wrapper.className = `assessment-report-field${field.type === 'textarea' || field.type === 'checks' ? ' report-field-wide' : ''}`;
      if (field.type === 'checks') {
        const caption = document.createElement('strong'); caption.textContent = field.label; wrapper.append(caption);
        const options = document.createElement('div'); options.className = 'report-check-options';
        for (const option of field.options) {
          const label = document.createElement('label'); const input = document.createElement('input');
          input.type = 'checkbox'; input.name = field.key; input.value = option;
          input.checked = Array.isArray(report[field.key]) && report[field.key].includes(option);
          label.append(input,document.createTextNode(option)); options.append(label);
        }
        wrapper.append(options);
      } else {
        const label = document.createElement('label'); label.textContent = field.label; label.htmlFor = `desk2-${field.key}`;
        let input;
        if (field.type === 'textarea') { input = document.createElement('textarea'); input.rows = 3; input.maxLength = 2000; }
        else if (field.type === 'select') {
          input = document.createElement('select');
          const blank = document.createElement('option'); blank.value = ''; blank.textContent = 'Select when ready'; input.append(blank);
          for (const [index,option] of field.options.entries()) { const item = document.createElement('option'); item.value = option; item.textContent = field.optionLabels?.[index] || option; input.append(item); }
        } else { input = document.createElement('input'); input.type = ['currency','number'].includes(field.type) ? 'number' : field.type === 'date' ? 'date' : 'text'; if (input.type === 'number') { input.min = '0'; input.step = '1'; input.inputMode = 'numeric'; } }
        input.id = `desk2-${field.key}`; input.name = field.key;
        const saved = report[field.key] ?? (field.key === 'credit_report_required' ? (Number(row.loan_amount || 0) > 100000 ? 'Yes' : 'No') : null);
        if (Array.isArray(saved)) input.value = saved.join(', '); else if (saved !== null && saved !== undefined && !String(saved).startsWith('_')) input.value = String(saved);
        if (field.type === 'currency') {
          const currency = document.createElement('div'); currency.className = 'currency-input-wrap';
          const prefix = document.createElement('span'); prefix.textContent = 'JMD $'; currency.append(prefix,input); wrapper.append(label,currency);
        } else wrapper.append(label,input);
        if (field.hint) { const hint = document.createElement('small'); hint.className = 'assessment-field-hint'; hint.textContent = field.hint; wrapper.append(hint); }
      }
      grid.append(wrapper);
    }
    section.append(grid); root.append(section);
  }
  const hasSavedForm = DESK2_FORM_SECTIONS.some(section => section.fields.some(field => report[field.key] !== null && report[field.key] !== undefined && report[field.key] !== '' && (!Array.isArray(report[field.key]) || report[field.key].length)));
  let restoredLegacyDraft = false;
  if (!hasSavedForm && !report._draft_saved_at) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(workflowDraftKey(row,'desk2_review')) || 'null')?.values || {};
      for (const section of DESK2_FORM_SECTIONS) for (const field of section.fields) {
        if (!(field.key in saved)) continue;
        root.querySelectorAll(`input[name="${field.key}"]`).forEach(input => { input.checked = (saved[field.key] || []).includes(input.value); });
        const control = root.querySelector(`[name="${field.key}"]`);
        if (control && !['checkbox','radio'].includes(control.type)) control.value = saved[field.key];
      }
      if (Object.keys(saved).length) { saveStatus.textContent = 'Restored an earlier draft. Saving it securely as you continue.'; restoredLegacyDraft = true; }
    } catch {}
  }
  root.hidden = false;
  if (restoredLegacyDraft) scheduleDesk2AssessmentSave();
}

function renderDesk1Verification(row) {
  const root = document.querySelector('#credit-assessment-fields');
  root.replaceChildren();
  const report = row.desk1_verification_report || {};
  const heading = document.createElement('header'); heading.className = 'assessment-report-heading';
  const eyebrow = document.createElement('span'); eyebrow.textContent = 'DESK 1 · CLIENT RELATIONS VERIFICATION';
  const title = document.createElement('h2'); title.textContent = 'Completed Desk 1 report';
  const hint = document.createElement('p'); hint.textContent = 'Complete the Desk 1 verification form separately, then upload the finished report here to attach it to this applicant.';
  const applicant = document.createElement('strong'); applicant.textContent = `${[row.first_name,row.middle_name,row.last_name].filter(Boolean).join(' ')} · Application ${String(row.id || '').slice(0,8).toUpperCase()} · JMD $${Number(row.loan_amount || 0).toLocaleString('en-JM')}`;
  heading.append(eyebrow,title,hint,applicant); root.append(heading);
  const aiPanel = document.createElement('section'); aiPanel.className = 'desk1-ai-review-panel';
  const aiHeader = document.createElement('div'); aiHeader.className = 'desk1-ai-review-header';
  const aiCopy = document.createElement('div');
  const aiTitle = document.createElement('h3'); aiTitle.textContent = 'AI-assisted evidence review';
  const aiHint = document.createElement('p'); aiHint.textContent = 'Claude can compare the applicant’s opt-in documents with their application details and search for relevant, verifiable public sources. Review every finding and source yourself.';
  aiCopy.append(aiTitle,aiHint);
  const aiButton = document.createElement('button'); aiButton.type = 'button'; aiButton.className = 'button button-primary desk1-ai-review-button';
  aiButton.textContent = report.ai_review ? 'Refresh AI review' : 'Generate AI review';
  aiButton.disabled = row.terms_accepted !== true;
  aiHeader.append(aiCopy,aiButton); aiPanel.append(aiHeader);
  const aiMessage = document.createElement('p'); aiMessage.className = 'desk1-ai-review-message'; aiMessage.setAttribute('aria-live','polite');
  aiMessage.textContent = row.terms_accepted === true
    ? 'AI output is a draft only; verify each source and observation. It cannot change the application status or make a lending decision.'
    : 'The application does not show accepted Terms and Privacy Policy. Complete this Desk 1 review manually.';
  aiPanel.append(aiMessage);
  const aiResult = document.createElement('div'); aiResult.className = 'desk1-ai-review-result'; aiPanel.append(aiResult);
  renderDesk1AiReviewResult(aiResult,report.ai_review);
  aiButton.addEventListener('click',()=>void runDesk1AiReview(aiButton,aiMessage,aiResult,row));
  root.append(aiPanel);
  const uploadCard = document.createElement('section'); uploadCard.className = 'staff-document-upload desk1-report-upload';
  const uploadHeading = document.createElement('h3'); uploadHeading.textContent = 'Upload the completed verification report';
  const uploadHelp = document.createElement('p'); uploadHelp.textContent = 'Attach the separately completed form as a PDF or JPG. It will be stored with this applicant and available to the next desk.';
  const uploadControls = document.createElement('div'); uploadControls.className = 'staff-document-upload-controls desk1-report-upload-controls';
  const fileInput = document.createElement('input'); fileInput.type = 'file'; fileInput.accept = '.pdf,.jpg,.jpeg,application/pdf,image/jpeg'; fileInput.setAttribute('aria-label','Choose completed Desk 1 report PDF or JPG');
  const uploadButton = document.createElement('button'); uploadButton.type = 'button'; uploadButton.className = 'button button-primary'; uploadButton.textContent = 'Attach report';
  const uploadStatus = document.createElement('p'); uploadStatus.className = 'staff-document-upload-status'; uploadStatus.setAttribute('role','status'); uploadStatus.setAttribute('aria-live','polite'); uploadStatus.hidden = true;
  uploadButton.addEventListener('click',async()=>{
    const file = fileInput.files?.[0];
    if (!file) { uploadStatus.textContent = 'Choose the completed report file first.'; uploadStatus.hidden = false; return; }
    const extension = file.name.split('.').pop().toLowerCase();
    const validPdf = extension === 'pdf' && file.type === 'application/pdf';
    const validJpg = ['jpg','jpeg'].includes(extension) && file.type === 'image/jpeg';
    if (!(validPdf || validJpg)) { uploadStatus.textContent = 'The completed report must be a PDF or JPG.'; uploadStatus.hidden = false; return; }
    if (file.size > 8 * 1024 * 1024) { uploadStatus.textContent = 'The report must be 8 MB or smaller.'; uploadStatus.hidden = false; return; }
    uploadButton.disabled = true; uploadStatus.textContent = 'Uploading securely…'; uploadStatus.hidden = false;
    try {
      const signedResponse = await fetch('/api/staff-document-upload-url',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${accessToken}`},body:JSON.stringify({applicationId:row.id,fileName:file.name,contentType:file.type,size:file.size,documentType:'Desk 1 verification report'})});
      const signed = await signedResponse.json().catch(()=>({}));
      if (!signedResponse.ok) throw new Error(signed.error || 'Could not prepare a secure upload.');
      const stored = await fetch(signed.uploadUrl,{method:'PUT',headers:{'Content-Type':file.type,apikey:KEY,Authorization:`Bearer ${KEY}`},body:file});
      if (!stored.ok) throw new Error('Secure storage did not accept this report.');
      const record = {path:signed.path,name:signed.name,document_type:signed.documentType,content_type:signed.contentType,size:signed.size};
      const attached = await fetch(`${URL}/rest/v1/rpc/append_application_document`,{method:'POST',headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},body:JSON.stringify({p_application_id:row.id,p_document:record})});
      const result = await attached.json().catch(()=>({}));
      if (!attached.ok) throw new Error(result.message || 'The report uploaded but could not be attached to the application. Apply the staff report upload migration.');
      await loadApplications();
      const refreshed = applicationRows.find(item=>item.id===row.id) || row;
      selectedApplication = refreshed;
      showDetails(refreshed);
    } catch (error) { uploadStatus.textContent = error.message; uploadStatus.hidden = false; }
    finally { uploadButton.disabled = false; }
  });
  uploadControls.append(fileInput,uploadButton); uploadCard.append(uploadHeading,uploadHelp,uploadControls,uploadStatus); root.append(uploadCard);
  root.hidden = false;
}

function getDesk1AiReviewData(review) {
  if (!review) return null;
  if (review.report_data && typeof review.report_data === 'object') return review.report_data;
  const raw = String(review.report_text || '').trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'');
  for (const candidate of [raw, (() => { const start=raw.indexOf('{'), end=raw.lastIndexOf('}'); return start>=0&&end>start ? raw.slice(start,end+1) : ''; })()]) {
    if (!candidate) continue;
    try {
      let parsed = JSON.parse(candidate);
      if (typeof parsed === 'string') parsed = JSON.parse(parsed);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return null;
}

function renderDesk1AiReviewResult(target,review) {
  target.replaceChildren();
  if (!review?.report_text && !review?.report_data) return;
  const data = getDesk1AiReviewData(review);
  if (data && typeof data === 'object') {
    if (data.risk_assessment && typeof data.risk_assessment === 'object') {
      const risk = data.risk_assessment;
      const riskSection = document.createElement('section'); riskSection.className = `desk1-ai-risk-panel risk-${risk.level || 'insufficient_data'}`;
      const riskHeading = document.createElement('div'); riskHeading.className = 'desk1-ai-risk-heading';
      const riskTitle = document.createElement('div'); const riskEyebrow = document.createElement('span'); riskEyebrow.textContent = 'AI-ASSISTED · STAFF REVIEW REQUIRED';
      const riskName = document.createElement('h4'); riskName.textContent = 'Preliminary risk indicator'; riskTitle.append(riskEyebrow,riskName);
      const riskValue = document.createElement('div'); riskValue.className = 'desk1-ai-risk-value';
      const riskScore = document.createElement('strong'); riskScore.textContent = Number.isInteger(risk.score) ? `${risk.score}/100` : '—';
      const riskLevel = document.createElement('span'); riskLevel.textContent = ({low:'Lower indicated risk',moderate:'Moderate indicated risk',elevated:'Elevated indicated risk',high:'High indicated risk',insufficient_data:'Insufficient data'})[risk.level] || 'Insufficient data';
      riskValue.append(riskScore,riskLevel); riskHeading.append(riskTitle,riskValue); riskSection.append(riskHeading);
      const riskSummary = document.createElement('p'); riskSummary.className = 'desk1-ai-risk-summary'; riskSummary.textContent = risk.summary || 'No score summary was provided.'; riskSection.append(riskSummary);
      const confidence = document.createElement('p'); confidence.className = 'desk1-ai-risk-confidence'; confidence.textContent = `Confidence: ${risk.confidence || 'low'}`; riskSection.append(confidence);
      if (Array.isArray(risk.factors) && risk.factors.length) {
        const factorList = document.createElement('ul'); factorList.className = 'desk1-ai-risk-factors';
        for (const factor of risk.factors) {
          const item = document.createElement('li'); const label = document.createElement('strong'); label.textContent = `${factor.factor || 'Factor'} · ${factor.direction || 'unknown'}`;
          const evidence = document.createElement('span'); evidence.textContent = factor.evidence || 'No supporting detail provided.'; item.append(label,evidence); factorList.append(item);
        }
        riskSection.append(factorList);
      }
      if (Array.isArray(risk.missing_information) && risk.missing_information.length) {
        const missing = document.createElement('p'); missing.className = 'desk1-ai-risk-missing'; missing.textContent = `Information not available: ${risk.missing_information.join('; ')}`; riskSection.append(missing);
      }
      const riskCaveat = document.createElement('p'); riskCaveat.className = 'desk1-ai-risk-caveat'; riskCaveat.textContent = 'Provisional heuristic only—not a statistical Z-score or a validated credit model. Do not use it alone to make a lending decision; verify the evidence and apply the approved lending criteria.'; riskSection.append(riskCaveat);
      target.append(riskSection);
    }
    const docs = Array.isArray(data.document_observations) ? data.document_observations : [];
    const findings = Array.isArray(data.findings) ? data.findings : [];
    const docsSection = document.createElement('section'); docsSection.className = 'desk1-ai-section';
    const docsHeading = document.createElement('div'); docsHeading.className = 'desk1-ai-section-heading';
    const docsIcon = document.createElement('span'); docsIcon.className = 'desk1-ai-section-icon'; docsIcon.textContent = '▤'; docsIcon.setAttribute('aria-hidden','true');
    const docsTitle = document.createElement('div'); const docsName = document.createElement('h4'); docsName.textContent = 'Document review';
    const docsCount = document.createElement('small'); docsCount.textContent = `${docs.length} ${docs.length === 1 ? 'file reviewed' : 'files reviewed'}`; docsTitle.append(docsName,docsCount); docsHeading.append(docsIcon,docsTitle); docsSection.append(docsHeading);
    if (!docs.length) {
      const empty = document.createElement('p'); empty.className = 'desk1-ai-empty'; empty.textContent = 'No document observations were returned.'; docsSection.append(empty);
    }
    for (const finding of docs) {
      const card = document.createElement('article'); card.className = 'desk1-ai-card desk1-ai-document-card';
      const top = document.createElement('div'); top.className = 'desk1-ai-card-top';
      const name = document.createElement('strong'); name.className = 'desk1-ai-document-name'; name.textContent = finding.document || 'Applicant document';
      const badge = document.createElement('span'); badge.className = `desk1-ai-badge ${finding.needs_human_check ? 'is-review' : 'is-clear'}`; badge.textContent = finding.needs_human_check ? 'Staff check' : 'No flag noted';
      top.append(name,badge);
      const observation = document.createElement('p'); observation.className = 'desk1-ai-card-copy'; observation.textContent = finding.observation || 'No observation provided.';
      card.append(top,observation); docsSection.append(card);
    }
    target.append(docsSection);

    const publicSection = document.createElement('section'); publicSection.className = 'desk1-ai-section';
    const publicHeading = document.createElement('div'); publicHeading.className = 'desk1-ai-section-heading';
    const publicIcon = document.createElement('span'); publicIcon.className = 'desk1-ai-section-icon public'; publicIcon.textContent = '↗'; publicIcon.setAttribute('aria-hidden','true');
    const publicTitle = document.createElement('div'); const publicName = document.createElement('h4'); publicName.textContent = 'Public-source check';
    const publicCount = document.createElement('small'); publicCount.textContent = `${findings.length} ${findings.length === 1 ? 'relevant finding' : 'relevant findings'}`; publicTitle.append(publicName,publicCount); publicHeading.append(publicIcon,publicTitle); publicSection.append(publicHeading);
    if (!findings.length) {
      const empty = document.createElement('div'); empty.className = 'desk1-ai-empty public-empty';
      const title = document.createElement('strong'); title.textContent = 'No relevant matches verified';
      const explanation = document.createElement('p'); explanation.textContent = 'The public search completed but did not produce a source that met the identity and relevance checks.';
      empty.append(title,explanation); publicSection.append(empty);
    }
    for (const finding of findings) {
      const card = document.createElement('article'); card.className = 'desk1-ai-card desk1-ai-finding-card';
      const top = document.createElement('div'); top.className = 'desk1-ai-card-top';
      const type = document.createElement('span'); type.className = 'desk1-ai-type'; type.textContent = finding.source_type || 'Public record';
      top.append(type);
      if (finding.date) { const date = document.createElement('span'); date.className = 'desk1-ai-date'; date.textContent = finding.date; top.append(date); }
      const summary = document.createElement('p'); summary.className = 'desk1-ai-card-copy'; summary.textContent = finding.summary || 'No summary provided.';
      card.append(top,summary);
      if (finding.identity_evidence) {
        const identity = document.createElement('div'); identity.className = 'desk1-ai-identity';
        const identityLabel = document.createElement('strong'); identityLabel.textContent = 'Identity match evidence';
        const identityText = document.createElement('p'); identityText.textContent = finding.identity_evidence;
        identity.append(identityLabel,identityText); card.append(identity);
      }
      if (/^https:\/\//i.test(finding.url || '')) {
        const link = document.createElement('a'); link.className = 'desk1-ai-source-link'; link.href = finding.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        link.textContent = 'Open original source ↗'; card.append(link);
      }
      publicSection.append(card);
    }
    target.append(publicSection);
    if (data.limitations) { const note = document.createElement('div'); note.className = 'desk1-ai-limitations'; const label = document.createElement('strong'); label.textContent = 'Review note'; const text = document.createElement('p'); text.textContent = data.limitations; note.append(label,text); target.append(note); }
  } else {
    const pre = document.createElement('pre'); pre.className = 'desk1-ai-review-text'; pre.textContent = review.report_text; target.append(pre);
  }
  if (Array.isArray(review.documents_reviewed) && review.documents_reviewed.length) {
    const files = document.createElement('p'); files.className = 'desk1-ai-review-meta'; files.textContent = `Files reviewed: ${review.documents_reviewed.join(', ')}`; target.append(files);
  }
  if (Array.isArray(review.documents_skipped) && review.documents_skipped.length) {
    const skipped = document.createElement('p'); skipped.className = 'desk1-ai-review-meta'; skipped.textContent = `Files not analyzed (size/type limits): ${review.documents_skipped.join(', ')}`; target.append(skipped);
  }
  if (Array.isArray(review.citations) && review.citations.length) {
    const details = document.createElement('details'); details.className = 'desk1-ai-all-sources';
    const summary = document.createElement('summary'); summary.textContent = `View all ${review.citations.length} search sources`; details.append(summary);
    const list = document.createElement('ul');
    for (const source of review.citations) {
      const item = document.createElement('li'); const link = document.createElement('a');
      link.href = source.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = source.title || source.url;
      item.append(link); if (source.cited_text) { const excerpt = document.createElement('small'); excerpt.textContent = source.cited_text; item.append(excerpt); }
      list.append(item);
    }
    details.append(list); target.append(details);
  }
  const stamp = document.createElement('small'); stamp.className = 'desk1-ai-review-meta'; stamp.textContent = `Generated ${dateTimeLabel(review.generated_at)} · Staff verification required`; target.append(stamp);
}

async function runDesk1AiReview(button,message,target,row) {
  button.disabled = true; message.textContent = 'Checking documents and gathering public-source results…'; message.classList.remove('save-error');
  try {
    const response = await fetch('/api/desk1-ai-review',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${accessToken}`},body:JSON.stringify({applicationId:row.id})});
    const result = await response.json().catch(()=>({}));
    if (!response.ok) throw new Error(result.error || 'Could not generate the AI review.');
    const saved = {...(row.desk1_verification_report || {}),ai_review:result.review};
    row.desk1_verification_report = saved;
    selectedApplication.desk1_verification_report = saved;
    const stored = applicationRows.find(item=>item.id===row.id); if (stored) stored.desk1_verification_report = saved;
    renderDesk1AiReviewResult(target,result.review);
    let followupMessage = '';
    try {
      // The endpoint sends only when the application is still incomplete,
      // documents are missing, WhatsApp follow-up was accepted, and no prior
      // successful or in-flight message already exists.
      const followupResponse = await fetch('/api/incomplete-application-whatsapp',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({applicationId:row.id})
      });
      const followup = await followupResponse.json().catch(()=>({}));
      if (followupResponse.ok && followup.sent) followupMessage = ' A secure upload link and missing-document message were sent by WhatsApp.';
      else if (followupResponse.ok && followup.reason === 'No WhatsApp consent.') followupMessage = ' No WhatsApp was sent because the applicant did not consent to missing-document messages.';
      else if (followupResponse.ok && followup.reason === 'A follow-up was already attempted.') followupMessage = ' No duplicate WhatsApp was sent; a follow-up was already attempted.';
      else if (followupResponse.ok && followup.reason === 'Application is complete.') followupMessage = ' No WhatsApp was needed because all required documents are present.';
      else if (followupResponse.ok && followup.reason === 'Application is not incomplete.') followupMessage = ' No WhatsApp was sent because the application is not marked incomplete.';
    } catch { /* Keep the saved AI-review confirmation clear if WhatsApp is unavailable. */ }
    message.textContent = `Desk 1 AI review saved. Verify each source and observation before transferring.${followupMessage}`;
    button.textContent = 'Refresh AI review';
  } catch (error) {
    message.textContent = error.message;
    message.classList.add('save-error');
  } finally {
    button.disabled = false;
  }
}

function collectDesk1Verification() {
  const root = document.querySelector('#credit-assessment-fields');
  const result = {};
  for (const section of DESK1_FORM_SECTIONS) for (const field of section.fields) {
    if (field.type === 'checks') result[field.key] = [...root.querySelectorAll(`input[name="${field.key}"]:checked`)].map(input => input.value);
    else { const value = root.querySelector(`[name="${field.key}"]`)?.value?.trim() || ''; result[field.key] = field.type === 'number' && value ? Number(value) : (value || null); }
  }
  return result;
}

function hasDesk1VerificationContent(report) {
  return Object.entries(report).some(([,value]) => Array.isArray(value) ? value.length > 0 : value !== null && value !== '');
}

let desk1DraftTimer = null;
let desk1DraftSaveInProgress = false;
let desk1DraftSaveQueued = false;
function scheduleDesk1VerificationSave() {
  if (!selectedApplication || !['desk1','admin'].includes(staffRole) || selectedApplication.workflow_stage !== 'desk1_intake') return;
  const status = document.querySelector('#desk1-verification-save-status');
  if (status) { status.textContent = 'Saving Desk 1 report…'; status.classList.remove('save-error'); }
  window.clearTimeout(desk1DraftTimer);
  desk1DraftTimer = window.setTimeout(() => { void saveDesk1VerificationDraft(); },500);
}

async function saveDesk1VerificationDraft() {
  if (!selectedApplication || !['desk1','admin'].includes(staffRole) || selectedApplication.workflow_stage !== 'desk1_intake') return;
  const report = collectDesk1Verification();
  if (!hasDesk1VerificationContent(report)) return;
  if (desk1DraftSaveInProgress) { desk1DraftSaveQueued = true; return; }
  desk1DraftSaveInProgress = true;
  try {
    const response = await fetch(`${URL}/rest/v1/rpc/save_desk1_verification_draft`,{method:'POST',headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},body:JSON.stringify({p_application_id:selectedApplication.id,p_report:report})});
    const result = await response.json().catch(()=>({}));
    if (!response.ok) throw new Error(result.message || 'Could not save the Desk 1 report. Apply the Desk 1 verification migration in Supabase.');
    const saved = {...(selectedApplication.desk1_verification_report || {}),...report,_draft_saved_at:new Date().toISOString(),_draft_saved_by:currentUserId};
    selectedApplication.desk1_verification_report = saved;
    const row = applicationRows.find(item=>item.id===selectedApplication.id); if (row) row.desk1_verification_report = saved;
    const status = document.querySelector('#desk1-verification-save-status');
    if (status) { status.textContent = 'Desk 1 report saved securely. You can return to it later.'; status.classList.remove('save-error'); }
  } catch (error) {
    const status = document.querySelector('#desk1-verification-save-status');
    if (status) { status.textContent = error.message; status.classList.add('save-error'); }
  } finally {
    desk1DraftSaveInProgress = false;
    if (desk1DraftSaveQueued) { desk1DraftSaveQueued = false; void saveDesk1VerificationDraft(); }
  }
}

async function flushDesk1VerificationDraft() {
  window.clearTimeout(desk1DraftTimer);
  if (selectedApplication?.workflow_stage === 'desk1_intake' && ['desk1','admin'].includes(staffRole)) {
    await saveDesk1VerificationDraft();
    while (desk1DraftSaveInProgress || desk1DraftSaveQueued) await new Promise(resolve=>window.setTimeout(resolve,40));
  }
}

async function confirmDesk1AiReviewForHandoff() {
  const aiReview = selectedApplication?.desk1_verification_report?.ai_review;
  if (!aiReview) return;
  const query = new URLSearchParams({select:'desk1_verification_report',id:`eq.${selectedApplication.id}`,limit:'1'});
  const response = await fetch(`${URL}/rest/v1/loan_applications?${query}`,{headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`}});
  if (!response.ok) throw new Error('Could not verify the Desk 1 AI review draft was saved. Refresh the application and retry the Desk 2 transfer.');
  const [saved] = await response.json();
  const savedReview = saved?.desk1_verification_report?.ai_review;
  if (!savedReview || savedReview.generated_at !== aiReview.generated_at) {
    throw new Error('The Desk 1 AI review draft is not confirmed in the application record yet. Retry the transfer so Desk 2 receives the saved review.');
  }
  selectedApplication.desk1_verification_report = saved.desk1_verification_report;
}

function collectDesk2Assessment() {
  const root = document.querySelector('#credit-assessment-fields');
  const result = {};
  for (const section of DESK2_FORM_SECTIONS) for (const field of section.fields) {
    if (field.type === 'checks') result[field.key] = [...root.querySelectorAll(`input[name="${field.key}"]:checked`)].map(input => input.value);
    else {
      const value = root.querySelector(`[name="${field.key}"]`)?.value?.trim() || '';
      result[field.key] = ['currency','number'].includes(field.type) && value ? Number(value) : (value || null);
    }
  }
  return result;
}

function hasDesk2AssessmentContent(report) {
  return Object.entries(report).some(([,value]) => Array.isArray(value) ? value.length > 0 : value !== null && value !== '');
}

let desk2DraftTimer = null;
let desk2DraftSaveInProgress = false;
let desk2DraftSaveQueued = false;
function scheduleDesk2AssessmentSave() {
  if (!selectedApplication || !['desk2','admin'].includes(staffRole) || selectedApplication.workflow_stage !== 'desk2_review') return;
  const status = document.querySelector('#desk2-assessment-save-status');
  if (status) { status.textContent = 'Saving your Desk 2 draft…'; status.classList.remove('save-error'); }
  window.clearTimeout(desk2DraftTimer);
  desk2DraftTimer = window.setTimeout(() => { void saveDesk2AssessmentDraft(); },500);
}

async function saveDesk2AssessmentDraft({keepalive = false} = {}) {
  if (!selectedApplication || !['desk2','admin'].includes(staffRole) || selectedApplication.workflow_stage !== 'desk2_review') return;
  const report = collectDesk2Assessment();
  if (!hasDesk2AssessmentContent(report)) return;
  if (desk2DraftSaveInProgress) { desk2DraftSaveQueued = true; return; }
  desk2DraftSaveInProgress = true;
  try {
    const response = await fetch(`${URL}/rest/v1/rpc/save_desk2_assessment_draft`, {
      method:'POST', keepalive, headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},
      body:JSON.stringify({p_application_id:selectedApplication.id,p_report:report})
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || 'The draft could not be saved. Apply the Desk 2 draft migration in Supabase.');
    const saved = {...(selectedApplication.desk2_assessment || {}),...report,_draft_saved_at:new Date().toISOString(),_draft_saved_by:currentUserId};
    selectedApplication.desk2_assessment = saved;
    const row = applicationRows.find(item => item.id === selectedApplication.id);
    if (row) row.desk2_assessment = saved;
    const status = document.querySelector('#desk2-assessment-save-status');
    if (status) { status.textContent = 'Draft saved securely. You can sign out and resume later.'; status.classList.remove('save-error'); }
  } catch (error) {
    const status = document.querySelector('#desk2-assessment-save-status');
    if (status) { status.textContent = error.message; status.classList.add('save-error'); }
  } finally {
    desk2DraftSaveInProgress = false;
    if (desk2DraftSaveQueued) { desk2DraftSaveQueued = false; void saveDesk2AssessmentDraft({keepalive}); }
  }
}

async function flushDesk2AssessmentDraft() {
  window.clearTimeout(desk2DraftTimer);
  if (selectedApplication?.workflow_stage === 'desk2_review' && ['desk2','admin'].includes(staffRole)) {
    await saveDesk2AssessmentDraft();
    while (desk2DraftSaveInProgress || desk2DraftSaveQueued) await new Promise(resolve => window.setTimeout(resolve,40));
  }
}

function collectCreditAssessment() {
  const root = document.querySelector('#credit-assessment-fields');
  const report = {};
  for (const field of CREDIT_ASSESSMENT_SECTIONS.flatMap(section => section.fields)) {
    if (field.type === 'checks') {
      report[field.key] = [...root.querySelectorAll(`input[name="${field.key}"]:checked`)].map(input => input.value);
    } else {
      const input = root.querySelector(`[name="${field.key}"]`);
      const value = input?.value?.trim() || '';
      report[field.key] = value && ['currency','number','score'].includes(field.type) ? Number(value) : (value || null);
    }
  }
  return report;
}

function formatCreditAssessment(report) {
  if (!report || typeof report !== 'object') return report ?? '';
  const lines = [];
  for (const section of DESK2_FORM_SECTIONS) {
    const entries = section.fields.filter(field => report[field.key] !== null && report[field.key] !== undefined && report[field.key] !== '' && (!Array.isArray(report[field.key]) || report[field.key].length))
      .map(field => `${field.label}: ${field.type === 'currency' ? assessmentDisplayValue(field,report[field.key]) : Array.isArray(report[field.key]) ? report[field.key].join(', ') : report[field.key]}`);
    if (entries.length) lines.push(section.title, ...entries, '');
  }
  if (report._draft_saved_at) lines.unshift(`Draft autosaved ${dateTimeLabel(report._draft_saved_at)}`);
  if (report._submitted_at) lines.unshift(`Desk 2 assessment sent to Admin ${dateTimeLabel(report._submitted_at)}`);
  return lines.join('\n').trim();
}

function formatDesk1VerificationReport(report) {
  if (!report || typeof report !== 'object') return report ?? '';
  const lines = [];
  for (const section of DESK1_FORM_SECTIONS) {
    const entries = section.fields
      .filter(field => report[field.key] !== null && report[field.key] !== undefined && report[field.key] !== '' && (!Array.isArray(report[field.key]) || report[field.key].length))
      .map(field => `${field.label}: ${Array.isArray(report[field.key]) ? report[field.key].join(', ') : report[field.key]}`);
    if (entries.length) lines.push(section.title, ...entries, '');
  }
  if (report._draft_saved_at) lines.unshift(`Draft autosaved ${dateTimeLabel(report._draft_saved_at)}`);
  if (report._submitted_at) lines.unshift(`Desk 1 report handed to Desk 2 ${dateTimeLabel(report._submitted_at)}`);
  if (report.ai_review?.report_text) {
    const aiData = getDesk1AiReviewData(report.ai_review);
    lines.push('AI-assisted evidence review — staff verification required');
    if (aiData) {
      const risk = aiData.risk_assessment;
      if (risk) {
        lines.push('AI-assisted preliminary risk indicator — not a statistical Z-score or validated credit model');
        lines.push(`Score: ${Number.isInteger(risk.score) ? `${risk.score}/100` : 'Insufficient data'} · Level: ${risk.level || 'insufficient_data'} · Confidence: ${risk.confidence || 'low'}`);
        if (risk.summary) lines.push(`Summary: ${risk.summary}`);
        for (const factor of risk.factors || []) lines.push(`${factor.factor || 'Factor'} (${factor.direction || 'unknown'}): ${factor.evidence || ''}`);
        if (risk.missing_information?.length) lines.push(`Information not available: ${risk.missing_information.join('; ')}`);
      }
      lines.push('Document observations');
      for (const item of aiData.document_observations || []) lines.push(`${item.document || 'Document'}: ${item.observation || ''}${item.needs_human_check ? ' · Staff verification required' : ''}`);
      lines.push('Public-source findings');
      for (const item of aiData.findings || []) lines.push(`${item.source_type || 'Record'}: ${item.summary || ''}${item.date ? ` · ${item.date}` : ''}${item.identity_evidence ? ` · Identity match: ${item.identity_evidence}` : ''}${item.url ? ` · ${item.url}` : ''}`);
      if (!(aiData.findings || []).length) lines.push('No relevant public-source findings were verified in the search.');
      if (aiData.limitations) lines.push(`Limitations: ${aiData.limitations}`);
    } else lines.push(report.ai_review.report_text);
    if (Array.isArray(report.ai_review.citations) && report.ai_review.citations.length) lines.push('Sources to verify:',...report.ai_review.citations.map(source=>`${source.title || source.url}: ${source.url}`));
    if (Array.isArray(report.ai_review.documents_reviewed) && report.ai_review.documents_reviewed.length) lines.push(`Files reviewed: ${report.ai_review.documents_reviewed.join(', ')}`);
    lines.push(`AI review generated: ${dateTimeLabel(report.ai_review.generated_at)}`);
  }
  return lines.join('\n').trim();
}

function assessmentDisplayValue(field, value) {
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'None selected';
  if (value === null || value === undefined || value === '') return 'Not recorded';
  if (field.type === 'currency') return `JMD $${Number(value).toLocaleString('en-JM')}`;
  return String(value);
}

function appendCreditAssessmentPrint(sheet, row, report, isDraft = false) {
  const heading = document.createElement('section'); heading.className = 'print-section print-assessment';
  const title = document.createElement('h2'); title.textContent = `Desk 2 · Credit risk and fraud assessment${isDraft ? ' · Draft' : ''}`; heading.append(title);
  const summary = document.createElement('dl'); summary.className = 'print-assessment-summary';
  for (const [label, value] of [
    ['Applicant', `${row.first_name || ''} ${row.middle_name || ''} ${row.last_name || ''}`.replace(/\s+/g, ' ').trim()],
    ['Application reference', String(row.id || '').slice(0, 8).toUpperCase()],
    ['Date submitted', dateTimeLabel(row.created_at)],
    ['Amount requested', `JMD $${Number(row.loan_amount || 0).toLocaleString('en-JM')}`]
  ]) {
    const item = document.createElement('div'); const term = document.createElement('dt'); term.textContent = label;
    const detail = document.createElement('dd'); detail.textContent = value; item.append(term, detail); summary.append(item);
  }
  heading.append(summary); sheet.append(heading);
  for (const sectionData of CREDIT_ASSESSMENT_SECTIONS) {
    const section = document.createElement('section'); section.className = 'print-section print-assessment-section';
    const sectionTitle = document.createElement('h2'); sectionTitle.textContent = sectionData.title; section.append(sectionTitle);
    const grid = document.createElement('dl');
    for (const field of sectionData.fields) {
      const item = document.createElement('div'); const term = document.createElement('dt'); term.textContent = field.label;
      const detail = document.createElement('dd'); detail.textContent = assessmentDisplayValue(field, report?.[field.key]);
      item.append(term, detail); grid.append(item);
    }
    section.append(grid); sheet.append(section);
  }
}

function showError(message) {
  if (dashboard && !dashboard.hidden) {
    let feedback = document.querySelector('#dashboard-feedback');
    if (!feedback) {
      feedback = document.createElement('div');
      feedback.id = 'dashboard-feedback';
      feedback.className = 'dashboard-feedback';
      feedback.setAttribute('role', 'alert');
      document.body.append(feedback);
    }
    feedback.textContent = message;
    feedback.hidden = false;
    window.clearTimeout(feedbackTimer);
    feedbackTimer = window.setTimeout(() => { feedback.hidden = true; }, 12000);
    return;
  }
  if (!errorBox) { console.error(message); return; }
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function configureDesk1Navigation() {
  const nav = document.querySelector('#sidebar-nav');
  if (!nav) return;
  originalSidebarChildren.forEach(child => nav.append(child));
  const deskCaption = [...nav.querySelectorAll('.nav-caption')].find(item => item.textContent.trim() === 'DESKS');
  const applicationsCaption = [...nav.querySelectorAll('.nav-caption')].find(item => item.textContent.trim() === 'APPLICATIONS');
  const deskButton = nav.querySelector('[data-page="desk"][data-desk="desk1"]');
  if (staffRole === 'desk1') {
    if (deskCaption && applicationsCaption && deskButton) {
      deskCaption.textContent = 'MY DESK';
      nav.insertBefore(deskCaption, applicationsCaption);
      nav.insertBefore(deskButton, applicationsCaption);
      const deskLabel = deskButton.querySelector('span');
      if (deskLabel) deskLabel.textContent = 'My Desk';
    }
    const allApplications = nav.querySelector('[data-page="applications"]:not([data-status]):not([data-source]):not([data-stage])');
    const statusButtons = [
      nav.querySelector('[data-page="applications"][data-status="processing"]'),
      nav.querySelector('[data-page="applications"][data-status="incomplete"]'),
      nav.querySelector('[data-page="applications"][data-status="cancelled"]'),
      nav.querySelector('[data-page="applications"][data-status="rejected"]'),
      nav.querySelector('[data-page="applications"][data-status="fraud"]'),
      nav.querySelector('[data-page="applications"][data-stage="desk2_review"]')
    ].filter(Boolean);
    let previous = allApplications;
    for (const button of statusButtons) { previous.after(button); previous = button; }
    const transferLabel = nav.querySelector('[data-page="applications"][data-stage="desk2_review"] span');
    if (transferLabel) transferLabel.textContent = 'Transferred to Desk 2';
    const cancelledLabel = nav.querySelector('[data-page="applications"][data-status="cancelled"] span');
    if (cancelledLabel) cancelledLabel.textContent = 'Canceled';
  } else {
    if (deskCaption) deskCaption.textContent = 'DESKS';
    if (deskButton?.querySelector('span')) deskButton.querySelector('span').textContent = 'Desk 1';
    const cancelledLabel = nav.querySelector('[data-page="applications"][data-status="cancelled"] span');
    if (cancelledLabel) cancelledLabel.textContent = 'Cancelled';
  }
  const statusFilter = document.querySelector('#status-filter');
  if (staffRole === 'desk1') {
    statusFilter.replaceChildren(
      new Option('All statuses', 'all'), new Option('Processing', 'processing'), new Option('Incomplete', 'incomplete'),
      new Option('Canceled', 'cancelled'), new Option('Rejected', 'rejected'), new Option('Fraud', 'fraud'),
      new Option('Transferred to Desk 2', 'transferred_to_desk2')
    );
  } else {
    statusFilter.replaceChildren(...defaultStatusFilterOptions.map(option => new Option(option.textContent, option.value, option.defaultSelected, option.selected)));
  }
}

function setSignedIn(signedIn) {
  loginPanel.hidden = signedIn;
  dashboard.hidden = !signedIn;
  signout.hidden = !signedIn;
  document.body.classList.toggle('admin-signed-in', signedIn);
  configureDesk1Navigation();
  const approvedSummary = document.querySelector('[data-summary-role="approved"]');
  const incompleteSummary = document.querySelector('[data-summary-role="incomplete"]');
  if (approvedSummary) approvedSummary.hidden = staffRole === 'desk1';
  if (incompleteSummary) incompleteSummary.hidden = staffRole !== 'desk1';
  if (signedIn) setSidebarCollapsed(localStorage.getItem('kemlan_sidebar_collapsed') === 'true');
  document.querySelectorAll('[data-admin-only]').forEach(element => { element.hidden = !signedIn || !isAdminWorkspace || staffRole !== 'admin'; });
  const chip = document.querySelector('.staff-chip');
  if (chip) { chip.querySelector('strong').textContent = staffRole === 'admin' ? 'Administrator' : (staffLane || `Desk ${String(staffRole || '').slice(-1)}`); chip.querySelector('small').textContent = 'Authorized access'; }
  const sidebarRole = document.querySelector('#sidebar-role-title');
  if (sidebarRole) sidebarRole.textContent = staffRole === 'admin' ? 'Admin' : `${staffLane || `Desk ${String(staffRole || '').slice(-1)}`} workspace`;
  const topbarEyebrow = document.querySelector('.dashboard-topbar .eyebrow');
  if (topbarEyebrow) topbarEyebrow.textContent = isAdminWorkspace ? 'KEMLAN FINANCING · ADMIN' : `KEMLAN FINANCING · ${staffLane || `DESK ${String(staffRole || '').slice(-1)}`}`;
  document.querySelector('.dashboard-title-role')?.remove();
  document.querySelectorAll('.sidebar-nav [data-page]').forEach(button => {
    const page = button.dataset.page;
    const desk1IncompletePage = staffRole === 'desk1' && page === 'applications' && button.dataset.status === 'incomplete';
    const desk1OnlyPage = staffRole === 'desk1' && button.hasAttribute('data-desk1-only');
    const sharedStatusPage = page === 'applications' && (CLOSED_APPLICATION_STATUSES.has(button.dataset.status) || button.dataset.status === 'deleted');
    const hiddenForDesk1 = staffRole === 'desk1' && button.hasAttribute('data-hide-desk1');
    const desk1OnlyForOtherRole = button.hasAttribute('data-desk1-only') && staffRole !== 'desk1';
    button.hidden = !signedIn || hiddenForDesk1 || desk1OnlyForOtherRole || (!isAdminWorkspace && page !== 'dashboard' && !(page === 'desk' && button.dataset.desk === staffRole) && !desk1IncompletePage && !desk1OnlyPage && !sharedStatusPage);
  });
  const desk1OnlyPanels = ['#status-overview-card','#quick-actions-card'];
  for (const selector of desk1OnlyPanels) {
    const panel = document.querySelector(selector);
    if (panel) panel.hidden = signedIn && staffRole === 'desk1';
  }
  document.querySelectorAll('.sidebar-nav .nav-caption').forEach(caption => {
    const captionText = caption.textContent.trim();
    caption.hidden = signedIn && !isAdminWorkspace && !['MAIN','APPLICATIONS','DESKS','MY DESK'].includes(captionText);
  });
  const reviewProcessing = document.querySelector('#review-pending');
  const viewCompleted = document.querySelector('#show-completed');
  if (reviewProcessing) reviewProcessing.hidden = !signedIn || staffRole === 'desk1';
  if (viewCompleted) viewCompleted.hidden = !signedIn || (staffRole !== 'desk1' && staffRole !== 'admin');
  if (signedIn && !notificationTimer) notificationTimer = window.setInterval(refreshDashboardData, 15000);
  if (!signedIn && notificationTimer) { window.clearInterval(notificationTimer); notificationTimer = null; }
  if (signedIn && !desk1SlaTimer) desk1SlaTimer = window.setInterval(refreshDesk1SlaStyles, 60000);
  if (!signedIn && desk1SlaTimer) { window.clearInterval(desk1SlaTimer); desk1SlaTimer = null; }
  if (signedIn) resetInactivityTimer();
  else {
    clearInactivityTimers();
    transferUnreadCount = 0;
    const badge = document.querySelector('#transfer-notifications-count');
    if (badge) { badge.textContent = '0'; badge.hidden = true; }
    document.querySelector('#transfer-notifications-toggle')?.setAttribute('aria-label', 'Desk transfer notifications');
  }
}
function dateLabel(date) { return new Intl.DateTimeFormat('en-JM', { dateStyle: 'medium' }).format(new Date(date)); }
function dateTimeLabel(date) { return new Intl.DateTimeFormat('en-JM', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(date)); }
const SLA_DAY_MS = 24 * 60 * 60 * 1000;
const SLA_HOUR_MS = 60 * 60 * 1000;
const SLA_OPEN_MS = 8.5 * SLA_HOUR_MS;
const SLA_CLOSE_MS = 16.5 * SLA_HOUR_MS;
function jamaicaWallTime(date) {
  const parts = new Intl.DateTimeFormat('en-US',{timeZone:'America/Jamaica',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(date);
  const value = Object.fromEntries(parts.map(part=>[part.type,part.value]));
  return Date.UTC(Number(value.year),Number(value.month)-1,Number(value.day),Number(value.hour),Number(value.minute),Number(value.second));
}
function businessHoursElapsed(startValue, endValue = Date.now()) {
  const start = new Date(startValue);
  const end = new Date(endValue);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return 0;
  const localStart = jamaicaWallTime(start);
  const localEnd = jamaicaWallTime(end);
  let elapsed = 0;
  for (let day = Math.floor(localStart / SLA_DAY_MS) * SLA_DAY_MS; day <= localEnd && elapsed < 48 * SLA_HOUR_MS; day += SLA_DAY_MS) {
    const weekday = new Date(day).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const overlapStart = Math.max(localStart,day + SLA_OPEN_MS);
    const overlapEnd = Math.min(localEnd,day + SLA_CLOSE_MS);
    if (overlapEnd > overlapStart) elapsed += overlapEnd - overlapStart;
  }
  return elapsed / SLA_HOUR_MS;
}
function refreshDesk1SlaStyles() {
  document.querySelectorAll('#applications-body tr[data-desk1-sla-start]').forEach(row=>{
    const hours = businessHoursElapsed(row.dataset.desk1SlaStart);
    if (hours < 24) {
      row.classList.remove('desk1-sla-overdue');
      row.classList.add('desk1-sla-new');
      row.style.setProperty('--sla-alpha',String(Math.max(0,0.16 * (1 - hours / 24))));
    } else {
      row.classList.remove('desk1-sla-new');
      row.classList.add('desk1-sla-overdue');
      row.style.setProperty('--sla-alpha',String(Math.min(0.34,0.12 + ((hours - 24) / 24) * 0.22)));
    }
  });
}
function safe(value) { const span = document.createElement('span'); span.textContent = value ?? ''; return span.innerHTML; }
function applicationSource(row) {
  if (row.application_source === 'qr' || row.application_source === 'website') return row.application_source;
  return 'unknown';
}

function renderNavbarNotifications(rows, summary = summarizeApplications(rows)) {
  const activeRows = rows.filter(row => !row.deleted_at && !CLOSED_APPLICATION_STATUSES.has(applicationStatus(row)));
  const counts = {
    overall: summary.total,
    desk1: activeRows.filter(row => isUnassignedDeskQueueItem(row, 'desk1')).length,
    desk2: activeRows.filter(row => isUnassignedDeskQueueItem(row, 'desk2')).length,
    desk3: rows.filter(row => !row.deleted_at && !['rejected','fraud','cancelled','disbursed'].includes(applicationStatus(row)) && (row.current_desk || row.assigned_desk) === 'desk3' && row.workflow_stage === 'desk3_agreement').length,
    adminReview: activeRows.filter(row => (row.current_desk || row.assigned_desk) === 'admin' && row.workflow_stage === 'admin_review').length
  };
  const staffQueueCount = staffRole === 'desk1' || staffRole === 'desk2' ? counts[staffRole] : staffRole === 'desk3' ? counts.desk3 : counts.overall;
  for (const badge of document.querySelectorAll('[data-notification]')) {
    const type = badge.dataset.notification;
    const visible = type === 'overall'
      ? Boolean(staffRole && (staffRole === 'admin' || ['desk1','desk2','desk3'].includes(staffRole)))
      : type === 'adminReview' && isAdminWorkspace && staffRole === 'admin';
    const count = type === 'overall' ? staffQueueCount : counts[type] || 0;
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.hidden = !visible || count === 0;
    badge.setAttribute('aria-label', type === 'overall' && staffRole === 'admin' ? `${count} total applications` : `${count} applications in your desk queue`);
  }
}

function setSidebarCollapsed(collapsed) {
  dashboard.classList.toggle('sidebar-collapsed',collapsed);
  if (!sidebarCollapseToggle) return;
  sidebarCollapseToggle.setAttribute('aria-expanded',String(!collapsed));
  sidebarCollapseToggle.setAttribute('aria-label',collapsed ? 'Expand navigation' : 'Collapse navigation');
  const icon = sidebarCollapseToggle.querySelector('[aria-hidden="true"]');
  if (icon) icon.textContent = collapsed ? '›' : '‹';
  const label = sidebarCollapseToggle.querySelector('.sidebar-toggle-label');
  if (label) label.textContent = collapsed ? 'Expand' : 'Collapse';
}
sidebarCollapseToggle?.addEventListener('click',() => {
  const collapsed = !dashboard.classList.contains('sidebar-collapsed');
  localStorage.setItem('kemlan_sidebar_collapsed',String(collapsed));
  setSidebarCollapsed(collapsed);
});

const adminSidebar = document.querySelector('.admin-sidebar');
const sidebarNav = document.querySelector('#sidebar-nav');
adminSidebar?.addEventListener('wheel', event => {
  if (window.matchMedia('(max-width: 820px)').matches || !sidebarNav) return;
  const targetIsNav = event.target instanceof Element && event.target.closest('#sidebar-nav');
  const maxScroll = sidebarNav.scrollHeight - sidebarNav.clientHeight;
  if (maxScroll <= 0) return;
  // The nav itself handles wheel input natively. Forward input from the logo,
  // workspace title, and other blank sidebar space into its independent list.
  if (!targetIsNav) {
    event.preventDefault();
    sidebarNav.scrollTop += event.deltaY;
  }
}, {passive:false});

function showTransferToast(item) {
  let toast = document.querySelector('#desk-transfer-toast');
  if (!toast) {
    toast = document.createElement('div'); toast.id = 'desk-transfer-toast'; toast.className = 'desk-transfer-toast'; toast.setAttribute('role','status');
    document.body.append(toast);
  }
  const applicant = applicationRows.find(row => row.id === item.application_id);
  const overdueAlert = /not claimed within 24 business hours|not completed or transferred within 3 business days/i.test(item.message || '');
  const claimConfirmation = /you claimed this application/i.test(item.message || '');
  toast.textContent = overdueAlert
    ? `${item.message} Open the bell to review this alert later.`
    : claimConfirmation
      ? `${applicant ? `${applicant.first_name} ${applicant.last_name}` : 'The application'} is now in My claimed applications. Open the bell to find it later.`
      : `${applicant ? `${applicant.first_name} ${applicant.last_name}` : 'An application'} was transferred to your desk. Open the bell to find it later.`;
  toast.classList.add('is-visible');
  window.clearTimeout(toast.dismissTimer);
  toast.dismissTimer = window.setTimeout(() => toast.classList.remove('is-visible'), 6500);
}

async function refreshTransferNotifications() {
  if (!accessToken || !staffRole || !currentUserId || document.visibilityState !== 'visible') return;
  try {
    await ensureFreshStaffToken();
    const query = new URLSearchParams({
      select:'id,application_id,target_role,target_user,message,created_at,read_at',
      or:`(target_role.eq.${staffRole},target_user.eq.${currentUserId})`,
      read_at:'is.null',
      order:'created_at.desc', limit:'1000'
    });
    let response = await fetch(`${URL}/rest/v1/application_notifications?${query}`, { cache:'no-store',headers:{ apikey:KEY, Authorization:`Bearer ${accessToken}` } });
    if (response.status === 401 && refreshToken) {
      await ensureFreshStaffToken(true);
      response = await fetch(`${URL}/rest/v1/application_notifications?${query}`, { cache:'no-store',headers:{ apikey:KEY, Authorization:`Bearer ${accessToken}` } });
    }
    if (!response.ok) {
      transferUnreadCount = 0;
      const badge = document.querySelector('#transfer-notifications-count');
      badge.textContent = '0';
      badge.hidden = true;
      document.querySelector('#transfer-notifications-toggle')?.setAttribute('aria-label', 'No unread desk notifications');
      const list = document.querySelector('#transfer-notifications-list');
      const message = document.createElement('p'); message.className = 'transfer-notifications-empty';
      message.textContent = response.status === 401
        ? 'Your staff session expired. Sign in again to reload notifications.'
        : `Notifications could not be loaded (Supabase ${response.status}). Check staff access and the latest desk notifications migration.`;
      list?.replaceChildren(message);
      console.warn('Notification fetch failed:',response.status,await response.text().catch(()=>''));
      return;
    }
    const items = await response.json();
    if (!notificationSnapshotReady) {
      items.forEach(item => seenTransferNotificationIds.add(item.id));
      notificationSnapshotReady = true;
    } else {
      const incoming = items.find(item => !seenTransferNotificationIds.has(item.id) && !item.read_at);
      if (incoming) showTransferToast(incoming);
      items.forEach(item => seenTransferNotificationIds.add(item.id));
    }
    transferNotifications = items;
    const unreadItems = items.filter(item => !item.read_at);
    const unread = unreadItems.length;
    transferUnreadCount = unread;
    const badge = document.querySelector('#transfer-notifications-count');
    badge.textContent = String(unread);
    badge.hidden = unread === 0;
    document.querySelector('#transfer-notifications-toggle')?.setAttribute('aria-label', `${unread} unread desk notifications`);
    const list = document.querySelector('#transfer-notifications-list');
    list.replaceChildren();
    if (!unreadItems.length) {
      const empty = document.createElement('p'); empty.className = 'transfer-notifications-empty'; empty.textContent = 'No unread notifications.'; list.append(empty); return;
    }
    for (const item of unreadItems) {
      const card = document.createElement('article'); card.className = 'transfer-notification-card';
      const button = document.createElement('button'); button.type = 'button'; button.className = 'transfer-notification-item is-unread';
      const title = document.createElement('strong');
      const applicant = applicationRows.find(row => row.id === item.application_id);
      title.textContent = applicant ? `${applicant.first_name} ${applicant.last_name}` : 'Application transferred';
      const message = document.createElement('span'); message.textContent = item.message || 'A new application was transferred to your desk.';
      const time = document.createElement('small'); time.textContent = dateTimeLabel(item.created_at);
      button.append(title,message,time);
      button.addEventListener('click', async () => {
        document.querySelector('#transfer-notifications-panel').hidden = true;
        document.querySelector('#transfer-notifications-toggle').setAttribute('aria-expanded','false');
        await loadApplications();
        const row = applicationRows.find(application => application.id === item.application_id);
        if (row) {
          if (staffRole !== 'admin' && row.assigned_to === currentUserId) setAdminPage('desk',{desk:staffRole});
          showDetails(row);
        }
      });
      const readLabel = document.createElement('label'); readLabel.className = 'notification-mark-read';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.setAttribute('aria-label','Mark notification as read');
      const readText = document.createElement('span'); readText.textContent = 'Mark as read';
      checkbox.addEventListener('change', async () => {
        if (!checkbox.checked) return;
        checkbox.disabled = true;
        const readAt = new Date().toISOString();
        try {
          const readResponse = await fetch(`${URL}/rest/v1/application_notifications?id=eq.${encodeURIComponent(item.id)}`, {
            method:'PATCH',
            headers:{ apikey:KEY, Authorization:`Bearer ${accessToken}`, 'Content-Type':'application/json', Prefer:'return=minimal' },
            body:JSON.stringify({ read_at:readAt })
          });
          if (!readResponse.ok) throw new Error('Could not mark this notification as read. Please try again.');
          item.read_at = readAt;
          const nextUnread = Math.max(0, transferUnreadCount - 1);
          transferUnreadCount = nextUnread;
          const count = document.querySelector('#transfer-notifications-count');
          count.textContent = String(nextUnread);
          count.hidden = nextUnread === 0;
          document.querySelector('#transfer-notifications-toggle')?.setAttribute('aria-label', `${nextUnread} unread desk notifications`);
          card.remove();
          if (!document.querySelector('#transfer-notifications-list .transfer-notification-card')) {
            const empty = document.createElement('p'); empty.className = 'transfer-notifications-empty'; empty.textContent = 'No unread notifications.'; list.replaceChildren(empty);
          }
        } catch (error) {
          checkbox.checked = false;
          checkbox.disabled = false;
          showError(error.message || 'Could not mark this notification as read.');
        }
      });
      readLabel.append(checkbox,readText);
      card.append(button,readLabel);
      list.append(card);
    }
  } catch (error) {
    transferUnreadCount = 0;
    const badge = document.querySelector('#transfer-notifications-count');
    if (badge) { badge.textContent = '0'; badge.hidden = true; }
    document.querySelector('#transfer-notifications-toggle')?.setAttribute('aria-label', 'No unread desk notifications');
    const list = document.querySelector('#transfer-notifications-list');
    if (list) { const message = document.createElement('p'); message.className = 'transfer-notifications-empty'; message.textContent = error.message || 'Notifications could not be reached. Check your connection and refresh.'; list.replaceChildren(message); }
    console.warn('Notification refresh failed:',error);
  }
}

async function refreshNavbarNotifications() {
  if (!accessToken || document.visibilityState !== 'visible') return;
  try {
    const response = await fetch(`${URL}/rest/v1/loan_applications?select=current_desk,assigned_desk,workflow_stage,status,deleted_at&order=created_at.desc&limit=1000`, {
      headers: { apikey: KEY, Authorization: `Bearer ${accessToken}` }
    });
    if (response.ok) renderNavbarNotifications(await response.json());
  } catch { /* Keep the last badge counts if a background refresh briefly fails. */ }
}

async function refreshDashboardData() {
  if (!accessToken || document.visibilityState !== 'visible') return;
  if (dashboardRefreshInProgress) return;
  dashboardRefreshInProgress = true;
  try {
    await Promise.all([loadApplications(), refreshTransferNotifications()]);
  }
  catch (error) { console.warn('Dashboard background refresh failed:', error); showError(error.message || 'Dashboard updates could not be loaded.'); }
  finally { dashboardRefreshInProgress = false; }
}

function isUnassignedDeskQueueItem(row, role = staffRole) {
  const stageByRole = {desk1:'desk1_intake',desk2:'desk2_review'};
  return !row.deleted_at
    && shouldShowOnMainDashboard(row)
    && (row.current_desk || row.assigned_desk || 'desk1') === role
    && applicationWorkflowStage(row) === stageByRole[role]
    && !row.assigned_to;
}

async function claimDeskApplication(row, button) {
  if (!row || !button) return;
  button.disabled = true;
  button.textContent = 'Claiming…';
  let rpcError = null;
  try {
    const response = await fetch(`${URL}/rest/v1/rpc/claim_application`, {
      method:'POST',
      headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},
      body:JSON.stringify({p_application_id:row.id})
    });
    const result = await response.json().catch(()=>({}));
    if (!response.ok) rpcError = result.message || 'The claim request did not finish. Checking the saved owner before allowing a retry.';
  } catch (error) { rpcError = error.message || 'The claim request lost its connection. Checking the saved owner before allowing a retry.'; }
  let ownership;
  try {
    const ownerQuery = new URLSearchParams({select:'id,assigned_to,current_desk,assigned_desk,workflow_stage,claimed_at',id:`eq.${row.id}`,limit:'1'});
    const ownerResponse = await fetch(`${URL}/rest/v1/loan_applications?${ownerQuery}`, {cache:'no-store',headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`}});
    if (!ownerResponse.ok) throw new Error('Could not verify the saved application owner. Refresh before trying to claim it again.');
    ownership = (await ownerResponse.json())[0];
    if (!ownership) throw new Error('The application is no longer available in your desk queue. Refresh the dashboard.');
  } catch (error) {
    button.textContent = 'Claim status unverified';
    showError(error.message || 'The claim status could not be verified. Refresh before retrying.');
    return;
  }
  if (ownership.assigned_to !== currentUserId || (ownership.current_desk || ownership.assigned_desk) !== staffRole) {
    try { await loadApplications(); } catch { /* The next manual refresh can recover the queue. */ }
    window.alert(rpcError || 'This application was claimed by another desk employee. The queue has been refreshed.');
    return;
  }
  const updated = { ...row, ...ownership };
  try {
    await loadApplications();
    await refreshTransferNotifications();
    Object.assign(updated, applicationRows.find(item=>item.id === row.id) || {});
    if (['desk1','desk2','desk3'].includes(staffRole)) {
      setAdminPage('desk',{desk:staffRole});
      if (detailsModal.open) detailsModal.close();
    }
    if (applicationStatus(updated) === 'processing' && applicationStatus(row) !== 'processing') {
      await sendAutomaticStatusEmailIfNeeded(updated.id,'processing');
    }
  } catch (error) { showError(`The application was claimed by your account, but its list could not reload. Use Refresh to load it. ${error.message || ''}`); }
}

async function loadApplications() {
  await ensureFreshStaffToken();
  const applicationsUrl = `${URL}/rest/v1/loan_applications?select=*&order=created_at.desc&limit=1000`;
  const fetchApplications = () => fetch(applicationsUrl, {
    cache:'no-store',headers: { apikey: KEY, Authorization: `Bearer ${accessToken}` }
  });
  let response = await fetchApplications();
  if (response.status === 401 && refreshToken) {
    await ensureFreshStaffToken(true);
    response = await fetchApplications();
  }
  if (!response.ok) throw new Error(response.status === 401
    ? 'Your staff session expired. Sign in again to reload applications.'
    : response.status === 403 ? 'Your account does not have permission to view applications.' : 'Could not load applications. Please try again.');
  const applications = await response.json();
  closedApplicationDeskOwners = new Map();
  if (staffRole === 'admin') {
    try {
      const historyQuery = new URLSearchParams({
        select: 'application_id,changed_by,changed_by_email,changed_by_role,changed_at',
        changed_by_role: 'in.(desk1,desk2,desk3)',
        order: 'changed_at.desc',
        limit: '5000'
      });
      const historyResponse = await fetch(`${URL}/rest/v1/application_status_history?${historyQuery}`, {
        cache: 'no-store', headers: { apikey: KEY, Authorization: `Bearer ${accessToken}` }
      });
      if (historyResponse.ok) {
        const history = await historyResponse.json();
        // Status changes retain the staff actor even though the workflow RPC
        // clears assigned_to when a file is closed. Use the latest desk actor
        // as the owner shown on closed application records.
        for (const item of history) {
          if (!closedApplicationDeskOwners.has(item.application_id)) closedApplicationDeskOwners.set(item.application_id, item);
        }
      }
    } catch (error) {
      console.warn('Could not load historical desk owners:', error);
    }
  }
  // Fetch the signed-in employee’s claimed files explicitly as well. This is
  // resilient to older desk routing labels and the matching RLS policy grants
  // each staff member access only to their own assigned rows.
  if (staffRole !== 'admin' && currentUserId) {
    let ownResponse = await fetch(`${URL}/rest/v1/rpc/list_my_assigned_applications`, {
      method:'POST',cache:'no-store',headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},body:'{}'
    });
    let ownApplications = ownResponse.ok ? await ownResponse.json() : null;
    if (!ownResponse.ok) {
      // Keep the personal desk usable during an RPC/schema-cache rollout when
      // the employee row policy is already installed.
      const fallbackQuery = new URLSearchParams({
        select:'*',assigned_to:`eq.${currentUserId}`,deleted_at:'is.null',order:'created_at.desc',limit:'1000'
      });
      const fallbackResponse = await fetch(`${URL}/rest/v1/loan_applications?${fallbackQuery}`, {
        cache:'no-store',headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`}
      });
      if (fallbackResponse.ok) {
        ownApplications = await fallbackResponse.json();
        claimedApplicationsLoadError = '';
      } else {
        claimedApplicationsLoadError = ownResponse.status === 401 || fallbackResponse.status === 401
          ? 'Your staff session expired. Sign in again to reload claimed applications.'
          : `Could not load your claimed applications (Supabase ${ownResponse.status}/${fallbackResponse.status}). Apply the latest claimed-application Supabase migration and refresh.`;
        console.warn(claimedApplicationsLoadError, await ownResponse.text().catch(()=>''), await fallbackResponse.text().catch(()=>''));
      }
    }
    if (ownApplications) {
      const byId = new Map(applications.map(row=>[row.id,row]));
      ownApplications.forEach(row=>byId.set(row.id,row));
      applications.splice(0,applications.length,...byId.values());
      applications.sort((a,b)=>new Date(b.created_at)-new Date(a.created_at));
      claimedApplicationsLoadError = '';
    }
  }
  applicationRows = applications;
  const summary = summarizeApplications(applications);
  renderNavbarNotifications(applications, summary);
  const isDeskRole = ['desk1','desk2','desk3'].includes(staffRole);
  const deskActiveCount = staffRole === 'desk3'
    ? applications.filter(row => !row.deleted_at && !['rejected','fraud','cancelled','disbursed'].includes(applicationStatus(row)) && (row.current_desk || row.assigned_desk) === 'desk3' && row.workflow_stage === 'desk3_agreement').length
    : applications.filter(row=>isUnassignedDeskQueueItem(row,staffRole)).length;
  document.querySelector('#total-count').textContent = String(isDeskRole ? deskActiveCount : summary.active);
  document.querySelector('#total-count').closest('.stat-card').querySelector('span').textContent = isDeskRole ? `DESK ${staffRole.slice(-1)} QUEUE` : 'ACTIVE APPLICATIONS';
  const desk1Rows = applications.filter(row => !row.deleted_at && (row.current_desk || row.assigned_desk || 'desk1') === 'desk1');
  document.querySelector('#pending-count').textContent = staffRole === 'desk1'
    ? desk1Rows.filter(row => applicationStatus(row) === 'processing').length
    : summary.counts.processing;
  const approvedCount = document.querySelector('#approved-count');
  const incompleteCount = document.querySelector('#incomplete-count');
  if (approvedCount) approvedCount.textContent = summary.counts.approved;
  if (incompleteCount) incompleteCount.textContent = desk1Rows.filter(row => applicationStatus(row) === 'incomplete').length;
  const breakdownIds = { completed: 'completed', incomplete: 'incomplete', pending: 'processing', approved: 'approved', rejected: 'rejected', fraud: 'fraud', cancelled: 'cancelled', disbursed: 'disbursed' };
  for (const [key, status] of Object.entries(breakdownIds)) {
    const count = summary.counts[status];
    document.querySelector(`#breakdown-${key}-count`).textContent = count;
    document.querySelector(`#breakdown-${key}-bar`).style.width = `${summary.total ? (count / summary.total) * 100 : 0}%`;
  }
  document.querySelector('#qr-overview-count').textContent = summary.qrTotal;
  renderFinancials(summary);
  if (staffRole === 'admin') {
    try { await loadActivity(); }
    catch (error) {
      const activityList = document.querySelector('#activity-list');
      if (activityList) activityList.textContent = error.message;
      console.warn('Could not refresh staff activity:', error);
    }
  }
  const body = document.querySelector('#applications-body');
  body.replaceChildren();
  document.querySelector('#empty-state').hidden = applications.length > 0;
  for (const row of applications) {
    const tr = document.createElement('tr');
    const status = row.deleted_at ? 'deleted' : applicationStatus(row);
    const source = applicationSource(row);
    tr.dataset.status = status;
    tr.dataset.deleted = String(Boolean(row.deleted_at));
    tr.dataset.source = source;
    tr.dataset.desk = row.current_desk || row.assigned_desk || 'desk1';
    tr.dataset.assignedDesk = row.assigned_desk || row.current_desk || 'desk1';
    tr.dataset.assignedTo = row.assigned_to || '';
    tr.dataset.claimedAt = row.claimed_at || ((row.current_desk || row.assigned_desk || 'desk1') === 'desk1' ? row.desk1_claimed_at : '') || '';
    tr.dataset.submittedAt = row.created_at || '';
    const workflowStage = applicationWorkflowStage(row);
    tr.dataset.workflowStage = workflowStage;
    if (tr.dataset.desk === 'desk1' && workflowStage === 'desk1_intake' && shouldShowOnMainDashboard(row)) {
      tr.dataset.desk1SlaStart = row.assigned_to ? (row.desk1_claimed_at || row.created_at) : row.created_at;
    }
    tr.dataset.submitted = localDateKey(row.created_at);
    const reference = String(row.id || '').slice(0, 8).toUpperCase();
    const deskQueueItem = isUnassignedDeskQueueItem(row);
    const actions = staffRole === 'admin' && !row.deleted_at ? `<select class="status-select" aria-label="Update status for ${safe(row.first_name)} ${safe(row.last_name)}"><option value="completed" ${status === 'completed' ? 'selected' : ''}>Completed</option><option value="incomplete" ${status === 'incomplete' ? 'selected' : ''}>Incomplete</option><option value="processing" ${status === 'processing' ? 'selected' : ''}>Processing</option><option value="approved" ${status === 'approved' ? 'selected' : ''}>Approved</option><option value="rejected" ${status === 'rejected' ? 'selected' : ''}>Rejected</option><option value="fraud" ${status === 'fraud' ? 'selected' : ''}>Fraud</option><option value="cancelled" ${status === 'cancelled' ? 'selected' : ''}>Cancelled</option><option value="disbursed" ${status === 'disbursed' ? 'selected' : ''}>Disbursed</option></select><button type="button" class="delete-application" aria-label="Move application for ${safe(row.first_name)} ${safe(row.last_name)} to Deleted">Delete</button>` : `<button type="button" class="row-open-application"${deskQueueItem ? ' data-claim="true"' : ''}>${deskQueueItem ? 'Claim application' : 'Open details'}</button>`;
    const process = row.deleted_at ? 'Archived record' : stageLabel(workflowStage);
    const activeOwner = staffDirectory.find(user => user.user_id === row.assigned_to);
    const lastDeskAction = (!activeOwner && (row.deleted_at || CLOSED_APPLICATION_STATUSES.has(status)))
      ? closedApplicationDeskOwners.get(row.id) : null;
    const historicalOwner = lastDeskAction
      ? staffDirectory.find(user => user.user_id === lastDeskAction.changed_by) || {
          desk_label: `Desk ${String(lastDeskAction.changed_by_role || '').slice(-1).toUpperCase()}`,
          staff_email: lastDeskAction.changed_by_email || ''
        }
      : null;
    const owner = activeOwner || historicalOwner;
    const ownerLabel = activeOwner
      ? (activeOwner.desk_label || 'Admin')
      : historicalOwner
        ? (historicalOwner.desk_label || 'Previous desk owner')
        : row.assigned_to === currentUserId ? (staffLane || 'You') : 'Unassigned';
    const ownerContext = historicalOwner && !activeOwner ? 'Last handled by' : '';
    tr.innerHTML = `<td><strong class="application-reference">${safe(reference)}</strong></td><td><strong>${safe([row.first_name, row.middle_name, row.last_name].filter(Boolean).join(' '))}</strong><small>${safe(row.parish)} · ${safe(row.town)}</small></td><td><strong>${safe(row.phone)}</strong><small>${safe(row.email)}</small></td><td><strong>JMD $${Number(row.loan_amount).toLocaleString('en-JM')}</strong><small>${safe(row.loan_purpose)} · ${safe(row.loan_term)}</small></td><td><span class="source-badge source-${source}">${source === 'qr' ? 'QR code' : source === 'website' ? 'Website' : 'Not recorded'}</span></td><td class="application-date-cell"></td><td><span class="workflow-stage-badge ${workflowStageClass(workflowStage, row.deleted_at)}">${safe(process)}</span></td><td><span class="desk-owner-badge ${owner ? '' : 'is-unassigned'}">${safe(ownerLabel)}</span>${owner ? `<small>${ownerContext ? `${ownerContext} · ` : ''}${safe(owner.staff_email || '')}</small>` : ''}</td><td><span class="status-badge status-${safe(status)}">${safe(statusLabel(status))}</span></td><td class="row-actions">${actions}</td>`;
    renderApplicationDateCell(tr);
    tr.tabIndex = 0;
    tr.setAttribute('aria-label', `View ${row.first_name} ${row.last_name} application details`);
    tr.addEventListener('click', event => { if (!event.target.closest('.row-actions')) showDetails(row); });
    tr.addEventListener('keydown', event => { if (event.key === 'Enter' && event.target === tr) showDetails(row); });
    const statusSelect = tr.querySelector('.status-select');
    statusSelect?.addEventListener('click', event => event.stopPropagation());
    statusSelect?.addEventListener('change', event => updateApplicationStatus(row, event.target.value, event.target));
    const deleteButton = tr.querySelector('.delete-application');
    deleteButton?.addEventListener('click', event => { event.stopPropagation(); deleteApplication(row, deleteButton); });
    const rowAction = tr.querySelector('.row-open-application');
    rowAction?.addEventListener('click', event => {
      event.stopPropagation();
      if (rowAction.dataset.claim === 'true') void claimDeskApplication(row,rowAction);
      else showDetails(row);
    });
    body.append(tr);
  }
  filterApplications();
  refreshDesk1SlaStyles();
}

function filterApplications() {
  const query = document.querySelector('#application-search').value.trim().toLowerCase();
  const status = document.querySelector('#status-filter').value;
  const source = document.querySelector('#source-filter').value;
  const fromDate = document.querySelector('#from-date').value;
  const toDate = document.querySelector('#to-date').value;
  const rows = [...document.querySelectorAll('#applications-body tr')];
  const matching = [];
  for (const row of rows) {
    const matchesQuery = !query || row.textContent.toLowerCase().includes(query);
    const isActiveQueueView = activePage === 'dashboard';
    const matchesStatus = status === 'deleted'
      ? row.dataset.deleted === 'true'
      : row.dataset.deleted !== 'true' && (status === 'all'
        || (status === 'transferred_to_desk2'
          ? row.dataset.workflowStage === 'desk2_review'
          : row.dataset.status === status));
    const matchesSource = source === 'all' || row.dataset.source === source;
    const rowDesk = row.dataset.desk || row.dataset.assignedDesk;
    // The Desk 1/2/3 dashboard is the shared unclaimed team queue. A desk's
    // personal page shows only applications claimed by the signed-in employee.
    // Ownership is authoritative; desk labels can be stale on legacy handoffs.
    // A staff member's personal workspace is an ownership view. Do not hide
    // claimed work because a legacy handoff left a stale desk/status label.
    // Closed rows have their assignment cleared by the status RPC, so ownership
    // alone is sufficient here and avoids a claimed application vanishing.
    const matchesDesk = !activeDesk || (staffRole === 'admin'
      ? !row.dataset.deleted && !CLOSED_APPLICATION_STATUSES.has(row.dataset.status) && rowDesk === activeDesk
      : row.dataset.assignedTo === currentUserId);
    const stageByRole = {desk1:'desk1_intake',desk2:'desk2_review'};
    const desk1StatusView = staffRole === 'desk1' && activePage === 'applications' && ['incomplete','processing'].includes(status);
    const matchesDesk1StatusView = !desk1StatusView || (rowDesk === 'desk1' && row.dataset.workflowStage === 'desk1_intake');
    const matchesStaffQueue = activePage !== 'dashboard' || staffRole === 'admin' || !['desk1','desk2'].includes(staffRole) || (row.dataset.desk === staffRole && row.dataset.workflowStage === stageByRole[staffRole] && row.dataset.assignedTo === '');
    const matchesStage = !activeStage || row.dataset.workflowStage === activeStage;
    const matchesDate = (!fromDate || row.dataset.submitted >= fromDate) && (!toDate || row.dataset.submitted <= toDate);
    row.hidden = !((!isActiveQueueView || shouldShowOnMainDashboard({ status: row.dataset.status, deleted_at: row.dataset.deleted === 'true' })) && matchesStaffQueue && matchesQuery && matchesStatus && matchesSource && matchesDesk && matchesDesk1StatusView && matchesStage && matchesDate);
    if (!row.hidden) matching.push(row);
  }
  const pageCount = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  if (activePage === 'desk' && staffRole !== 'admin') {
    // Prioritize the oldest claim first so the employee's claimed queue stays
    // in claim-time order instead of reverting to application submission time.
    matching.sort((a,b) => (Date.parse(a.dataset.claimedAt) || 0) - (Date.parse(b.dataset.claimedAt) || 0));
  }
  currentPage = Math.min(currentPage, pageCount);
  const start = (currentPage - 1) * PAGE_SIZE;
  matching.forEach((row, index) => { row.hidden = index < start || index >= start + PAGE_SIZE; });
  const visible = matching.length;
  const empty = document.querySelector('#empty-state');
  empty.hidden = visible > 0;
  if (visible === 0 && activePage === 'desk' && staffRole !== 'admin' && claimedApplicationsLoadError) {
    empty.textContent = claimedApplicationsLoadError;
  } else if (rows.length && visible === 0) {
    empty.textContent = activePage === 'dashboard'
      ? 'No active unclaimed applications right now. Newly submitted applications appear here automatically.'
      : 'No applications match these filters.';
  } else if (!rows.length) {
    empty.textContent = activePage === 'desk' && staffRole !== 'admin'
      ? 'No applications are claimed by your account yet. New unclaimed applications remain on the Dashboard.'
      : 'No applications yet. New submissions will appear here.';
  } else empty.textContent = 'No applications match these filters.';
  const first = visible ? start + 1 : 0;
  const last = Math.min(start + PAGE_SIZE, visible);
  document.querySelector('#pagination-summary').textContent = `Showing ${first}–${last} of ${visible} applications`;
  const pages = document.querySelector('#pagination-pages');
  pages.replaceChildren();
  for (let page = 1; page <= pageCount; page++) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = `page-button${page === currentPage ? ' active' : ''}`;
    button.textContent = page; button.setAttribute('aria-label', `Page ${page}`); button.setAttribute('aria-current', page === currentPage ? 'page' : 'false');
    button.addEventListener('click', () => { currentPage = page; filterApplications(); });
    pages.append(button);
  }
  document.querySelector('#previous-page').disabled = currentPage === 1;
  document.querySelector('#next-page').disabled = currentPage === pageCount;
}

function renderApplicationDateCell(row) {
  const cell = row.querySelector('.application-date-cell');
  if (!cell) return;
  cell.replaceChildren();
  if (activePage === 'desk' && staffRole !== 'admin') {
    const claimed = document.createElement('strong');
    claimed.textContent = row.dataset.claimedAt ? dateTimeLabel(row.dataset.claimedAt) : 'Claim time not recorded';
    const submitted = document.createElement('small');
    submitted.textContent = `Submitted ${dateTimeLabel(row.dataset.submittedAt)}`;
    cell.append(claimed, submitted);
  } else {
    cell.textContent = dateTimeLabel(row.dataset.submittedAt);
  }
}

function updateApplicationDateColumn() {
  const heading = document.querySelector('#applications-body')?.closest('table')?.querySelector('thead th:nth-child(6)');
  if (heading) heading.textContent = activePage === 'desk' && staffRole !== 'admin' ? 'Claimed / submitted' : 'Submitted';
  document.querySelectorAll('#applications-body tr').forEach(renderApplicationDateCell);
}

function renderFinancials(summary = summarizeApplications(applicationRows)) {
  const total = document.querySelector('#financials-total');
  const body = document.querySelector('#financials-body');
  if (!total || !body || staffRole !== 'admin') return;
  const money = amount => new Intl.NumberFormat('en-JM', { style: 'currency', currency: 'JMD', maximumFractionDigits: 0 }).format(amount || 0);
  total.textContent = money(summary.requestedTotal);
  document.querySelector('#financials-application-count').textContent = `${summary.total} active and closed applications included`;
  body.replaceChildren();
  const order = ['completed','incomplete','processing','approved','rejected','fraud','cancelled','disbursed'];
  for (const status of order) {
    const row = document.createElement('tr');
    const name = document.createElement('th'); name.scope = 'row'; name.textContent = statusLabel(status);
    const count = document.createElement('td'); count.textContent = String(summary.counts[status] || 0);
    const amount = document.createElement('td'); amount.textContent = money(summary.requestedByStatus[status] || 0);
    row.append(name, count, amount); body.append(row);
  }
}

function setAdminPage(page, options = {}) {
  if (page === 'financials' && (!isAdminWorkspace || staffRole !== 'admin')) return;
  activePage = page;
  activeDesk = page === 'desk' ? options.desk : null;
  activeStage = page === 'applications' ? options.stage || null : null;
  document.querySelector('#status-filter').value = options.status || 'all';
  document.querySelector('#source-filter').value = options.source || 'all';
  document.querySelector('#application-search').value = '';
  document.querySelector('#from-date').value = '';
  document.querySelector('#to-date').value = '';
  currentPage = 1;
  updateApplicationDateColumn();
  if (!isAdminWorkspace && staffRole !== 'admin') {
    const target = page === 'desk' ? '/staff/claimed' : '/staff';
    if (location.pathname !== target) history.pushState({ kemlanStaffPage: page }, '', target);
  }
  dashboard.classList.remove('view-dashboard','view-applications','view-desk','view-staff','view-financials','view-desk-monitor','view-desk-work');
  const pageClass = page === 'desk' ? (staffRole === 'admin' ? 'view-desk-monitor' : 'view-desk-work') : `view-${page}`;
  dashboard.classList.add(pageClass);
  const staffPage = document.querySelector('#staff-page');
  staffPage.hidden = page !== 'staff' || staffRole !== 'admin';
  const financialsPage = document.querySelector('#financials-page');
  financialsPage.hidden = page !== 'financials' || staffRole !== 'admin';
  const deskMonitor = document.querySelector('#desk-monitor-page');
  deskMonitor.hidden = page !== 'desk' || staffRole !== 'admin';
  const titles = {
    dashboard: ['Dashboard', ['desk1','desk2'].includes(staffRole) ? `New Desk ${staffRole.slice(-1)} applications` : 'Recent applications', ['desk1','desk2'].includes(staffRole) ? `Unclaimed applications for Desk ${staffRole.slice(-1)} appear here. Claim one to move it into your assigned work.` : 'Review a submission, update its status, or print it to PDF.'],
    applications: ['Applications', applicationViewTitle(options), applicationViewDescription(options)],
    desk: staffRole === 'admin' ? [`Desk ${String(options.desk || '').slice(-1)} activity`, deskViewTitle(options.desk), deskViewDescription(options.desk)] : [`Desk ${String(options.desk || '').slice(-1)} workspace`, 'My claimed applications', `Applications claimed by you for Desk ${String(options.desk || '').slice(-1)} review appear here. New unclaimed applications stay on the shared Dashboard.`],
    staff: ['Staff users', 'Staff users', 'Invite team members and review their assigned dashboard roles.'],
    financials: ['Financials', 'Requested loan amounts', 'Review amounts grouped by each application’s current status.']
  };
  const title = titles[page] || titles.dashboard;
  document.querySelector('.dashboard-topbar h1').textContent = title[0];
  document.querySelector('#application-page-title').textContent = title[1];
  document.querySelector('#application-page-description').textContent = title[2];
  document.querySelector('#application-page-eyebrow').textContent = page === 'desk' ? (staffRole === 'admin' ? 'DESK ACTIVITY' : 'MY ASSIGNMENT') : 'APPLICATIONS';
  document.querySelectorAll('.sidebar-nav [data-page]').forEach(button => {
    const selected = button.dataset.page === page && (page !== 'applications' || (button.dataset.status || '') === (options.status || '') && (button.dataset.source || '') === (options.source || '') && (button.dataset.stage || '') === (options.stage || '')) && (page !== 'desk' || button.dataset.desk === options.desk);
    button.classList.toggle('active', selected);
  });
  if (page === 'desk' && staffRole === 'admin') renderDeskMonitor(options.desk);
  if (page === 'staff' && staffRole === 'admin') loadStaffUsers();
  if (page === 'financials' && staffRole === 'admin') renderFinancials();
  else filterApplications();
}

function applicationViewTitle(options) {
  if (options.status === 'transferred_to_desk2' || options.stage === 'desk2_review') return 'Transferred to Desk 2';
  if (options.source === 'qr') return options.status && options.status !== 'all' ? `${statusLabel(options.status)} · QR applications` : 'QR applications';
  if (options.stage === 'admin_review') return 'Desk 2 reports for Admin';
  return ({ completed: 'Completed applications', incomplete: 'Incomplete applications', processing: 'Processing', approved: 'Approved applications', rejected: 'Rejected applications', fraud: 'Fraud cases', cancelled: 'Cancelled applications', disbursed: 'Disbursed applications', deleted: 'Deleted applications' })[options.status] || 'All applications';
}
function applicationViewDescription(options) {
  if (options.status === 'transferred_to_desk2' || options.stage === 'desk2_review') return 'Applications Desk 1 has handed off to Desk 2 for review.';
  if (options.source === 'qr') return options.status && options.status !== 'all'
    ? `QR code applications with ${statusLabel(options.status).toLowerCase()} status.`
    : 'Active applications from the QR code landing page. Completed files are organized on their status pages.';
  if (options.stage === 'admin_review') return 'Desk 2 credit risk and fraud assessments awaiting the administrator’s final decision.';
  return ({ completed: 'Applications with all required documents that Desk 1 has not started reviewing yet.', incomplete: 'Applicants submitted without all six required document uploads. Review missing files and request secure follow-up uploads.', processing: 'Applications currently being reviewed by a desk.', approved: 'Applications approved by an administrator and moving through agreement preparation or awaiting disbursement.', rejected: 'Applications rejected by Desk 1 or Admin. Rejection takes effect immediately and removes the file from active desk work.', fraud: 'Applications flagged as suspected fraud.', cancelled: 'Applications cancelled by an administrator.', disbursed: 'Loans Desk 3 has marked as disbursed.', deleted: 'Applications removed from active work and retained here for administrator audit.' })[options.status] || 'Search, review, print, and update submitted applications.';
}
function deskViewTitle(desk) { return ({ desk1: 'Desk 1 overview', desk2: 'Desk 2 overview', desk3: 'Desk 3 overview' })[desk] || 'Desk overview'; }
function deskViewDescription(desk) { return ({ desk1: 'Monitor intake work, document checks, and staff handoffs.', desk2: 'Monitor affordability reviews, public-source findings, and recommendations.', desk3: 'Monitor agreement drafting and file completion.' })[desk] || 'Review desk workload and recent actions.'; }

async function loadStaffUsers() {
  const message = document.querySelector('#staff-list-message');
  const body = document.querySelector('#staff-users-body');
  message.classList.remove('error');
  message.textContent = 'Loading staff users…';
  body.replaceChildren();
  try {
    const response = await fetch(`${URL}/rest/v1/admin_users?select=user_id,staff_email,role,desk_label,added_at&order=added_at.asc`, { headers:{ apikey:KEY, Authorization:`Bearer ${accessToken}` } });
    if (!response.ok) throw new Error('Could not load staff users. Apply the latest desk workflow migration, then refresh.');
    const users = await response.json();
    staffDirectory = users;
    for (const user of users) {
      const row = document.createElement('tr');
      const email = document.createElement('td'); email.textContent = user.staff_email || 'Email unavailable';
      const lane = document.createElement('td'); lane.textContent = user.desk_label || '—';
      const role = document.createElement('td');
      const badge = document.createElement('span'); badge.className = `staff-role-badge staff-role-${user.role}`; badge.textContent = user.role === 'admin' ? 'Administrator' : `Desk ${user.role.slice(-1)}`; role.append(badge);
      const added = document.createElement('td'); added.textContent = user.added_at ? dateLabel(user.added_at) : '—';
      row.append(email, lane, role, added); body.append(row);
    }
    message.textContent = users.length ? `${users.length} authorized staff account${users.length === 1 ? '' : 's'}.` : 'No staff accounts found.';
  } catch (error) { message.textContent = error.message; message.classList.add('error'); }
}

function localDateKey(date) {
  const value = new Date(date);
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}

function statusLabel(status) {
  return ({ completed: 'Completed', new: 'Completed', incomplete: 'Incomplete', processing: 'Processing', pending_approval: 'Processing', approved: 'Approved', rejected: 'Rejected', fraud: 'Fraud', cancelled: 'Cancelled', disbursed: 'Disbursed', deleted: 'Deleted' })[status] || 'Completed';
}
function stageLabel(stage) { return ({ desk1_intake: 'Desk 1 · Intake', desk2_review: 'Desk 2 · Review', admin_review: 'Admin · Decision', desk2_final: 'Desk 2 · Final review', desk3_agreement: 'Desk 3 · Agreement', complete: 'Complete' })[stage] || 'Desk 1 · Intake'; }
function workflowStageClass(stage, deleted) {
  if (deleted) return 'workflow-stage-archived';
  return ({ desk1_intake: 'workflow-stage-desk1', desk2_review: 'workflow-stage-desk2', desk2_final: 'workflow-stage-desk2', admin_review: 'workflow-stage-admin', desk3_agreement: 'workflow-stage-desk3', complete: 'workflow-stage-complete' })[stage] || 'workflow-stage-desk1';
}

async function sendRejectionEmailIfNeeded(applicationId, status) {
  if (status !== 'rejected') return true;
  try {
    const response = await fetch('/api/application-rejection-email', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ applicationId })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Email delivery failed.');
    return true;
  } catch (error) {
    window.alert(`The application status was saved as Rejected, but the applicant email was not sent. ${error.message}`);
    return false;
  }
}

async function sendAutomaticStatusEmailIfNeeded(applicationId, status) {
  if (!['processing','fraud'].includes(status)) return;
  try {
    const response = await fetch('/api/dispatch-application-status-email',{
      method:'POST',headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},body:JSON.stringify({applicationId})
    });
    const result = await response.json().catch(()=>({}));
    if (!response.ok) throw new Error(result.error || 'The email is queued for scheduled retry.');
  } catch (error) {
    window.alert(`The status was saved, but the applicant email could not be sent immediately. The scheduled service will retry it. ${error.message}`);
  }
}

async function sendApplicantCancellationEmailIfNeeded(applicationId) {
  try {
    const response = await fetch('/api/dispatch-application-status-email', {
      method:'POST',headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},
      body:JSON.stringify({applicationId,eventType:'applicant_cancelled'})
    });
    const result = await response.json().catch(()=>({}));
    if (!response.ok) throw new Error(result.error || 'The cancellation email could not be queued.');
  } catch (error) {
    window.alert(`The application was cancelled at the applicant’s request, but the cancellation email could not be sent. ${error.message}`);
  }
}

async function updateApplicationStatus(row, status, control) {
  const previous = applicationStatus(row);
  let notes = '';
  let cancellationEmail = false;
  let validation = validateStatusTransition(previous, status, { role: staffRole });
  if (!validation.ok && validation.error.startsWith('Add a reason')) {
    const choice = await chooseDecisionReason(status);
    if (!choice) { control.value = previous; return; }
    notes = choice.note;
    cancellationEmail = choice.emailEventType === 'applicant_cancelled';
    validation = validateStatusTransition(previous, status, { role: staffRole, note: notes });
  }
  if (!validation.ok) {
    showError(validation.error);
    control.value = previous;
    return;
  }
  if (validation.noChange) { control.value = previous; return; }
  control.disabled = true;
  try {
    const response = await fetch(`${URL}/rest/v1/rpc/set_application_status`, {
      method: 'POST',
      headers: { apikey: KEY, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_application_id: row.id, p_status: status, p_notes: notes || null })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || 'Could not update this application. Apply the central status migration in Supabase, then try again.');
    row.status = status;
    await sendRejectionEmailIfNeeded(row.id, status);
    await sendAutomaticStatusEmailIfNeeded(row.id, status);
    if (cancellationEmail) await sendApplicantCancellationEmailIfNeeded(row.id);
    await loadApplications();
  } catch (error) {
    showError(error.message);
    control.value = row.status || 'new';
  } finally {
    control.disabled = false;
  }
}

async function loadActivity() {
  const response = await fetch(`${URL}/rest/v1/application_activity?select=*&order=created_at.desc&limit=100`, { headers: { apikey: KEY, Authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw new Error('Could not load staff activity. Apply supabase/desk-workflow.sql in Supabase, then refresh.');
  activityRows = await response.json();
  renderActivityEntries(document.querySelector('#activity-list'), activityRows.slice(0, 30), false);
  if (activePage === 'desk' && staffRole === 'admin') renderDeskMonitor(activeDesk);
}

function renderActivityEntries(target, events, includeOpenButton) {
  target.replaceChildren();
  if (!events.length) { target.textContent = 'No recorded activity for this desk yet.'; return; }
  for (const item of events) {
    const entry = document.createElement('article'); entry.className = 'activity-entry';
    const action = document.createElement('strong'); action.textContent = item.action;
    const meta = document.createElement('span'); meta.textContent = `${item.actor_email} · ${item.actor_role.toUpperCase()} · ${dateTimeLabel(item.created_at)}`;
    const ref = document.createElement('small'); ref.textContent = `Application ${String(item.application_id || '').slice(0, 8).toUpperCase()}${item.notes ? ` · ${item.notes}` : ''}`;
    entry.append(action, meta, ref);
    if (includeOpenButton) {
      const application = applicationRows.find(row => row.id === item.application_id);
      if (application) {
        const open = document.createElement('button'); open.type = 'button'; open.className = 'activity-open-button'; open.textContent = 'Open application details';
        open.addEventListener('click', () => showDetails(application)); entry.append(open);
      }
    }
    target.append(entry);
  }
}

function renderDeskMonitor(desk) {
  if (!desk || staffRole !== 'admin') return;
  const names = { desk1: 'Desk 1 · Intake', desk2: 'Desk 2 · Review', desk3: 'Desk 3 · Agreements' };
  document.querySelector('#desk-monitor-title').textContent = `${names[desk] || 'Desk'} activity`;
  document.querySelector('#desk-monitor-description').textContent = `Monitor applications currently assigned to ${names[desk] || desk}, and see the actions its staff have recorded.`;
  document.querySelector('#desk-current-count').textContent = applicationRows.filter(row => (row.current_desk || row.assigned_desk) === desk && !row.deleted_at && !CLOSED_APPLICATION_STATUSES.has(applicationStatus(row))).length;
  const events = activityRows.filter(item => item.actor_role === desk);
  document.querySelector('#desk-action-count').textContent = events.length;
  document.querySelector('#desk-transfer-count').textContent = events.filter(item => item.from_stage && item.to_stage).length;
  renderActivityEntries(document.querySelector('#desk-monitor-feed'), events.slice(0, 50), true);
}

async function deleteApplication(row, button) {
  if (!window.confirm(`Move ${row.first_name} ${row.last_name}’s application out of active desk work and into the Deleted page?`)) return false;
  button.disabled = true;
  try {
    const response = await fetch(`${URL}/rest/v1/rpc/soft_delete_application`, {
      method: 'POST',
      headers: { apikey: KEY, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_application_id: row.id, p_notes: 'Moved to Deleted from the dashboard.' })
    });
    if (!response.ok) throw new Error('Could not move this application to Deleted. Apply the latest dashboard migration in Supabase, then try again.');
    await loadApplications();
    return true;
  } catch (error) {
    showError(error.message);
    button.disabled = false;
    return false;
  }
}

const FIELD_LABELS = { created_at: 'Submitted', deleted_at: 'Moved to Deleted', status: 'Application status', workflow_stage: 'Workflow stage', assigned_desk: 'Currently assigned to', desk1_notes: 'Desk 1 · Intake notes', desk2_review_notes: 'Desk 2 · Findings and public-source checks', desk2_recommendation: 'Desk 2 · Affordability recommendation', desk2_recommended_amount: 'Desk 2 · Recommended loan amount (JMD)', desk2_assessment_notes: 'Desk 2 · Findings', admin_review_notes: 'Admin · Decision notes', admin_decision: 'Admin · Decision', desk2_final_notes: 'Desk 2 · Final-review notes', desk3_agreement_notes: 'Desk 3 · Agreement and disbursement notes', application_source: 'Application source', id: 'Application ID', first_name: 'First name', middle_name: 'Middle name', last_name: 'Last name', date_of_birth: 'Date of birth', trn: 'TRN', id_type: 'ID type', phone: 'Mobile number', other_phone: 'Other phone', email: 'Email address', home_address: 'Home address', town: 'Town / city', parish: 'Parish', residence: 'Residence', time_at_address: 'Time at this address', employment_status: 'Employment status', employment_duration: 'Employment duration', employer_name: 'Employer / business name', employer_sector: 'Employer sector', job_title: 'Job title / occupation', branch_department: 'Branch / department', company_address: 'Company / work address', company_phone: 'Company phone', supervisor_name: 'Supervisor / manager', supervisor_phone: 'Supervisor phone', salary_deduction_allowed: 'Salary deduction allowed', pay_frequency: 'Pay frequency', net_pay: 'Net pay per pay period (JMD)', next_pay_date: 'Next pay date', has_additional_income: 'Additional income', loan_amount: 'Amount requested (JMD)', loan_term: 'Preferred term', loan_purpose: 'Loan purpose', repayment_route: 'Repayment / security route', promo_code: 'Promo code', loan_explanation: 'Loan purpose explanation', has_off_payroll_loans: 'Loans not recorded on payslip', family_ref_name: 'Family reference name', family_ref_phone: 'Family reference phone', family_ref_relationship: 'Family reference relationship', family_ref_address: 'Family reference address', other_ref_name: 'Non-family reference name', other_ref_phone: 'Non-family reference phone', other_ref_relationship: 'Non-family reference relationship', other_ref_address: 'Non-family reference address', documents: 'Documents ready', terms_accepted: 'Terms and privacy accepted', marketing_consent: 'Marketing consent', whatsapp_document_updates_consent: 'WhatsApp missing-document follow-up consent', whatsapp_document_followup_status: 'WhatsApp follow-up status', whatsapp_document_followup_sent_at: 'WhatsApp follow-up sent', whatsapp_document_followup_error: 'WhatsApp follow-up issue' };
FIELD_LABELS.desk2_assessment = 'Desk 2 · Credit and risk assessment';
FIELD_LABELS.desk1_verification_report = 'Desk 1 · Client relations verification report';
const DETAIL_GROUPS = [
  ['Personal details', ['first_name', 'middle_name', 'last_name', 'date_of_birth', 'trn', 'id_type', 'phone', 'other_phone', 'email']],
  ['Home address', ['home_address', 'town', 'parish', 'residence', 'time_at_address']],
  ['Employment and income', ['employment_status', 'employment_duration', 'employer_name', 'employer_sector', 'job_title', 'branch_department', 'company_address', 'company_phone', 'supervisor_name', 'supervisor_phone', 'salary_deduction_allowed', 'pay_frequency', 'net_pay', 'next_pay_date', 'has_additional_income', 'has_off_payroll_loans']],
  ['Loan request', ['loan_amount', 'loan_term', 'loan_purpose', 'repayment_route', 'promo_code', 'loan_explanation']],
  ['References', ['family_ref_name', 'family_ref_phone', 'family_ref_relationship', 'family_ref_address', 'other_ref_name', 'other_ref_phone', 'other_ref_relationship', 'other_ref_address']],
  ['Documents and consent', ['documents', 'terms_accepted', 'marketing_consent', 'whatsapp_document_updates_consent', 'whatsapp_document_followup_status', 'whatsapp_document_followup_sent_at', 'whatsapp_document_followup_error']],
  ['Desk notes and decisions', ['workflow_stage', 'assigned_desk', 'desk1_notes', 'desk1_verification_report', 'desk2_review_notes', 'desk2_recommendation', 'desk2_assessment', 'desk2_assessment_notes', 'admin_review_notes', 'admin_decision', 'desk2_final_notes', 'desk3_agreement_notes', 'deleted_at']]
];
const WORKFLOW_NOTE_KEYS = ['desk1_notes','desk2_review_notes','desk2_recommendation','desk2_assessment_notes','admin_review_notes','admin_decision','desk2_final_notes','desk3_agreement_notes'];

function fieldValue(row, key) {
  if (key === 'created_at') return dateTimeLabel(row[key]);
  if (key === 'deleted_at') return dateTimeLabel(row[key]);
  if (key === 'application_source') return ({ qr: 'QR code', website: 'Website / direct', unknown: 'Not recorded' })[applicationSource(row)];
  if (key === 'status') return statusLabel(row[key] || 'new');
  if (key === 'workflow_stage') return stageLabel(row[key]);
  if (key === 'assigned_desk') return row[key] === 'admin' ? 'Administrator' : `Desk ${String(row[key] || 'desk1').slice(-1)}`;
  if (key === 'desk2_assessment') return formatCreditAssessment(row[key]);
  if (key === 'desk1_verification_report') return formatDesk1VerificationReport(row[key]);
  if (['net_pay','loan_amount','desk2_recommended_amount'].includes(key) && row[key] !== null && row[key] !== undefined) return `JMD $${Number(row[key]).toLocaleString('en-JM')}`;
  if (Array.isArray(row[key])) return row[key].join(', ') || 'None selected';
  if (typeof row[key] === 'boolean') return row[key] ? 'Yes' : 'No';
  return row[key];
}

function jamaicanPhoneForChannels(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 7) return `1876${digits}`;
  if (digits.length === 10 && /^(876|658)/.test(digits)) return `1${digits}`;
  return digits;
}

function setApplicantContactActions(row) {
  const email = String(row.email || '').trim();
  const phone = String(row.phone || row.other_phone || '').trim();
  const internationalPhone = jamaicanPhoneForChannels(phone);
  const emailLink = document.querySelector('#contact-email');
  const callLink = document.querySelector('#contact-call');
  const whatsappLink = document.querySelector('#contact-whatsapp');
  const emailValue = document.querySelector('#contact-email-value');
  const callValue = document.querySelector('#contact-call-value');
  const whatsappValue = document.querySelector('#contact-whatsapp-value');
  emailLink.href = email ? `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(email)}` : '#';
  emailLink.target = '_blank'; emailLink.rel = 'noopener noreferrer';
  emailValue.textContent = email || 'No email on application';
  emailLink.setAttribute('aria-disabled', String(!email));
  callLink.href = internationalPhone ? `tel:+${internationalPhone}` : '#';
  callValue.textContent = phone || 'No phone on application';
  callLink.setAttribute('aria-disabled', String(!internationalPhone));
  whatsappLink.href = internationalPhone ? `https://wa.me/${internationalPhone}` : '#';
  whatsappValue.textContent = phone || 'No phone on application';
  whatsappLink.setAttribute('aria-disabled', String(!internationalPhone));
}

async function getDocumentLink(row, file, download = false) {
  const response = await fetch('/api/document-link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ applicationId: row.id, path: file.path, download })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Could not prepare the secure document link.');
  return result;
}

async function downloadDocumentToDevice(row, file, button) {
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = 'Downloading…';
  try {
    const link = await getDocumentLink(row, file, true);
    const response = await fetch(link.url, { cache: 'no-store', mode: 'cors' });
    if (!response.ok) throw new Error(`Could not download ${file.name || 'this document'}.`);
    const blob = await response.blob();
    const objectUrl = window.URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = String(link.name || file.name || 'applicant-document').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    document.body.append(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => window.URL.revokeObjectURL(objectUrl), 60_000);
  } catch (error) {
    window.alert(error.message || 'Could not download the applicant document.');
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

function zipCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDosTimestamp(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}

function makeZipArchive(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  const stamp = zipDosTimestamp();
  let localOffset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const bytes = entry.bytes;
    const crc = zipCrc32(bytes);
    const local = new Uint8Array(30);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true); localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true); localView.setUint16(8, 0, true);
    localView.setUint16(10, stamp.time, true); localView.setUint16(12, stamp.date, true);
    localView.setUint32(14, crc, true); localView.setUint32(18, bytes.length, true); localView.setUint32(22, bytes.length, true);
    localView.setUint16(26, name.length, true); localView.setUint16(28, 0, true);
    localParts.push(local, name, bytes);

    const central = new Uint8Array(46);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true); centralView.setUint16(4, 20, true); centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true); centralView.setUint16(10, 0, true);
    centralView.setUint16(12, stamp.time, true); centralView.setUint16(14, stamp.date, true);
    centralView.setUint32(16, crc, true); centralView.setUint32(20, bytes.length, true); centralView.setUint32(24, bytes.length, true);
    centralView.setUint16(28, name.length, true); centralView.setUint16(30, 0, true); centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true); centralView.setUint16(36, 0, true); centralView.setUint32(38, 0, true);
    centralView.setUint32(42, localOffset, true);
    centralParts.push(central, name);
    localOffset += local.length + name.length + bytes.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true); endView.setUint16(4, 0, true); endView.setUint16(6, 0, true);
  endView.setUint16(8, entries.length, true); endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true); endView.setUint32(16, localOffset, true); endView.setUint16(20, 0, true);
  return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' });
}

async function archiveReportPdf(title, row, sections) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  pdf.setTitle(title); pdf.setAuthor('KemLan Financing Limited');
  const navy = rgb(0.08, 0.21, 0.28), teal = rgb(0.02, 0.48, 0.51), muted = rgb(0.32, 0.42, 0.47);
  const pale = rgb(0.94, 0.97, 0.98), border = rgb(0.82, 0.87, 0.89);
  const contentWidth = 528;
  const pages = []; let page, y;
  const applicant = [row.first_name,row.middle_name,row.last_name].filter(Boolean).join(' ') || 'Applicant name not recorded';
  const reference = String(row.id || '').slice(0,8).toUpperCase() || 'Not recorded';
  const clean = (value, font) => Array.from(String(value ?? '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2192/g, ' > ').replace(/\u00a0/g, ' ')).map(char => {
    try { font.encodeText(char); return char; } catch { return '?'; }
  }).join('');
  const newPage = () => {
    page = pdf.addPage([612, 792]); pages.push(page);
    page.drawText('KEMLAN FINANCING LIMITED',{x:42,y:758,size:8,font:bold,color:muted});
    page.drawRectangle({x:42,y:747,width:528,height:4,color:teal});
    page.drawText(clean(title,bold),{x:42,y:718,size:17,font:bold,color:teal});
    page.drawText(clean(applicant,bold),{x:42,y:697,size:10,font:bold,color:navy});
    page.drawText(clean(`Application ${reference}  |  Submitted ${dateTimeLabel(row.created_at)}`,regular),{x:42,y:682,size:8,font:regular,color:muted});
    page.drawText(clean(`Generated ${dateTimeLabel(new Date().toISOString())}`,regular),{x:42,y:668,size:8,font:regular,color:muted});
    page.drawLine({start:{x:42,y:657},end:{x:570,y:657},thickness:0.7,color:border});
    y = 642;
  };
  const label = key => key.replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/[_-]+/g,' ').replace(/\b\w/g, char => char.toUpperCase());
  const primitive = value => {
    if (value === null || value === undefined || value === '') return 'Not recorded';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try { const parsed = JSON.parse(trimmed); if (parsed && typeof parsed === 'object') return parsed; } catch {}
      }
      if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})/.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) return dateTimeLabel(trimmed);
      return trimmed;
    }
    if (Array.isArray(value)) return value.map(item => typeof item === 'object' && item !== null ? JSON.stringify(item) : (typeof item === 'boolean' ? (item ? 'Yes' : 'No') : String(item))).join('\n');
    if (typeof value === 'object') return value;
    return String(value);
  };
  const flatten = (value, key, output, depth = 0) => {
    value = primitive(value);
    if (value && typeof value === 'object' && depth < 5) {
      const entries = Array.isArray(value) ? value.map((item,index) => [`Item ${index + 1}`,item]) : Object.entries(value).filter(([name]) => !name.startsWith('_'));
      if (!entries.length) output.push({label:key,value:'None recorded'});
      for (const [name,item] of entries) flatten(item,Array.isArray(value) ? `${key} - ${name}` : (key ? `${key} - ${label(name)}` : label(name)),output,depth+1);
      return;
    }
    output.push({label:key || 'Details',value:String(value)});
  };
  const wrap = (value,font,size,width) => {
    const result = [];
    for (const paragraph of clean(value,font).split(/\r?\n/)) {
      let current = '';
      for (const word of paragraph.split(/\s+/).filter(Boolean)) {
        const candidate = current ? `${current} ${word}` : word;
        if (font.widthOfTextAtSize(candidate,size) <= width) current = candidate;
        else {
          if (current) result.push(current);
          current = '';
          for (const char of word) {
            if (current && font.widthOfTextAtSize(current + char,size) > width) { result.push(current); current = ''; }
            current += char;
          }
        }
      }
      result.push(current);
    }
    return result.length ? result : [''];
  };
  const boxHeight = (item,width) => 12 + wrap(item.label,bold,7,width-20).length * 9 + 5 + wrap(item.value,regular,9,width-20).length * 11 + 9;
  const drawBox = (item,x,top,width,height) => {
    page.drawRectangle({x,y:top-height,width,height,color:pale,borderColor:border,borderWidth:0.6});
    let textY = top - 14;
    for (const part of wrap(item.label,bold,7,width-20)) { page.drawText(part,{x:x+10,y:textY,size:7,font:bold,color:muted}); textY -= 9; }
    textY -= 2;
    for (const part of wrap(item.value,regular,9,width-20)) { page.drawText(part,{x:x+10,y:textY,size:9,font:regular,color:navy}); textY -= 11; }
  };
  const drawLongField = item => {
    const width = 528, lines = wrap(item.value,regular,9,width-20);
    const labelLines = wrap(item.label,bold,7,width-20);
    const linesPerPage = 43;
    let offset = 0;
    while (offset < lines.length) {
      const labelHeight = labelLines.length * 9;
      let room = Math.floor((y - 48 - 28 - labelHeight) / 11);
      if (room < 1) { newPage(); room = Math.floor((y - 48 - 28 - labelHeight) / 11); }
      const take = Math.min(room,linesPerPage,lines.length-offset);
      const height = 17 + labelHeight + take * 11;
      page.drawRectangle({x:42,y:y-height,width,height,color:pale,borderColor:border,borderWidth:0.6});
      let textY = y - 13;
      for (const part of labelLines) { page.drawText(part,{x:52,y:textY,size:7,font:bold,color:muted}); textY -= 9; }
      textY -= 2;
      for (const part of lines.slice(offset,offset+take)) { page.drawText(part,{x:52,y:textY,size:9,font:regular,color:navy}); textY -= 11; }
      y -= height + 7; offset += take;
      if (offset < lines.length) newPage();
    }
  };
  const drawFields = data => {
    const fields = [];
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [key,value] of Object.entries(data)) flatten(value,label(key),fields);
    } else flatten(data,'Details',fields);
    if (!fields.length) fields.push({label:'Details',value:'No report details recorded'});
    const columnWidth = 258, gap = 12;
    for (let index = 0; index < fields.length;) {
      const current = fields[index];
      const long = wrap(current.value,regular,9,contentWidth-20).length > 4;
      if (long) {
        if (y < 100) newPage();
        drawLongField(current); index++; continue;
      }
      const next = fields[index+1];
      const pair = next && wrap(next.value,regular,9,columnWidth-20).length <= 4 && wrap(next.label,bold,7,columnWidth-20).length <= 2;
      const firstHeight = boxHeight(current,columnWidth);
      const secondHeight = pair ? boxHeight(next,columnWidth) : 0;
      const height = Math.max(firstHeight,secondHeight,45);
      if (y - height < 48) newPage();
      drawBox(current,42,y,columnWidth,height);
      if (pair) drawBox(next,42+columnWidth+gap,y,columnWidth,height);
      y -= height + 7; index += pair ? 2 : 1;
    }
  };
  newPage();
  for (const section of sections) {
    if (y < 105) newPage();
    page.drawRectangle({x:42,y:y-22,width:528,height:22,color:rgb(0.89,0.95,0.96)});
    page.drawRectangle({x:42,y:y-22,width:4,height:22,color:teal});
    page.drawText(clean(section.title,bold),{x:54,y:y-15,size:10,font:bold,color:navy});
    y -= 31;
    drawFields(section.data);
    y -= 8;
  }
  for (const [index,p] of pages.entries()) {
    p.drawLine({start:{x:42,y:38},end:{x:570,y:38},thickness:0.6,color:border});
    p.drawText(`Confidential - KemLan Financing  |  ${index+1} / ${pages.length}`,{x:42,y:25,size:8,font:regular,color:muted});
  }
  return pdf.save();
}

function archiveSafeName(value, fallback) {
  return String(value || fallback).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim() || fallback;
}

function pushArchiveEntry(entries, names, path, bytes) {
  const original = path;
  let duplicate = 2;
  while (names.has(path.toLowerCase())) {
    const dot = original.lastIndexOf('.');
    path = dot > original.lastIndexOf('/') ? `${original.slice(0, dot)} (${duplicate})${original.slice(dot)}` : `${original} (${duplicate})`;
    duplicate++;
  }
  names.add(path.toLowerCase());
  entries.push({ name: path, bytes });
}

async function loadDocumentChecksForArchive(row) {
  const query = new URLSearchParams({ select: 'document_name,result,checked_at', application_id: `eq.${row.id}`, order: 'checked_at.desc', limit: '100' });
  try {
    const response = await fetch(`${URL}/rest/v1/application_document_checks?${query}`, { cache: 'no-store', headers: { apikey: KEY, Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) return { available: false, checks: [] };
    return { available: true, checks: await response.json() };
  } catch { return { available: false, checks: [] }; }
}

async function loadStatusHistoryForArchive(row) {
  const query = new URLSearchParams({ select: 'old_status,new_status,changed_by_email,changed_by_role,changed_at,note', application_id: `eq.${row.id}`, order: 'changed_at.desc', limit: '500' });
  try {
    const response = await fetch(`${URL}/rest/v1/application_status_history?${query}`, { cache: 'no-store', headers: { apikey: KEY, Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) return { available: false, entries: [] };
    return { available: true, entries: await response.json() };
  } catch { return { available: false, entries: [] }; }
}

async function downloadAllApplicantDocuments(row, button) {
  const files = (Array.isArray(row.uploaded_documents) ? row.uploaded_documents : []).filter(file => file?.path);
  const originalText = button.textContent;
  button.disabled = true;
  const entries = [];
  const names = new Set();
  let totalBytes = 0;
  const encoder = new TextEncoder();
  const applicant = `${row.first_name || ''} ${row.last_name || ''}`.trim();
  const folder = archiveSafeName(`KF-${String(row.id || '').slice(0, 8).toUpperCase()} - ${applicant}`, 'Kemlan application');
  try {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      button.textContent = `Preparing ${index + 1} of ${files.length}…`;
      const link = await getDocumentLink(row, file, true);
      const response = await fetch(link.url, { cache: 'no-store' });
      if (!response.ok) throw new Error(`Could not download ${file.name || 'one of the applicant documents'}.`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      totalBytes += bytes.byteLength;
      if (totalBytes > 100 * 1024 * 1024) throw new Error('These documents exceed the 100 MB one-click download limit. Download them individually instead.');
      const fileName = archiveSafeName(file.name, `document-${index + 1}`);
      const documentType = archiveSafeName(file.document_type, 'Applicant document');
      pushArchiveEntry(entries, names, `${folder}/Uploaded documents/${documentType} - ${fileName}`, bytes);
    }
    button.textContent = 'Adding reports…';
    const reference = String(row.id || '').slice(0, 8).toUpperCase();
    pushArchiveEntry(entries, names, `${folder}/README.txt`, encoder.encode([
      'KEMLAN FINANCING · APPLICATION FOLDER',
      `Applicant: ${applicant || 'Name not recorded'}`,
      `Application reference: ${reference}`,
      `Uploaded document files: ${files.length}`,
      'This ZIP is the applicant\'s complete available folder: uploaded files, the full application record, status history, and saved Desk 1, AI, Desk 2, and metadata-check reports.'
    ].join('\r\n')));
    const summarySections = DETAIL_GROUPS.map(([title, keys]) => ({
      title,
      data: Object.fromEntries(keys.filter(key => key !== 'desk1_verification_report' && key !== 'desk2_assessment' && row[key] !== null && row[key] !== undefined && row[key] !== '').map(key => [FIELD_LABELS[key] || key, fieldValue(row, key)]))
    })).filter(section => Object.keys(section.data).length);
    pushArchiveEntry(entries, names, `${folder}/Reports/Application summary.pdf`, await archiveReportPdf('Application summary', row, summarySections));

    const reportKeys = new Set(['uploaded_documents', 'desk1_verification_report', 'desk2_assessment']);
    const completeRecord = Object.fromEntries(Object.entries(row)
      .filter(([key, value]) => !reportKeys.has(key) && value !== null && value !== undefined && value !== '')
      .map(([key, value]) => [FIELD_LABELS[key] || key.replace(/_/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase()), FIELD_LABELS[key] ? fieldValue(row, key) : value]));
    pushArchiveEntry(entries, names, `${folder}/Reports/Complete application record.pdf`, await archiveReportPdf('Complete application record', row, [{ title: 'All saved application fields', data: completeRecord }]));

    const intakeReport = row.desk1_verification_report && typeof row.desk1_verification_report === 'object' ? { ...row.desk1_verification_report } : null;
    const aiReview = intakeReport?.ai_review;
    if (intakeReport) {
      delete intakeReport.ai_review;
      pushArchiveEntry(entries, names, `${folder}/Reports/Desk 1 intake report.pdf`, await archiveReportPdf('Desk 1 intake report', row, [{ title: 'Staff verification report', data: intakeReport }]));
    }
    if (aiReview) {
      const aiData = getDesk1AiReviewData(aiReview) || (aiReview.report_text ? { report: aiReview.report_text } : aiReview);
      pushArchiveEntry(entries, names, `${folder}/Reports/Desk 1 AI review.pdf`, await archiveReportPdf('Desk 1 AI review', row, [{ title: 'System-generated review · staff verification required', data: aiData }]));
    }
    if (row.desk2_assessment || row.desk2_assessment_notes || row.desk2_recommendation) {
      pushArchiveEntry(entries, names, `${folder}/Reports/Desk 2 credit and risk assessment.pdf`, await archiveReportPdf('Desk 2 credit and risk assessment', row, [
        { title: 'Assessment form', data: row.desk2_assessment || {} },
        { title: 'Recommendation', data: row.desk2_recommendation || 'Not recorded' },
        { title: 'Desk 2 notes', data: row.desk2_assessment_notes || row.desk2_review_notes || 'Not recorded' }
      ]));
    }
    const checksReport = await loadDocumentChecksForArchive(row);
    pushArchiveEntry(entries, names, `${folder}/Reports/Document metadata checks.pdf`, await archiveReportPdf('Document metadata checks', row, [
      { title: checksReport.available ? 'Saved screening results' : 'Screening history unavailable', data: checksReport.available ? (checksReport.checks.length ? checksReport.checks.map(check => ({ document: check.document_name, checked: check.checked_at ? dateTimeLabel(check.checked_at) : 'Not recorded', result: check.result })) : 'No metadata checks are saved for this application.') : 'The saved check history could not be loaded. Existing document files and other reports are included.' }
    ]));
    const history = await loadStatusHistoryForArchive(row);
    const historyRows = history.entries.map(item => ({
      change: `${item.old_status ? statusLabel(item.old_status) : 'Submitted'} → ${statusLabel(item.new_status)}`,
      changed_by: item.changed_by_email || 'Not recorded',
      role: item.changed_by_role || 'Not recorded',
      date: item.changed_at ? dateTimeLabel(item.changed_at) : 'Not recorded',
      note: item.note || ''
    }));
    pushArchiveEntry(entries, names, `${folder}/Reports/Status history.pdf`, await archiveReportPdf('Application status history', row, [{
      title: history.available ? 'Recorded status changes' : 'Status history unavailable',
      data: history.available ? (historyRows.length ? historyRows : 'No status changes are recorded for this application.') : 'The status history could not be loaded. The application record, files, and other reports are still included.'
    }]));

    button.textContent = 'Building application folder…';
    const archive = makeZipArchive(entries);
    const objectUrl = window.URL.createObjectURL(archive);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = `${folder}.zip`;
    document.body.append(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => window.URL.revokeObjectURL(objectUrl), 60_000);
  } catch (error) {
    window.alert(error.message || 'Could not package the applicant documents.');
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

function documentCheckLabel(verdict) {
  return ({ possible_tampering: 'Possible tampering signal', needs_review: 'Needs staff review', no_clear_signals: 'No clear metadata signal', limited: 'Limited metadata' })[verdict] || 'Metadata checked';
}

function renderDocumentCheck(target, result, newest = false) {
  target.hidden = false;
  const card = document.createElement('article');
  card.className = `document-check-result document-check-${result.verdict || 'limited'}`;
  const title = document.createElement('strong');
  title.textContent = `${result.documentName || result.fileName || 'Document'} · ${documentCheckLabel(result.verdict)}`;
  const details = document.createElement('p');
  const clues = Array.isArray(result.flags) && result.flags.length ? result.flags.join(' ') : 'No editing metadata clue was found in the fields checked.';
  details.textContent = `${clues}${result.producer ? ` Software: ${result.producer}.` : ''}${result.created ? ` Created: ${result.created}.` : ''}${result.modified ? ` Modified: ${result.modified}.` : ''}`;
  const note = document.createElement('small');
  note.textContent = `${result.checkedAt ? `${dateTimeLabel(result.checkedAt)} · ` : ''}Screening clue only, not proof a file is authentic or fraudulent. Review the document and verify with the issuer when needed.`;
  card.append(title, details, note);
  if (newest) target.prepend(card);
  else target.append(card);
}

async function loadDocumentCheckHistory(row, targets) {
  try {
    const query = new URLSearchParams({ select: 'document_path,document_name,result,checked_at', application_id: `eq.${row.id}`, order: 'checked_at.desc', limit: '50' });
    const response = await fetch(`${URL}/rest/v1/application_document_checks?${query}`, { headers: { apikey: KEY, Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) throw new Error('Could not load saved document checks. Apply the document-check migration in Supabase.');
    const checks = await response.json();
    for (const check of checks) {
      const target = targets.get(check.document_path);
      if (target) renderDocumentCheck(target, { ...check.result, documentName: check.document_name, checkedAt: check.checked_at });
    }
  } catch (error) {
    for (const target of targets.values()) {
      if (target.childElementCount) continue;
      const message = document.createElement('p'); message.className = 'document-check-inline-message'; message.textContent = error.message; target.append(message);
    }
  }
}

async function checkDocument(row, file, button, target) {
  target.replaceChildren();
  target.hidden = false;
  target.setAttribute('role', 'status');
  target.textContent = 'Checking document metadata…';
  button.disabled = true;
  const original = button.textContent;
  button.textContent = 'Checking…';
  try {
    const response = await fetch('/api/document-check', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ applicationId: row.id, path: file.path })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not check this document.');
    target.replaceChildren();
    renderDocumentCheck(target, { ...result, documentName: file.name }, true);
  } catch (error) {
    target.replaceChildren();
    const message = document.createElement('p'); message.className = 'document-check-inline-message'; message.textContent = error.message; target.append(message);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function showDocumentPreview(file, result) {
  const title = document.querySelector('#document-preview-title');
  const content = document.querySelector('#document-preview-content');
  title.textContent = file.name || 'Uploaded document';
  content.replaceChildren();
  const contentType = file.content_type || result.contentType || '';
  const isImage = contentType.startsWith('image/') || /\.(jpe?g|png)$/i.test(file.name || '');
  if (isImage) {
    const image = document.createElement('img');
    image.src = result.url;
    image.alt = file.name || 'Applicant uploaded image';
    content.append(image);
  } else {
    const frame = document.createElement('iframe');
    frame.src = result.url;
    frame.title = file.name || 'Applicant uploaded PDF';
    frame.type = 'application/pdf';
    content.append(frame);
  }
  const downloadButton = document.querySelector('#download-preview-document');
  downloadButton.onclick = () => void downloadDocumentToDevice(selectedApplication, file, downloadButton);
  document.querySelector('#print-preview-document').onclick = () => {
    const image = content.querySelector('img');
    if (image) {
      const printWindow = window.open('', '_blank');
      if (!printWindow) return window.alert('Allow pop-ups to print this image.');
      printWindow.opener = null;
      const style = printWindow.document.createElement('style');
      style.textContent = 'body{margin:0;display:grid;place-items:center;min-height:100vh}img{display:block;max-width:100%;max-height:100vh;object-fit:contain}';
      const printImage = printWindow.document.createElement('img');
      printImage.alt = image.alt;
      printImage.src = image.src;
      printImage.onload = () => { printWindow.focus(); printWindow.print(); };
      printWindow.document.head.append(style);
      printWindow.document.body.append(printImage);
      return;
    }
    const frame = content.querySelector('iframe');
    try { frame?.contentWindow?.print(); }
    catch { window.open(result.url, '_blank', 'noopener'); }
  };
  if (!documentPreviewModal.open) documentPreviewModal.showModal();
}

function showDetails(row) {
  row = { ...row, workflow_stage: applicationWorkflowStage(row) };
  selectedApplication = row;
  document.querySelector('#document-request-result').hidden = true;
  document.querySelector('#document-request-status').hidden = true;
  documentRequestButton.disabled = false;
  documentRequestButton.textContent = 'Create upload link';
  document.querySelector('#modal-name').textContent = `${row.first_name} ${row.last_name}`;
  document.querySelector('#modal-submitted').textContent = `Submitted ${dateTimeLabel(row.created_at)} · ${String(row.id || '').slice(0, 8).toUpperCase()}`;
  const status = row.deleted_at ? 'deleted' : applicationStatus(row);
  const badge = document.querySelector('#modal-status-badge');
  badge.textContent = statusLabel(status); badge.className = `status-badge status-${status}`;
  document.querySelector('#detail-status').value = status === 'pending_approval' ? 'processing' : status;
  const statusNote = document.querySelector('#detail-status-note');
  if (statusNote) statusNote.value = '';
  configureWorkflow(row);
  setApplicantContactActions(row);
  const fields = document.querySelector('#modal-fields');
  fields.replaceChildren();
  for (const [heading, keys] of DETAIL_GROUPS) {
    const available = keys.filter(key => !(key === 'desk2_assessment' && row.workflow_stage === 'desk2_review') && !(key === 'desk1_verification_report' && row.workflow_stage === 'desk1_intake') && row[key] !== null && row[key] !== undefined && row[key] !== '');
    if (!available.length) continue;
    const section = document.createElement('section'); section.className = `detail-section${heading === 'Desk notes and decisions' ? ' workflow-notes-section' : ''}`;
    const title = document.createElement('h3'); title.textContent = heading; section.append(title);
    const grid = document.createElement('div'); grid.className = 'modal-fields';
    for (const key of available) {
      const item = document.createElement('div'); item.className = 'modal-field';
      if (WORKFLOW_NOTE_KEYS.includes(key)) item.classList.add('workflow-note');
      const label = document.createElement('span'); label.textContent = FIELD_LABELS[key];
      const value = document.createElement('strong'); value.textContent = String(fieldValue(row, key));
      item.append(label, value); grid.append(item);
    }
    section.append(grid); fields.append(section);
  }
  if (!WORKFLOW_NOTE_KEYS.some(key => typeof row[key] === 'string' && row[key].trim())) {
    const emptyNotes = document.createElement('p'); emptyNotes.className = 'workflow-notes-empty'; emptyNotes.textContent = 'No desk notes have been recorded for this application yet.';
    fields.querySelector('.workflow-notes-section')?.append(emptyNotes);
  }
  const source = document.createElement('p'); source.className = `details-source source-${applicationSource(row)}`;
  source.textContent = applicationSource(row) === 'unknown' ? 'Application source was not recorded for this older submission.' : `Application received through ${applicationSource(row) === 'qr' ? 'QR code' : 'website / direct link'}`;
  fields.prepend(source);
  const desk1AiReview = row.desk1_verification_report?.ai_review;
  if (row.workflow_stage !== 'desk1_intake' && desk1AiReview) {
    const handoffPanel = document.createElement('section'); handoffPanel.className = 'desk1-ai-handoff-panel';
    const handoffHeading = document.createElement('div'); handoffHeading.className = 'desk1-ai-handoff-heading';
    const handoffTitle = document.createElement('h3'); handoffTitle.textContent = 'Desk 1 AI review attached to handoff';
    const handoffHint = document.createElement('p'); handoffHint.textContent = 'This saved evidence review traveled with the application. Desk 2 should verify each source and document observation.';
    handoffHeading.append(handoffTitle,handoffHint);
    const handoffResults = document.createElement('div'); handoffResults.className = 'desk1-ai-review-result';
    renderDesk1AiReviewResult(handoffResults,desk1AiReview);
    handoffPanel.append(handoffHeading,handoffResults);
    source.after(handoffPanel);
  }
  const historyHeading = document.createElement('h3'); historyHeading.className = 'uploaded-heading'; historyHeading.textContent = 'Status history'; fields.append(historyHeading);
  const historyList = document.createElement('div'); historyList.className = 'status-history-list'; historyList.textContent = 'Loading status history…'; fields.append(historyList);
  void loadStatusHistory(row.id, historyList);
  const checklist = document.createElement('section'); checklist.className = 'document-checklist';
  const checklistHeading = document.createElement('h3'); checklistHeading.textContent = 'Required document checklist'; checklist.append(checklistHeading);
  const checklistItems = document.createElement('ul'); checklistItems.className = 'required-document-list';
  const uploadedTypes = new Set((Array.isArray(row.uploaded_documents) ? row.uploaded_documents : []).map(file => file?.document_type));
  for (const type of REQUIRED_DOCUMENT_TYPES) {
    const item = document.createElement('li');
    const present = uploadedTypes.has(type);
    item.className = present ? 'document-received' : 'document-missing';
    item.textContent = `${present ? '✓' : '•'} ${type} — ${present ? 'uploaded' : 'missing'}`;
    checklistItems.append(item);
  }
  const optionalWorkId = document.createElement('li'); optionalWorkId.textContent = `${uploadedTypes.has('Work ID') ? '✓ Work ID — uploaded' : 'Work ID — optional'}`;
  checklistItems.append(optionalWorkId); checklist.append(checklistItems); fields.append(checklist);
  if (!row.deleted_at) {
    const uploadCard = document.createElement('section'); uploadCard.className = 'staff-document-upload';
    const uploadHeading = document.createElement('h3'); uploadHeading.textContent = 'Add an applicant document';
    const uploadHelp = document.createElement('p'); uploadHelp.textContent = 'Any authorized desk member can add a missing file. Bank statements must be PDF; other documents can be PDF or JPG.';
    const uploadControls = document.createElement('div'); uploadControls.className = 'staff-document-upload-controls';
    const typeSelect = document.createElement('select'); typeSelect.setAttribute('aria-label', 'Document type');
    for (const type of [...REQUIRED_DOCUMENT_TYPES, 'Work ID']) typeSelect.add(new Option(type, type));
    const filePicker = document.createElement('label'); filePicker.className = 'staff-document-file-picker button button-outline';
    const filePickerText = document.createElement('span'); filePickerText.textContent = 'Choose file';
    const fileName = document.createElement('span'); fileName.className = 'staff-document-file-name'; fileName.textContent = 'No file selected';
    const fileInput = document.createElement('input'); fileInput.type = 'file'; fileInput.accept = '.pdf,.jpg,.jpeg,application/pdf,image/jpeg'; fileInput.setAttribute('aria-label', 'Choose PDF or JPG document');
    fileInput.addEventListener('change', () => { fileName.textContent = fileInput.files?.[0]?.name || 'No file selected'; });
    filePicker.append(filePickerText, fileName, fileInput);
    const uploadButton = document.createElement('button'); uploadButton.type = 'button'; uploadButton.className = 'button button-primary'; uploadButton.textContent = 'Upload document';
    const uploadStatus = document.createElement('p'); uploadStatus.className = 'staff-document-upload-status'; uploadStatus.setAttribute('role', 'status'); uploadStatus.hidden = true;
    uploadButton.addEventListener('click', async () => {
      const file = fileInput.files?.[0];
      if (!file) { uploadStatus.textContent = 'Choose a file to upload.'; uploadStatus.hidden = false; return; }
      const type = typeSelect.value; const extension = file.name.split('.').pop().toLowerCase();
      const validPdf = extension === 'pdf' && file.type === 'application/pdf';
      const validJpg = ['jpg','jpeg'].includes(extension) && file.type === 'image/jpeg';
      if (type === '2 months bank statements' ? !validPdf : !(validPdf || validJpg)) { uploadStatus.textContent = type === '2 months bank statements' ? 'Bank statements must be PDF files.' : 'Choose a PDF or JPG file.'; uploadStatus.hidden = false; return; }
      if (file.size > 8 * 1024 * 1024) { uploadStatus.textContent = 'Each file must be 8 MB or smaller.'; uploadStatus.hidden = false; return; }
      uploadButton.disabled = true; uploadStatus.textContent = 'Uploading securely…'; uploadStatus.hidden = false;
      try {
        const signedResponse = await fetch('/api/staff-document-upload-url', { method:'POST', headers:{ 'Content-Type':'application/json', Authorization:`Bearer ${accessToken}` }, body:JSON.stringify({ applicationId:row.id, fileName:file.name, contentType:file.type, size:file.size, documentType:type }) });
        const signed = await signedResponse.json().catch(() => ({}));
        if (!signedResponse.ok) throw new Error(signed.error || 'Could not prepare the secure upload.');
        const uploaded = await fetch(signed.uploadUrl, { method:'PUT', headers:{ 'Content-Type':file.type, apikey:KEY, Authorization:`Bearer ${KEY}` }, body:file });
        if (!uploaded.ok) throw new Error('Secure storage did not accept this file.');
        const record = { path:signed.path, name:signed.name, document_type:signed.documentType, content_type:signed.contentType, size:signed.size };
        const saveResponse = await fetch(`${URL}/rest/v1/rpc/append_application_document`, { method:'POST', headers:{ apikey:KEY, Authorization:`Bearer ${accessToken}`, 'Content-Type':'application/json' }, body:JSON.stringify({ p_application_id:row.id, p_document:record }) });
        const saved = await saveResponse.json().catch(() => ({}));
        if (!saveResponse.ok) throw new Error(saved.message || 'The file uploaded but could not be attached to the application. Apply the staff document upload migration, then retry.');
        await loadApplications();
        selectedApplication = applicationRows.find(item => item.id === row.id) || { ...row, uploaded_documents:[...(row.uploaded_documents || []), record] };
        showDetails(selectedApplication);
      } catch (error) { uploadStatus.textContent = error.message; uploadStatus.hidden = false; }
      finally { uploadButton.disabled = false; }
    });
    uploadControls.append(typeSelect, filePicker, uploadButton); uploadCard.append(uploadHeading, uploadHelp, uploadControls, uploadStatus); fields.append(uploadCard);
  }
  const documentCheckTargets = new Map();
  {
    const uploadedFiles = Array.isArray(row.uploaded_documents) ? row.uploaded_documents : [];
    const toolbar = document.createElement('div');
    toolbar.className = 'uploaded-documents-toolbar';
    const heading = document.createElement('h3');
    heading.className = 'uploaded-heading';
    heading.textContent = 'Applicant folder';
    const downloadAll = document.createElement('button');
    downloadAll.type = 'button';
    downloadAll.className = 'document-link-button document-download-button document-download-all-button';
    downloadAll.textContent = `Download full applicant folder · ZIP (${uploadedFiles.filter(file => file?.path).length} files)`;
    downloadAll.disabled = false;
    downloadAll.addEventListener('click', () => void downloadAllApplicantDocuments(row, downloadAll));
    toolbar.append(heading, downloadAll);
    fields.append(toolbar);
    if (!uploadedFiles.length) {
      const noFiles = document.createElement('p'); noFiles.className = 'workflow-notes-empty'; noFiles.textContent = 'No applicant or staff-uploaded documents are attached yet. The ZIP will still include the application and saved reports.'; fields.append(noFiles);
    }
    for (const file of uploadedFiles) {
      const wrap = document.createElement('div');
      wrap.className = 'uploaded-file';
      const meta = document.createElement('div');
      meta.className = 'uploaded-file-meta';
      const type = document.createElement('span');
      type.className = 'uploaded-file-type';
      type.textContent = file.document_type || 'Loan document';
      const name = document.createElement('strong');
      name.textContent = file.name || 'Uploaded document';
      const actions = document.createElement('div');
      actions.className = 'uploaded-file-actions';
      const checkResults = document.createElement('div');
      checkResults.className = 'document-check-inline';
      checkResults.hidden = true;
      checkResults.setAttribute('aria-live', 'polite');
      const preview = document.createElement('button');
      preview.type = 'button';
      preview.className = 'document-link-button';
      preview.textContent = 'View / print';
      preview.addEventListener('click', async () => {
        preview.disabled = true;
        preview.textContent = 'Opening…';
        try {
          const result = await getDocumentLink(row, file);
          showDocumentPreview(file, result);
        } catch (error) {
          window.alert(error.message);
        } finally {
          preview.textContent = 'View / print';
          preview.disabled = false;
        }
      });
      const download = document.createElement('button');
      download.type = 'button';
      download.className = 'document-link-button document-download-button';
      download.textContent = 'Download';
      download.addEventListener('click', () => void downloadDocumentToDevice(row, file, download));
      actions.append(preview, download);
      if (['admin', 'desk1', 'desk2'].includes(staffRole)) {
        const check = document.createElement('button');
        check.type = 'button'; check.className = 'document-link-button document-check-button'; check.textContent = 'Check metadata';
        check.addEventListener('click', () => checkDocument(row, file, check, checkResults));
        actions.append(check);
      }
      if (file.path) documentCheckTargets.set(file.path, checkResults);
      meta.append(type, name);
      wrap.append(meta, actions, checkResults);
      fields.append(wrap);
    }
    void loadDocumentCheckHistory(row, documentCheckTargets);
  }
  if (!detailsModal.open) detailsModal.showModal();
  document.querySelector('#print-application').onclick = async () => {
    if (row.workflow_stage === 'desk1_intake') await flushDesk1VerificationDraft();
    printApplication(applicationRows.find(item => item.id === row.id) || selectedApplication || row);
  };
  const reportPrintButton = document.querySelector('#print-credit-assessment');
  const reportFields = document.querySelector('#credit-assessment-fields');
  const canPrintDesk1 = row.workflow_stage === 'desk1_intake' && ['desk1','admin'].includes(staffRole) && !reportFields.hidden;
  const canPrintDesk2 = row.workflow_stage === 'desk2_review' && ['desk2','admin'].includes(staffRole) && !reportFields.hidden;
  reportPrintButton.hidden = !(canPrintDesk1 || canPrintDesk2);
  reportPrintButton.textContent = canPrintDesk1 ? 'Print Desk 1 report' : 'Print Desk 2 report';
  reportPrintButton.onclick = async () => {
    if (canPrintDesk1) {
      await flushDesk1VerificationDraft();
      printDesk1VerificationReport(applicationRows.find(item => item.id === row.id) || selectedApplication || row,collectDesk1Verification());
    } else if (canPrintDesk2) printDesk2Assessment(row,collectDesk2Assessment());
  };
}

async function loadStatusHistory(applicationId, target) {
  try {
    const response = await fetch(`${URL}/rest/v1/application_status_history?select=old_status,new_status,changed_by_email,changed_by_role,changed_at,note&application_id=eq.${encodeURIComponent(applicationId)}&order=changed_at.desc`, {
      headers: { apikey: KEY, Authorization: `Bearer ${accessToken}` }
    });
    if (!response.ok) throw new Error('Status history is unavailable. Apply the central status migration in Supabase.');
    const entries = await response.json();
    target.replaceChildren();
    if (!entries.length) { target.textContent = 'No status changes recorded yet.'; return; }
    for (const item of entries) {
      const entry = document.createElement('article'); entry.className = 'status-history-entry';
      const change = document.createElement('strong'); change.textContent = `${item.old_status ? statusLabel(item.old_status) : 'Submitted'} → ${statusLabel(item.new_status)}`;
      const by = document.createElement('span'); by.textContent = `${item.changed_by_email} · ${item.changed_by_role.toUpperCase()} · ${dateTimeLabel(item.changed_at)}`;
      entry.append(change, by);
      if (item.note) { const note = document.createElement('p'); note.textContent = item.note; entry.append(note); }
      target.append(entry);
    }
  } catch (error) { target.textContent = error.message; }
}

function printApplication(row) {
  const sheet = document.querySelector('#print-sheet');
  sheet.replaceChildren();
  const header = document.createElement('header'); header.className = 'print-header';
  const logo = document.createElement('img'); logo.src = '/kemlan-logo.png'; logo.alt = 'Kemlan Financing';
  const brand = document.createElement('div');
  const title = document.createElement('h1'); title.textContent = 'Loan application';
  const ref = document.createElement('p'); ref.textContent = `Application ID: ${row.id}`;
  brand.append(title, ref); header.append(logo, brand);
  const summary = document.createElement('div'); summary.className = 'print-summary';
  for (const [label, value] of [['Applicant', `${row.first_name} ${row.middle_name || ''} ${row.last_name}`.replace(/\s+/g, ' ').trim()], ['Submitted', dateTimeLabel(row.created_at)], ['Status', statusLabel(row.status || 'new')], ['Source', fieldValue(row, 'application_source')]]) {
    const item = document.createElement('div'); const caption = document.createElement('span'); caption.textContent = label; const text = document.createElement('strong'); text.textContent = value; item.append(caption, text); summary.append(item);
  }
  sheet.append(header, summary);
  for (const [heading, keys] of DETAIL_GROUPS) {
    const available = keys.filter(key => row[key] !== null && row[key] !== undefined && row[key] !== '');
    if (!available.length) continue;
    const section = document.createElement('section'); section.className = 'print-section';
    const h2 = document.createElement('h2'); h2.textContent = heading; section.append(h2);
    const grid = document.createElement('dl');
    for (const key of available) {
      const pair = document.createElement('div'); const dt = document.createElement('dt'); dt.textContent = FIELD_LABELS[key]; const dd = document.createElement('dd'); dd.textContent = String(fieldValue(row, key)); pair.append(dt, dd); grid.append(pair);
    }
    section.append(grid); sheet.append(section);
  }
  if (row.desk3_agreement_notes) {
    const agreement = document.createElement('section'); agreement.className = 'print-section';
    const h2 = document.createElement('h2'); h2.textContent = 'Desk 3 · Agreement draft';
    const draft = document.createElement('p'); draft.textContent = row.desk3_agreement_notes; agreement.append(h2, draft); sheet.append(agreement);
  }
  if (Array.isArray(row.uploaded_documents) && row.uploaded_documents.length) {
    const uploads = document.createElement('section'); uploads.className = 'print-section';
    const h2 = document.createElement('h2'); h2.textContent = 'Uploaded documents'; uploads.append(h2);
    const list = document.createElement('p'); list.textContent = row.uploaded_documents.map(file => [file.document_type, file.name].filter(Boolean).join(' — ')).join('; '); uploads.append(list); sheet.append(uploads);
  }
  const declaration = document.createElement('section'); declaration.className = 'print-declaration';
  const declarationHeading = document.createElement('h2'); declarationHeading.textContent = 'Applicant declaration';
  const declarationText = document.createElement('p'); declarationText.textContent = 'I confirm the information provided is accurate and agree to the Terms and Conditions and Privacy Policy.';
  const signature = document.createElement('div'); signature.className = 'signature-lines';
  signature.innerHTML = '<span>Applicant signature</span><span>Date</span>';
  declaration.append(declarationHeading, declarationText, signature); sheet.append(declaration);
  document.body.classList.add('print-mode');
  window.setTimeout(() => window.print(), 80);
}

function printCreditAssessment(row, report, isDraft = false) {
  const sheet = document.querySelector('#print-sheet');
  sheet.replaceChildren();
  const header = document.createElement('header'); header.className = 'print-header';
  const logo = document.createElement('img'); logo.src = '/kemlan-logo.png'; logo.alt = 'Kemlan Financing';
  const brand = document.createElement('div');
  const title = document.createElement('h1'); title.textContent = 'Credit risk & fraud report';
  const ref = document.createElement('p'); ref.textContent = `Application ID: ${row.id}`;
  brand.append(title, ref); header.append(logo, brand); sheet.append(header);
  appendCreditAssessmentPrint(sheet, row, report, isDraft);
  const footer = document.createElement('p'); footer.className = 'print-report-footer';
  footer.textContent = `Confidential · Internal underwriting record · Printed ${new Date().toLocaleString('en-JM')}`;
  sheet.append(footer);
  document.body.classList.add('print-mode');
  window.setTimeout(() => window.print(), 80);
}

function printDesk2Assessment(row,report) {
  const sheet = document.querySelector('#print-sheet');
  sheet.replaceChildren();
  const header = document.createElement('header'); header.className = 'print-header';
  const logo = document.createElement('img'); logo.src = '/kemlan-logo.png'; logo.alt = 'Kemlan Financing';
  const brand = document.createElement('div');
  const title = document.createElement('h1'); title.textContent = 'Credit and risk assessment';
  const reference = document.createElement('p'); reference.textContent = `Application ID: ${row.id}`;
  brand.append(title,reference); header.append(logo,brand); sheet.append(header);
  const summary = document.createElement('div'); summary.className = 'print-summary';
  for (const [label,value] of [
    ['Applicant',`${row.first_name || ''} ${row.middle_name || ''} ${row.last_name || ''}`.replace(/\s+/g,' ').trim()],
    ['Submitted',dateTimeLabel(row.created_at)],
    ['Amount requested',`JMD $${Number(row.loan_amount || 0).toLocaleString('en-JM')}`],
    ['Assessment status',report._submitted_at ? 'Sent to Admin' : 'Draft']
  ]) {
    const item = document.createElement('div'); const caption = document.createElement('span'); caption.textContent = label;
    const text = document.createElement('strong'); text.textContent = value; item.append(caption,text); summary.append(item);
  }
  sheet.append(summary);
  for (const sectionData of DESK2_FORM_SECTIONS) {
    const section = document.createElement('section'); section.className = 'print-section print-assessment-section';
    const heading = document.createElement('h2'); heading.textContent = sectionData.title; section.append(heading);
    const grid = document.createElement('dl');
    for (const field of sectionData.fields) {
      const raw = report[field.key];
      const display = field.type === 'currency' && raw !== null && raw !== undefined && raw !== ''
        ? `JMD $${Number(raw).toLocaleString('en-JM')}`
        : Array.isArray(raw) ? raw.join(', ') || 'None selected'
        : raw === null || raw === undefined || raw === '' ? 'Not entered'
        : String(raw);
      const pair = document.createElement('div'); const term = document.createElement('dt'); term.textContent = field.label;
      const value = document.createElement('dd'); value.textContent = display; pair.append(term,value); grid.append(pair);
    }
    section.append(grid); sheet.append(section);
  }
  const footer = document.createElement('p'); footer.className = 'print-report-footer';
  footer.textContent = `Confidential · Internal underwriting record · Printed ${new Date().toLocaleString('en-JM')}`;
  sheet.append(footer);
  document.body.classList.add('print-mode');
  window.setTimeout(() => window.print(),80);
}

function printDesk1VerificationReport(row,report) {
  const sheet = document.querySelector('#print-sheet');
  sheet.replaceChildren();
  const header = document.createElement('header'); header.className = 'print-header';
  const logo = document.createElement('img'); logo.src = '/kemlan-logo.png'; logo.alt = 'Kemlan Financing';
  const brand = document.createElement('div');
  const title = document.createElement('h1'); title.textContent = 'Client relations verification report';
  const reference = document.createElement('p'); reference.textContent = `Application ID: ${row.id}`;
  brand.append(title,reference); header.append(logo,brand); sheet.append(header);
  const summary = document.createElement('div'); summary.className = 'print-summary';
  for (const [label,value] of [
    ['Applicant',`${row.first_name || ''} ${row.middle_name || ''} ${row.last_name || ''}`.replace(/\s+/g,' ').trim()],
    ['Submitted',dateTimeLabel(row.created_at)],
    ['Amount requested',`JMD $${Number(row.loan_amount || 0).toLocaleString('en-JM')}`],
    ['Report status',report._submitted_at ? 'Handed to Desk 2' : 'Draft']
  ]) {
    const item = document.createElement('div'); const caption = document.createElement('span'); caption.textContent = label;
    const valueNode = document.createElement('strong'); valueNode.textContent = value; item.append(caption,valueNode); summary.append(item);
  }
  sheet.append(summary);
  for (const sectionData of DESK1_FORM_SECTIONS) {
    const section = document.createElement('section'); section.className = 'print-section print-assessment-section';
    const heading = document.createElement('h2'); heading.textContent = sectionData.title; section.append(heading);
    const grid = document.createElement('dl');
    for (const field of sectionData.fields) {
      const raw = report[field.key];
      const display = Array.isArray(raw) ? raw.join(', ') || 'None selected' : raw === null || raw === undefined || raw === '' ? 'Not entered' : String(raw);
      const pair = document.createElement('div'); const term = document.createElement('dt'); term.textContent = field.label;
      const value = document.createElement('dd'); value.textContent = display; pair.append(term,value); grid.append(pair);
    }
    section.append(grid); sheet.append(section);
  }
  const aiReview = report.ai_review || row.desk1_verification_report?.ai_review;
  if (aiReview?.report_text || aiReview?.report_data) {
    const section = document.createElement('section'); section.className = 'print-section print-assessment-section';
    const heading = document.createElement('h2'); heading.textContent = 'AI-assisted evidence review · staff verification required';
    section.append(heading);
    const reviewData = getDesk1AiReviewData(aiReview);
    if (reviewData) {
      for (const [title,items] of [['Document observations',reviewData.document_observations],['Public-source findings',reviewData.findings]]) {
        const subheading = document.createElement('h3'); subheading.textContent = title; section.append(subheading);
        if (!Array.isArray(items) || !items.length) { const none=document.createElement('p'); none.textContent=title==='Public-source findings'?'No relevant public-source findings were verified in the search.':'No document observations recorded.'; section.append(none); continue; }
        for (const finding of items) {
          const line = document.createElement('p');
          line.textContent = title === 'Document observations'
            ? `${finding.document || 'Document'}: ${finding.observation || ''}${finding.needs_human_check ? ' (staff verification required)' : ''}`
            : `${finding.source_type || 'Record'}: ${finding.summary || ''}${finding.date ? ` · ${finding.date}` : ''}${finding.identity_evidence ? ` · Identity match: ${finding.identity_evidence}` : ''}${finding.url ? ` · ${finding.url}` : ''}`;
          section.append(line);
        }
      }
      if (reviewData.limitations) { const note=document.createElement('p'); note.textContent=reviewData.limitations; section.append(note); }
    } else {
      const text = document.createElement('p'); text.style.whiteSpace = 'pre-wrap'; text.textContent = aiReview.report_text; section.append(text);
    }
    if (Array.isArray(aiReview.citations) && aiReview.citations.length) {
      const sources = document.createElement('div'); const label = document.createElement('strong'); label.textContent = 'Web sources to verify'; sources.append(label);
      for (const citation of aiReview.citations) { const line = document.createElement('p'); line.textContent = `${citation.title || citation.url}: ${citation.url}`; sources.append(line); }
      section.append(sources);
    }
    sheet.append(section);
  }
  const footer = document.createElement('p'); footer.className = 'print-report-footer';
  footer.textContent = `Confidential · Internal verification record · Printed ${new Date().toLocaleString('en-JM')}`;
  sheet.append(footer);
  document.body.classList.add('print-mode');
  window.setTimeout(() => window.print(),80);
}

function ensureAssigneeControl(id, labelText, anchor, before = false) {
  let field = document.querySelector(`#${id}-field`);
  if (!field) {
    field = document.createElement('label');
    field.id = `${id}-field`;
    field.className = 'assignee-field';
    field.htmlFor = id;
    field.innerHTML = `<span>${safe(labelText)}</span><select id="${id}"></select>`;
    anchor.insertAdjacentElement(before ? 'beforebegin' : 'afterend', field);
  }
  return field.querySelector('select');
}

function populateAssigneeSelect(select, role, selectedId = '') {
  const staff = staffDirectory.filter(user => user.role === role);
  select.replaceChildren(new Option('Send to the desk queue', ''));
  for (const user of staff) {
    const label = `${user.desk_label || 'Administrator'} · ${user.staff_email || 'Staff member'}`;
    select.add(new Option(label, user.user_id, false, user.user_id === selectedId));
  }
}

let workflowDraftTimer = null;
function workflowDraftKey(row = selectedApplication, stage = row?.workflow_stage) {
  if (!row?.id || !currentUserId) return null;
  return `kemlan_workflow_draft_${currentUserId}_${row.id}_${stage || 'desk1_intake'}`;
}
function workflowDraftControls() {
  return [
    ...document.querySelector('#workflow-card').querySelectorAll('input,select,textarea'),
    ...document.querySelector('#admin-status-card').querySelectorAll('input,select,textarea')
  ].filter(input=>input.type!=='file'&&!input.disabled);
}
function persistWorkflowDraft() {
  const key = workflowDraftKey();
  if (!key) return;
  window.clearTimeout(workflowDraftTimer);
  workflowDraftTimer = window.setTimeout(() => {
    try {
      const values = {};
      for (const input of workflowDraftControls()) {
        const name = input.name || input.id;
        if (!name || input.type === 'file' || ['submit','button'].includes(input.type)) continue;
        if (input.type === 'checkbox' || input.type === 'radio') {
          if (!values[name]) values[name] = [];
          if (input.checked) values[name].push(input.value);
        } else values[name] = input.value;
      }
      sessionStorage.setItem(key,JSON.stringify({values,savedAt:Date.now()}));
      const status = document.querySelector('#workflow-draft-status');
      if (status) status.textContent = 'Draft saved automatically in this browser session.';
    } catch {
      const status = document.querySelector('#workflow-draft-status');
      if (status) status.textContent = 'Autosave is unavailable in this browser. Keep this application open while you work.';
    }
  },350);
}
function restoreWorkflowDraft(row,stage) {
  const key = workflowDraftKey(row,stage);
  if (!key) return;
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (!draft?.values || Date.now()-Number(draft.savedAt || 0)>7*24*60*60*1000) { sessionStorage.removeItem(key); return; }
    for (const input of workflowDraftControls()) {
      const name = input.name || input.id;
      if (!name || input.type === 'file' || !(name in draft.values)) continue;
      if (input.type === 'checkbox' || input.type === 'radio') input.checked = (draft.values[name] || []).includes(input.value);
      else input.value = draft.values[name];
    }
    const status = document.querySelector('#workflow-draft-status');
    if (status) status.textContent = 'Your saved draft has been restored from this browser session.';
  } catch { sessionStorage.removeItem(key); }
}
function clearWorkflowDraft(row,stage) {
  const key = workflowDraftKey(row,stage);
  if (key) sessionStorage.removeItem(key);
}
detailsModal.addEventListener('input',persistWorkflowDraft);
detailsModal.addEventListener('change',persistWorkflowDraft);
function scheduleAssessmentSaveForCurrentDesk() {
  if (selectedApplication?.workflow_stage === 'desk1_intake') scheduleDesk1VerificationSave();
  else if (selectedApplication?.workflow_stage === 'desk2_review') scheduleDesk2AssessmentSave();
}
detailsModal.addEventListener('input',event => { if (event.target.closest('#credit-assessment-fields')) scheduleAssessmentSaveForCurrentDesk(); });
detailsModal.addEventListener('change',event => { if (event.target.closest('#credit-assessment-fields')) scheduleAssessmentSaveForCurrentDesk(); });

function configureWorkflow(row) {
  const card = document.querySelector('#workflow-card');
  const stage = row.workflow_stage || 'desk1_intake';
  const assessmentRoot = document.querySelector('#credit-assessment-fields');
  assessmentRoot.hidden = true;
  document.querySelector('#print-credit-assessment').hidden = true;
  card.classList.remove('workflow-card-desk1','workflow-card-desk2');
  const roleStageMatch = (staffRole === 'desk1' && stage === 'desk1_intake') || (staffRole === 'desk2' && stage === 'desk2_review') || (staffRole === 'desk3' && stage === 'desk3_agreement') || (staffRole === 'admin' && stage === 'admin_review');
  const isDeskWorker = staffRole !== 'admin';
  const unassigned = !row.assigned_to;
  const ownsApplication = row.assigned_to === currentUserId;
  const status = applicationStatus(row);
  const terminalWithoutDisbursed = ['rejected','fraud','cancelled','disbursed'].includes(status);
  const assignedToCurrentDesk = (row.current_desk || row.assigned_desk) === staffRole;
  const canStaffReject = isDeskWorker && !row.deleted_at && !terminalWithoutDisbursed && ownsApplication && assignedToCurrentDesk;
  const canDeskCancelKemlan = canStaffReject;
  const canCancelByApplicant = canStaffReject;
  const availableForDesk = isDeskWorker && roleStageMatch && (!row.assigned_to || ownsApplication);
  const eligible = !row.deleted_at && !terminalWithoutDisbursed && (staffRole === 'admin' ? ['desk1_intake','desk2_review','admin_review','desk3_agreement'].includes(stage) : availableForDesk);
  card.hidden = !eligible;
  let claimButton = document.querySelector('#claim-application');
  if (!claimButton) {
    claimButton = document.createElement('button');
    claimButton.id = 'claim-application'; claimButton.type = 'button'; claimButton.className = 'button button-primary claim-application';
    claimButton.textContent = 'Claim application';
    document.querySelector('.detail-actions').insertAdjacentElement('afterbegin', claimButton);
    claimButton.addEventListener('click', () => { if (selectedApplication) void claimDeskApplication(selectedApplication,claimButton); });
  }
  claimButton.hidden = !availableForDesk || !unassigned;
  const workerInputs = [...card.querySelectorAll('textarea,select,input,button')].filter(element => element !== claimButton && element.id !== 'workflow-error');
  workerInputs.forEach(element => { if (element.id !== 'reject-application') element.disabled = false; });
  document.querySelector('#admin-status-card').hidden = staffRole !== 'admin' || Boolean(row.deleted_at);
  const routeCard = document.querySelector('#admin-route-card');
  routeCard.hidden = staffRole !== 'admin' || Boolean(row.deleted_at) || terminalWithoutDisbursed;
  if (staffRole === 'admin' && !row.deleted_at && !terminalWithoutDisbursed) {
    document.querySelector('#admin-route-desk').value = row.current_desk || row.assigned_desk || 'desk1';
    const routeDesk = document.querySelector('#admin-route-desk');
    const routeSelect = ensureAssigneeControl('admin-route-assignee', 'Assign to employee', routeDesk);
    const selectedDesk = routeDesk.value;
    populateAssigneeSelect(routeSelect, selectedDesk, row.current_desk === selectedDesk ? row.assigned_to : '');
  }
  const routeResult = document.querySelector('#admin-route-result');
  routeResult.hidden = true;
  routeResult.textContent = '';
  document.querySelector('.request-document-card').hidden = Boolean(row.deleted_at) || terminalWithoutDisbursed;
  document.querySelector('#delete-detail-application').hidden = staffRole !== 'admin' || Boolean(row.deleted_at);
  const staffDecisionCard = document.querySelector('#staff-decision-card');
  const rejectButton = document.querySelector('#reject-application');
  const fraudButton = document.querySelector('#fraud-application');
  const cancelButton = document.querySelector('#cancel-application');
  const cancellationMenu = document.querySelector('.decision-cancellation-menu');
  staffDecisionCard.hidden = !canStaffReject;
  rejectButton.hidden = !canStaffReject;
  fraudButton.hidden = !canStaffReject;
  cancelButton.hidden = !canCancelByApplicant;
  cancellationMenu.hidden = true;
  const cancelKemlanOption = cancellationMenu.querySelector('[data-cancel-kind="kemlan"]');
  if (cancelKemlanOption) cancelKemlanOption.hidden = !canDeskCancelKemlan;
  rejectButton.disabled = false;
  rejectButton.textContent = 'Reject application';
  const config = {
    desk1: ['Desk 1 · Intake review', 'Complete the client relations verification report and note any document issues. The report autosaves, and missing documents do not block a transfer.', 'Transfer to Desk 2', null],
    desk2_review: ['Desk 2 assessment', 'Use the assessment form to record your review. It saves automatically, and you can send the application to Admin at any time.', 'Send to Admin', null],
    admin: ['Admin · Final decision', 'Review the application and desk notes, then record the final decision. Approved applications can go to Desk 3 for agreement and disbursement.', 'Save admin decision', 'decision'],
    desk3_agreement: ['Desk 3 · Agreement and disbursement', 'Record agreement or disbursement details if available. You can mark the loan disbursed without entering notes.', 'Mark loan as disbursed', null]
  };
  const stageKey = ({ desk1_intake:'desk1', desk2_review:'desk2_review', admin_review:'admin', desk3_agreement:'desk3_agreement' })[stage];
  const key = staffRole === 'admin' ? stageKey : staffRole === 'desk2' ? stage : staffRole === 'desk3' ? stage : staffRole;
  const entry = config[key];
  if (!eligible || !entry) return;
  const canReviewDesk1 = !row.deleted_at && stage === 'desk1_intake' && ['desk1','admin'].includes(staffRole);
  const canReviewAssessment = !row.deleted_at && stage === 'desk2_review' && ['desk2','admin'].includes(staffRole);
  assessmentRoot.hidden = !(canReviewDesk1 || canReviewAssessment);
  if (canReviewDesk1) renderDesk1Verification(row);
  else if (canReviewAssessment) renderDesk2Assessment(row);
  document.querySelector('#workflow-card').classList.toggle('workflow-card-desk2',stage === 'desk2_review');
  document.querySelector('#workflow-card').classList.toggle('workflow-card-desk1',stage === 'desk1_intake');
  document.querySelector('#workflow-title').textContent = entry[0];
  const missing = missingRequiredDocuments(row);
  document.querySelector('#workflow-help').textContent = staffRole === 'admin' && missing.length
    ? `${entry[1]} Missing documents remain marked Incomplete, but do not block a transfer: ${missing.join(', ')}.`
    : entry[1];
  const stageRole = ({ desk1_intake:'desk1', desk2_review:'desk2', desk3_agreement:'desk3' })[stage] || 'admin';
  const notesLabel = document.querySelector('#workflow-notes-label');
  const notesInput = document.querySelector('#workflow-notes');
  notesLabel.hidden = stage === 'desk2_review';
  notesInput.hidden = stage === 'desk2_review';
  document.querySelector('#workflow-draft-status').hidden = stage === 'desk2_review';
  notesLabel.textContent = stage === 'desk2_review' ? 'Desk 2 findings (optional)' : stage === 'desk3_agreement' ? 'Disbursement notes (optional)' : stage === 'desk1_intake' ? 'Intake notes (optional)' : 'Decision note';
  notesInput.placeholder = stageRole === 'desk1' ? 'Add any useful intake details. This is optional.' : stageRole === 'desk2' ? 'Add any findings for Admin. This is optional.' : stageRole === 'desk3' ? 'Add agreement or disbursement details if available. This is optional.' : 'Add any decision context.';
  notesInput.value = row[({ desk1:'desk1_notes', desk2_review:'desk2_assessment_notes', desk2_assessment:'desk2_assessment_notes', admin:'admin_review_notes', desk2_final:'desk2_final_notes', desk3_agreement:'desk3_agreement_notes' })[key]] || '';
  document.querySelector('#advance-workflow').textContent = entry[2];
  document.querySelector('#advance-workflow').disabled = false;
  const handoffRole = stage === 'desk1_intake' ? 'desk2' : stage === 'desk2_review' ? 'admin' : staffRole === 'admin' && stage === 'admin_review' && ['approve','approve_with_conditions'].includes(document.querySelector('#workflow-choice').value) ? 'desk3' : null;
  const handoffAnchor = document.querySelector('#advance-workflow');
  const handoffSelect = ensureAssigneeControl('workflow-assignee', handoffRole === 'admin' ? 'Assign to an administrator (optional)' : 'Assign to a Desk 3 employee (optional)', handoffAnchor, true);
  const handoffField = document.querySelector('#workflow-assignee-field');
  const allowSpecificHandoff = staffRole === 'admin' && handoffRole === 'desk3';
  handoffField.hidden = !allowSpecificHandoff;
  if (allowSpecificHandoff) populateAssigneeSelect(handoffSelect, handoffRole, '');
  const choice = document.querySelector('#workflow-choice');
  const choiceLabel = document.querySelector('#workflow-choice-label');
  const amountLabel = document.querySelector('#workflow-amount-label');
  const amountInput = document.querySelector('#workflow-amount');
  const amountWrap = document.querySelector('#workflow-amount-wrap');
  const termLabel = document.querySelector('#workflow-term-label');
  const termInput = document.querySelector('#workflow-term');
  const hasChoice = entry[3] === 'decision';
  choice.hidden = !hasChoice; choiceLabel.hidden = !hasChoice;
  choice.innerHTML = '';
  if (entry[3] === 'decision') {
    choiceLabel.textContent = 'Administrative decision';
    choice.innerHTML = '<option value="">Choose decision</option><option value="approve">Approve</option><option value="approve_with_conditions">Approve with conditions</option><option value="reject">Decline application</option><option value="fraud">Mark as fraud</option><option value="cancel">Cancel application</option>';
  }
  amountLabel.hidden = true;
  amountWrap.hidden = true;
  amountLabel.textContent = 'Recommended loan amount (JMD)';
  amountInput.max = String(row.loan_amount || '');
  amountInput.value = '';
  termLabel.hidden = true; termInput.hidden = true;
  termInput.value = row.desk2_assessment?.approved_term || row.desk2_assessment?.recommended_term || '';
  restoreWorkflowDraft(row,stage);
}

document.querySelector('#admin-route-desk').addEventListener('change', event => {
  const select = document.querySelector('#admin-route-assignee');
  const field = document.querySelector('#admin-route-assignee-field');
  if (!select || !field) return;
  populateAssigneeSelect(select, event.target.value, '');
  field.querySelector('span').textContent = event.target.value === 'admin' ? 'Assign to administrator' : `Assign to Desk ${event.target.value.slice(-1)} employee`;
});
document.querySelector('#workflow-choice').addEventListener('change', event => {
  const field = document.querySelector('#workflow-assignee-field');
  if (!field || staffRole !== 'admin') return;
  const stage = selectedApplication?.workflow_stage || 'desk1_intake';
  const targetRole = stage === 'admin_review' && ['approve','approve_with_conditions'].includes(event.target.value) ? 'desk3' : null;
  field.hidden = !targetRole;
  field.querySelector('span').textContent = 'Assign to a Desk 3 employee (optional)';
  if (targetRole) populateAssigneeSelect(document.querySelector('#workflow-assignee'), targetRole, '');
});

document.querySelector('#admin-route-application').addEventListener('click', async event => {
  if (!selectedApplication || staffRole !== 'admin') return;
  const button = event.currentTarget;
  const result = document.querySelector('#admin-route-result');
  const desk = document.querySelector('#admin-route-desk').value;
  const routeAssignee = document.querySelector('#admin-route-assignee')?.value || null;
  button.disabled = true;
  result.hidden = true;
  try {
    const response = await fetch(`${URL}/rest/v1/rpc/assign_application_owner`, {
      method: 'POST',
      headers: { apikey: KEY, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_application_id: selectedApplication.id, p_current_desk: desk, p_assigned_to: routeAssignee })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.message || 'Could not reassign this application. Apply the admin routing migration in Supabase, then try again.');
    const recipient = routeAssignee ? staffDirectory.find(user => user.user_id === routeAssignee) : null;
    const deskNames = {desk1:'Desk 1 team',desk2:'Desk 2 team',desk3:'Desk 3 team',admin:'Admin team'};
    result.textContent = `Application sent to ${recipient ? `${recipient.desk_label || 'staff member'}${recipient.staff_email ? ` (${recipient.staff_email})` : ''}` : deskNames[desk]}. Its status was not changed.`;
    result.hidden = false;
    await loadApplications();
    selectedApplication = applicationRows.find(row => row.id === selectedApplication.id) || selectedApplication;
    showDetails(selectedApplication);
  } catch (error) {
    result.textContent = error.message;
    result.hidden = false;
    result.classList.add('error');
  } finally { button.disabled = false; }
});

document.querySelector('#advance-workflow').addEventListener('click', async event => {
  if (!selectedApplication) return;
  const button = event.currentTarget;
  const error = document.querySelector('#workflow-error'); error.hidden = true;
  let notes = document.querySelector('#workflow-notes').value.trim();
  const selected = document.querySelector('#workflow-choice').value;
  const stage = selectedApplication.workflow_stage || 'desk1_intake';
  const assigneeSelect = document.querySelector('#workflow-assignee');
  const assignedTo = staffRole === 'admin' && stage === 'admin_review' && ['approve','approve_with_conditions'].includes(selected)
    ? (assigneeSelect?.value || null)
    : null;
  let rpc;
  let rpcBody;
  if (stage === 'desk1_intake' && ['desk1','admin'].includes(staffRole)) {
    rpc = 'transfer_desk1_application_to_desk2';
    rpcBody = { p_application_id:selectedApplication.id,p_notes:notes || null,p_assigned_to:assignedTo };
  } else if (stage === 'desk2_review' && ['desk2','admin'].includes(staffRole)) {
    rpc = 'submit_desk2_application_to_admin';
    const assessmentRecommendation = collectDesk2Assessment().recommendation;
    const storedRecommendation = ({approve_with_conditions:'approve',refer:'review'})[assessmentRecommendation] || assessmentRecommendation || null;
    rpcBody = { p_application_id:selectedApplication.id,p_notes:null,p_recommendation:storedRecommendation,p_assigned_to:assignedTo };
  } else if (stage === 'admin_review' && staffRole === 'admin') {
    if (!selected) { error.textContent = 'Choose an admin decision, or use “Send to a desk” to route the application without changing its status.'; error.hidden = false; return; }
    const reasonStatus = ({ reject:'rejected', fraud:'fraud', cancel:'cancelled' })[selected];
    if (reasonStatus) {
      const choice = await chooseDecisionReason(reasonStatus);
      if (!choice) return;
      notes = choice.note;
    }
    rpc = 'admin_decide_application';
    rpcBody = { p_application_id:selectedApplication.id,p_decision:selected,p_notes:notes || null,p_assigned_to:assignedTo };
  } else if (stage === 'desk3_agreement' && ['desk3','admin'].includes(staffRole)) {
    rpc = 'mark_application_disbursed';
    rpcBody = { p_application_id:selectedApplication.id,p_notes:notes || null };
  } else {
    error.textContent = 'This application is not at a workflow stage you can update. Use Admin → Send to a desk to reassign it.';
    error.hidden = false;
    return;
  }
  button.disabled = true;
  try {
    if (rpc === 'transfer_desk1_application_to_desk2') {
      await flushDesk1VerificationDraft();
      await confirmDesk1AiReviewForHandoff();
    }
    if (rpc === 'submit_desk2_application_to_admin') await flushDesk2AssessmentDraft();
    const response = await fetch(`${URL}/rest/v1/rpc/${rpc}`, { method:'POST', headers:{ apikey:KEY, Authorization:`Bearer ${accessToken}`, 'Content-Type':'application/json' }, body:JSON.stringify(rpcBody) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error([result.message,result.details,result.hint].filter(Boolean).join(' · ') || 'Could not update this application. Check the latest desk workflow migration in Supabase.');
    if (rpc === 'admin_decide_application' && selected === 'reject') await sendRejectionEmailIfNeeded(selectedApplication.id, 'rejected');
    if (rpc === 'admin_decide_application' && selected === 'fraud') await sendAutomaticStatusEmailIfNeeded(selectedApplication.id,'fraud');
    if (rpc === 'admin_decide_application' && selected === 'cancel' && notes.startsWith('Cancelled at applicant request.')) await sendApplicantCancellationEmailIfNeeded(selectedApplication.id);
    clearWorkflowDraft(selectedApplication,stage);
    await loadApplications();
    detailsModal.close();
  } catch (cause) { error.textContent = cause.message; error.hidden = false; }
  finally { button.disabled = false; }
});

async function saveStaffDecision(status, note, button, emailEventType = null) {
  if (!selectedApplication) return;
  const error = document.querySelector('#staff-decision-error');
  error.hidden = true;
  button.disabled = true;
  try {
    const response = await fetch(`${URL}/rest/v1/rpc/set_application_status`, {
      method: 'POST', headers: { apikey: KEY, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_application_id: selectedApplication.id, p_status: status, p_notes: note || null })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || `Could not ${status} this application. Apply the latest staff status migration, then retry.`);
    const applicationId = selectedApplication.id;
    selectedApplication.status = status;
    detailsModal.close();
    if (status === 'rejected') await sendRejectionEmailIfNeeded(applicationId, status);
    if (status === 'fraud') await sendAutomaticStatusEmailIfNeeded(applicationId,status);
    if (emailEventType === 'applicant_cancelled') await sendApplicantCancellationEmailIfNeeded(applicationId);
    await loadApplications();
  } catch (cause) { error.textContent = cause.message; error.hidden = false; }
  finally { button.disabled = false; }
}

document.querySelector('#reject-application').addEventListener('click', async event => {
  const button = event.currentTarget;
  const choice = await chooseDecisionReason('rejected');
  if (choice) await saveStaffDecision('rejected',choice.note,button,choice.emailEventType);
});
document.querySelector('#fraud-application').addEventListener('click', async event => {
  const button = event.currentTarget;
  const choice = await chooseDecisionReason('fraud');
  if (choice) await saveStaffDecision('fraud',choice.note,button,choice.emailEventType);
});
document.querySelector('#cancel-application').addEventListener('click', () => {
  const menu = document.querySelector('.decision-cancellation-menu');
  menu.hidden = !menu.hidden;
});
document.querySelectorAll('.decision-cancellation-menu [data-cancel-kind]').forEach(option => option.addEventListener('click', async event => {
  const button = event.currentTarget;
  const kind = button.dataset.cancelKind;
  document.querySelector('.decision-cancellation-menu').hidden = true;
  const choice = await chooseDecisionReason('cancelled',kind);
  if (choice) await saveStaffDecision('cancelled',choice.note,button,choice.emailEventType);
}));

document.querySelector('#save-detail-status').addEventListener('click', async event => {
  if (!selectedApplication) return;
  const button = event.currentTarget;
  const value = document.querySelector('#detail-status').value;
  let notes = document.querySelector('#detail-status-note').value.trim();
  let cancellationEmail = false;
  if (['rejected','fraud','cancelled'].includes(value)) {
    const choice = await chooseDecisionReason(value);
    if (!choice) return;
    notes = choice.note;
    cancellationEmail = choice.emailEventType === 'applicant_cancelled';
  }
  const validation = validateStatusTransition(applicationStatus(selectedApplication), value, { role: staffRole, note: notes });
  if (!validation.ok) { showError(validation.error); return; }
  if (validation.noChange) { detailsModal.close(); return; }
  button.disabled = true;
  try {
    const response = await fetch(`${URL}/rest/v1/rpc/set_application_status`, {
      method: 'POST', headers: { apikey: KEY, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_application_id: selectedApplication.id, p_status: value, p_notes: notes || null })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || 'Could not update this application. Apply the central status migration, then try again.');
    selectedApplication.status = value;
    await sendRejectionEmailIfNeeded(selectedApplication.id, value);
    await sendAutomaticStatusEmailIfNeeded(selectedApplication.id, value);
    if (cancellationEmail) await sendApplicantCancellationEmailIfNeeded(selectedApplication.id);
    clearWorkflowDraft(selectedApplication,applicationWorkflowStage(selectedApplication));
    await loadApplications();
    showDetails(selectedApplication);
  } catch (error) { showError(error.message); }
  finally { button.disabled = false; }
});

document.querySelector('#delete-detail-application').addEventListener('click', async event => {
  if (!selectedApplication) return;
  const button = event.currentTarget;
  if (await deleteApplication(selectedApplication, button)) detailsModal.close();
});

window.addEventListener('afterprint', () => document.body.classList.remove('print-mode'));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refreshDashboardData();
});

document.querySelector('#transfer-notifications-toggle').addEventListener('click', () => {
  const panel = document.querySelector('#transfer-notifications-panel');
  panel.hidden = !panel.hidden;
  document.querySelector('#transfer-notifications-toggle').setAttribute('aria-expanded', String(!panel.hidden));
  if (!panel.hidden) void refreshTransferNotifications();
});
document.addEventListener('click', event => {
  const wrap = document.querySelector('.notification-wrap');
  if (wrap && !wrap.contains(event.target)) {
    document.querySelector('#transfer-notifications-panel').hidden = true;
    document.querySelector('#transfer-notifications-toggle').setAttribute('aria-expanded','false');
  }
});

function clearInactivityTimers() {
  window.clearTimeout(idleWarningTimer);
  window.clearTimeout(idleLogoutTimer);
  idleWarningTimer = null;
  idleLogoutTimer = null;
  const dialog = document.querySelector('#idle-warning-dialog');
  if (dialog?.open) dialog.close();
}

function resetInactivityTimer() {
  clearInactivityTimers();
  if (!accessToken || dashboard.hidden) return;
  idleWarningTimer = window.setTimeout(() => {
    const dialog = document.querySelector('#idle-warning-dialog');
    if (dialog && !dialog.open) dialog.showModal();
    idleLogoutTimer = window.setTimeout(() => { void signOutStaff(true); }, IDLE_WARNING_MS);
  }, IDLE_TIMEOUT_MS - IDLE_WARNING_MS);
}

async function signOutStaff(idleLogout = false) {
  clearInactivityTimers();
  const flushes = Promise.allSettled([flushDesk1VerificationDraft(), flushDesk2AssessmentDraft()]);
  await Promise.race([flushes, new Promise(resolve => window.setTimeout(resolve, 5000))]);
  sessionStorage.removeItem('kemlan_admin_session');
  sessionStorage.removeItem('kemlan_admin_refresh_token');
  sessionStorage.removeItem('kemlan_admin_token_expiry');
  accessToken = null; refreshToken = null; accessTokenExpiresAt = 0; staffRole = null; currentUserId = null;
  setSignedIn(false);
  notificationSnapshotReady = false; seenTransferNotificationIds.clear();
  if (idleLogout) showError('You were signed out after 30 minutes without activity. Sign in again to continue.');
}

document.querySelector('#continue-session')?.addEventListener('click', async () => {
  const button = document.querySelector('#continue-session');
  button.disabled = true;
  try {
    await ensureFreshStaffToken(true);
    resetInactivityTimer();
  } catch { await signOutStaff(true); }
  finally { button.disabled = false; }
});
document.querySelector('#idle-warning-dialog')?.addEventListener('cancel', event => event.preventDefault());
for (const eventName of ['keydown','pointerdown','touchstart','wheel','input']) {
  document.addEventListener(eventName, () => {
    const idleDialog = document.querySelector('#idle-warning-dialog');
    if (accessToken && !idleDialog?.open) resetInactivityTimer();
  }, { passive: eventName === 'touchstart' || eventName === 'wheel' });
}

function tokenExpiryFromJwt(token) {
  try {
    const encoded = token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/');
    const payload = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4,'=')));
    return Number(payload.exp) * 1000 || 0;
  } catch { return 0; }
}

function saveStaffSession(session) {
  accessToken = session.access_token;
  refreshToken = session.refresh_token || refreshToken;
  accessTokenExpiresAt = Number(session.expires_at) ? Number(session.expires_at) * 1000
    : Date.now() + (Number(session.expires_in) || 3600) * 1000;
  sessionStorage.setItem('kemlan_admin_session', accessToken);
  if (refreshToken) sessionStorage.setItem('kemlan_admin_refresh_token', refreshToken);
  sessionStorage.setItem('kemlan_admin_token_expiry', String(accessTokenExpiresAt));
}

async function fetchStaffSignInRequest(url, options, label, timeoutMs = 15000) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`${label} timed out. Check your connection and try again.`);
    if (error instanceof TypeError) throw new Error(`Could not reach Supabase during ${label.toLowerCase()}. Check the Supabase URL and browser connection.`);
    throw error;
  } finally { window.clearTimeout(timeout); }
}

async function ensureFreshStaffToken(force = false) {
  if (!accessToken) throw new Error('Your staff session has expired. Please sign in again.');
  if (!accessTokenExpiresAt) accessTokenExpiresAt = tokenExpiryFromJwt(accessToken);
  if (!force && (!accessTokenExpiresAt || accessTokenExpiresAt > Date.now() + 60000)) return;
  if (!refreshToken) {
    if (accessTokenExpiresAt > Date.now()) return;
    throw new Error('Your staff session has expired. Please sign in again.');
  }
  if (tokenRefreshInFlight) return tokenRefreshInFlight;
  tokenRefreshInFlight = (async () => {
    const response = await fetchStaffSignInRequest(`${URL}/auth/v1/token?grant_type=refresh_token`, {
      method:'POST',headers:{apikey:KEY,'Content-Type':'application/json'},
      body:JSON.stringify({refresh_token:refreshToken})
    }, 'Session refresh');
    const session = await response.json().catch(()=>({}));
    if (!response.ok || !session.access_token) {
      sessionStorage.removeItem('kemlan_admin_session');
      sessionStorage.removeItem('kemlan_admin_refresh_token');
      sessionStorage.removeItem('kemlan_admin_token_expiry');
      accessToken = null; refreshToken = null; accessTokenExpiresAt = 0;
      staffRole = null; currentUserId = null; setSignedIn(false);
      throw new Error('Your staff session expired. Please sign in again.');
    }
    saveStaffSession(session);
  })();
  try { await tokenRefreshInFlight; }
  finally { tokenRefreshInFlight = null; }
}

async function signInWithToken(tokenOrSession) {
  if (typeof tokenOrSession === 'string') {
    accessToken = tokenOrSession;
    refreshToken = sessionStorage.getItem('kemlan_admin_refresh_token');
    accessTokenExpiresAt = Number(sessionStorage.getItem('kemlan_admin_token_expiry')) || tokenExpiryFromJwt(accessToken);
  } else if (tokenOrSession?.access_token) {
    saveStaffSession(tokenOrSession);
  } else {
    throw new Error('Your staff session could not be read. Please sign in again.');
  }
  try {
    await ensureFreshStaffToken();
    const roleResponse = await fetchStaffSignInRequest(`${URL}/rest/v1/rpc/current_staff_profile`, { method:'POST', headers:{ apikey:KEY, Authorization:`Bearer ${accessToken}`, 'Content-Type':'application/json' }, body:'{}' }, 'Staff profile check');
    if (!roleResponse.ok) {
      const roleError = await roleResponse.json().catch(()=>({}));
      throw new Error(roleError.message || 'Could not load your staff profile. Apply the latest Supabase staff-access migration, then sign in again.');
    }
    const profileRows = await roleResponse.json();
    const profile = Array.isArray(profileRows) ? profileRows[0] : profileRows;
    if (!profile?.user_id) throw new Error('This account has no Kemlan staff role. Ask an administrator to assign your role in Supabase.');
    staffRole = profile.role; staffLane = profile.desk_label || null; currentUserId = profile.user_id;
    if (!staffRole) throw new Error('This account is not assigned to an admin or desk role. Ask the administrator to send a new invitation.');
    if (isAdminWorkspace && staffRole !== 'admin') { window.location.replace('/staff'); return; }
    if (!isAdminWorkspace && staffRole === 'admin') { window.location.replace('/admin.html'); return; }
    staffDirectory = [];
    applicationRows = [];
    document.querySelector('#applications-body').replaceChildren();
    const emptyState = document.querySelector('#empty-state');
    setSignedIn(true);
    setAdminPage(!isAdminWorkspace && staffRole !== 'admin' && location.pathname === '/staff/claimed' ? 'desk' : 'dashboard', { desk: staffRole });
    emptyState.textContent = 'Loading applications…';
    emptyState.hidden = false;
    void (async () => {
      if (staffRole === 'admin') {
        try {
          const rosterResponse = await fetchStaffSignInRequest(`${URL}/rest/v1/rpc/list_staff_directory`, { method:'POST', headers:{ apikey:KEY, Authorization:`Bearer ${accessToken}`, 'Content-Type':'application/json' }, body:'{}' }, 'Staff directory load');
          if (!rosterResponse.ok) throw new Error('Could not load staff access. Apply the latest Supabase staff-access migration.');
          staffDirectory = await rosterResponse.json();
        } catch (error) { showError(error.message || 'Could not load staff access.'); }
      }
      await refreshDashboardData();
    })();
  }
  catch (error) {
    sessionStorage.removeItem('kemlan_admin_session'); sessionStorage.removeItem('kemlan_admin_refresh_token'); sessionStorage.removeItem('kemlan_admin_token_expiry');
    accessToken = null; refreshToken = null; accessTokenExpiresAt = 0; staffRole = null; staffLane = null; currentUserId = null;
    setSignedIn(false); showError(error.message || 'Could not sign in. Check your staff email and password.');
  }
}

loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!URL || !KEY) return showError('Admin database is not configured yet. Add the Supabase settings to .env.local.');
  errorBox.hidden = true;
  const button = loginForm.querySelector('button'); button.disabled = true; button.textContent = 'Signing in…';
  const form = new FormData(loginForm);
  try {
    const response = await fetchStaffSignInRequest(`${URL}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: String(form.get('email') || '').trim(), password: form.get('password') }) }, 'Sign-in request');
    const session = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(session.msg || session.message || session.error_description || session.error || 'Sign in failed. Check your staff email and password.');
    await signInWithToken(session);
  } catch (error) { showError(error.message); }
  finally { button.disabled = false; button.innerHTML = 'Sign in <span>→</span>'; }
});

signout.addEventListener('click', () => { void signOutStaff(false); });
document.querySelector('#invite-role').addEventListener('change', event => {
  const role = event.target.value;
  const email = document.querySelector('#invite-email');
  const laneField = document.querySelector('#invite-lane-field');
  const laneInput = document.querySelector('#invite-desk-label');
  if (role === 'admin') {
    laneField.hidden = true; laneInput.required = false; laneInput.value = '';
    email.value = ''; email.readOnly = false; email.placeholder = 'manager@kemlanfinancing.com';
  } else {
    laneField.hidden = false; laneInput.required = true;
    const existing = new Set(staffDirectory.filter(user => user.role === role).map(user => user.desk_label));
    let suffix = 65; while (existing.has(`Desk ${role.slice(-1)}${String.fromCharCode(suffix)}`) && suffix < 90) suffix++;
    laneInput.value = `Desk ${role.slice(-1)}${String.fromCharCode(suffix)}`;
    email.readOnly = false; email.value = `${role}${String.fromCharCode(suffix).toLowerCase()}@kemlanfinancing.com`; email.placeholder = `${role}${String.fromCharCode(suffix).toLowerCase()}@kemlanfinancing.com`;
  }
});
document.querySelector('#invite-desk-label').addEventListener('input', event => {
  const role = document.querySelector('#invite-role').value;
  const match = new RegExp(`^Desk ${role.slice(-1)}([A-Z])$`).exec(event.target.value.trim());
  if (role !== 'admin' && match) document.querySelector('#invite-email').value = `${role}${match[1].toLowerCase()}@kemlanfinancing.com`;
});
document.querySelector('#invite-role').dispatchEvent(new Event('change'));
inviteToggle.addEventListener('click', () => {
  inviteCard.hidden = !inviteCard.hidden;
  inviteToggle.setAttribute('aria-expanded', String(!inviteCard.hidden));
  if (!inviteCard.hidden) inviteForm.querySelector('input').focus();
});
inviteForm.addEventListener('submit', async event => {
  event.preventDefault();
  inviteStatus.classList.remove('error');
  inviteStatus.textContent = '';
  const button = inviteForm.querySelector('button');
  button.disabled = true;
  button.textContent = 'Creating account…';
  const formData = new FormData(inviteForm);
  const email = formData.get('email');
  const role = formData.get('role');
  try {
    const response = await fetch('/api/staff-create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ email, password: formData.get('password'), role, deskLabel: formData.get('deskLabel') || null })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not create the staff account. Please try again.');
    inviteStatus.textContent = `Staff account created for ${email}. Share the initial password with them securely.`;
    inviteForm.reset();
    document.querySelector('#invite-role').dispatchEvent(new Event('change'));
    if (activePage === 'staff') loadStaffUsers();
  } catch (error) {
    inviteStatus.textContent = error.message;
    inviteStatus.classList.add('error');
  } finally {
    button.disabled = false;
    button.textContent = 'Create account';
  }
});
document.querySelector('#close-modal').addEventListener('click', async () => {
  if (selectedApplication?.workflow_stage === 'desk1_intake') await flushDesk1VerificationDraft();
  if (selectedApplication?.workflow_stage === 'desk2_review') await flushDesk2AssessmentDraft();
  detailsModal.close();
});
detailsModal.addEventListener('click', event => { if (event.target === detailsModal) detailsModal.close(); });
documentRequestButton.addEventListener('click', async () => {
  if (!selectedApplication) return;
  const status = document.querySelector('#document-request-status');
  documentRequestButton.disabled = true;
  documentRequestButton.textContent = 'Creating secure link…';
  status.hidden = true;
  try {
    const response = await fetch('/api/document-upload-request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ applicationId: selectedApplication.id })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Could not create an upload link.');
    document.querySelector('#document-request-url').value = result.url;
    document.querySelector('#document-request-expiry').textContent = `Expires ${dateTimeLabel(result.expiresAt)}. Creating a new link will deactivate the previous one.`;
    document.querySelector('#document-request-result').hidden = false;
    initializeUploadDeliveryActions();
    documentRequestButton.textContent = 'Create a new link';
  } catch (error) {
    status.textContent = error.message;
    status.hidden = false;
    documentRequestButton.textContent = 'Try again';
  } finally {
    documentRequestButton.disabled = false;
  }
});

function initializeUploadDeliveryActions() {
  const result = document.querySelector('#document-request-result');
  let actions = result.querySelector('.upload-delivery-actions');
  if (!actions) {
    actions = document.createElement('div'); actions.className = 'upload-delivery-actions';
    for (const [channel,label] of [['whatsapp','Send to WhatsApp'],['email','Send to email']]) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'button button-primary'; button.textContent = label;
      button.addEventListener('click', async () => {
        const status = document.querySelector('#document-request-status');
        if (!selectedApplication) return;
        button.disabled = true; status.hidden = false; status.textContent = `Sending to ${channel === 'email' ? 'email' : 'WhatsApp'}…`;
        try {
          const response = await fetch('/api/send-document-upload-link', {method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${accessToken}`},body:JSON.stringify({applicationId:selectedApplication.id,channel,url:document.querySelector('#document-request-url').value})});
          const body = await response.json().catch(()=>({}));
          if (!response.ok) throw new Error(body.error || 'The message could not be sent.');
          status.textContent = channel === 'email' ? 'Upload link sent to the applicant’s email.' : 'Upload link sent to the applicant’s WhatsApp.';
        } catch (error) { status.textContent = error.message; }
        finally { button.disabled = false; }
      });
      actions.append(button);
    }
    result.append(actions);
  }
}
document.querySelector('#copy-document-request').addEventListener('click', async event => {
  const input = document.querySelector('#document-request-url');
  const button = event.currentTarget;
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    input.focus(); input.select(); document.execCommand('copy');
  }
  button.textContent = 'Copied';
  window.setTimeout(() => { button.textContent = 'Copy'; }, 1800);
});
document.querySelector('#close-document-preview').addEventListener('click', () => documentPreviewModal.close());
documentPreviewModal.addEventListener('click', event => { if (event.target === documentPreviewModal) documentPreviewModal.close(); });
documentPreviewModal.addEventListener('close', () => {
  document.querySelector('#document-preview-content').replaceChildren();
});
async function refreshFromButton(button) {
  if (dashboardRefreshInProgress) return;
  const originalLabel = button.innerHTML;
  button.disabled = true;
  button.textContent = 'Refreshing…';
  try { await refreshDashboardData(); }
  finally { button.innerHTML = originalLabel; button.disabled = false; }
}
document.querySelector('#refresh').addEventListener('click', event => { void refreshFromButton(event.currentTarget); });
document.querySelector('#refresh-desk-activity').addEventListener('click', event => { void refreshFromButton(event.currentTarget); });
document.querySelector('#application-search').addEventListener('input', filterApplications);
document.querySelector('#status-filter').addEventListener('change', filterApplications);
document.querySelector('#source-filter').addEventListener('change', filterApplications);
document.querySelector('#filter-applications').addEventListener('click', filterApplications);
const filtersPanel = document.querySelector('#application-filters');
const filtersToggle = document.querySelector('#toggle-application-filters');
filtersToggle?.addEventListener('click', () => {
  const open = filtersPanel?.hidden === true;
  if (filtersPanel) filtersPanel.hidden = !open;
  filtersToggle.setAttribute('aria-expanded', String(open));
  filtersToggle.textContent = open ? '⌕ Hide search & filters' : '⌕ Search & filters';
  if (open) document.querySelector('#application-search')?.focus();
});
document.querySelector('#clear-filters').addEventListener('click', () => {
  document.querySelector('#application-search').value = '';
  document.querySelector('#status-filter').value = activePage === 'applications' ? document.querySelector('.sidebar-nav [data-page="applications"].active')?.dataset.status || 'all' : 'all';
  document.querySelector('#source-filter').value = activePage === 'applications' ? document.querySelector('.sidebar-nav [data-page="applications"].active')?.dataset.source || 'all' : 'all';
  document.querySelector('#from-date').value = '';
  document.querySelector('#to-date').value = '';
  currentPage = 1;
  filterApplications();
});
document.querySelector('#view-qr-applications').addEventListener('click', () => setAdminPage('applications', { source: 'qr' }));
document.querySelector('#review-pending').addEventListener('click', () => setAdminPage('applications', { status: 'processing' }));
document.querySelector('#show-completed').addEventListener('click', () => setAdminPage('applications', { status: 'completed' }));
document.querySelector('#refresh-financials').addEventListener('click', async () => { await loadApplications(); setAdminPage('financials'); });
document.querySelectorAll('.sidebar-nav [data-page]').forEach(button => button.addEventListener('click', () => {
  const page = button.dataset.page;
  setAdminPage(page, { status: button.dataset.status, source: button.dataset.source, stage: button.dataset.stage, desk: button.dataset.desk });
}));
window.addEventListener('popstate', () => {
  if (!isAdminWorkspace && staffRole !== 'admin') {
    setAdminPage(location.pathname === '/staff/claimed' ? 'desk' : 'dashboard', { desk: staffRole });
  }
});
document.querySelector('#previous-page').addEventListener('click', () => { currentPage = Math.max(1, currentPage - 1); filterApplications(); });
document.querySelector('#next-page').addEventListener('click', () => { currentPage += 1; filterApplications(); });
document.querySelector('#refresh-staff').addEventListener('click', loadStaffUsers);
const session = sessionStorage.getItem('kemlan_admin_session');
if (session && URL && KEY) signInWithToken(session);
