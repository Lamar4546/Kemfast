export const APPLICATION_STATUSES = Object.freeze([
  'new', 'incomplete', 'processing', 'approved', 'rejected', 'fraud', 'cancelled', 'disbursed'
]);

export const ACTIVE_APPLICATION_STATUSES = new Set(['new', 'incomplete', 'processing']);
export const CLOSED_APPLICATION_STATUSES = new Set(['approved', 'rejected', 'fraud', 'cancelled', 'disbursed']);

const EMPTY_COUNTS = () => Object.fromEntries(APPLICATION_STATUSES.map(status => [status, 0]));

export function applicationStatus(row) {
  if (!row || row.deleted_at) return row?.deleted_at ? 'deleted' : 'new';
  return row.status === 'pending_approval' ? 'processing' : (APPLICATION_STATUSES.includes(row.status) ? row.status : 'new');
}

export function applicationWorkflowStage(row) {
  if (!row || row.deleted_at) return 'complete';
  const stage = row.workflow_stage || 'desk1_intake';
  if (stage !== 'complete' || !ACTIVE_APPLICATION_STATUSES.has(applicationStatus(row))) return stage;
  if (applicationStatus(row) === 'incomplete' || applicationStatus(row) === 'new') return 'desk1_intake';
  return ({ desk2: 'desk2_review', admin: 'admin_review', desk3: 'desk3_agreement' })[row.current_desk || row.assigned_desk] || 'desk1_intake';
}

export function isActiveApplication(row) {
  return !row?.deleted_at && ACTIVE_APPLICATION_STATUSES.has(applicationStatus(row));
}

export function shouldShowOnMainDashboard(row) {
  return isActiveApplication(row);
}

export function summarizeApplications(rows) {
  const counts = EMPTY_COUNTS();
  let deleted = 0;
  let requestedTotal = 0;
  let qrTotal = 0;
  for (const row of rows || []) {
    if (row.deleted_at) {
      deleted++;
      continue;
    }
    counts[applicationStatus(row)]++;
    requestedTotal += Number(row.loan_amount) || 0;
    if (row.application_source === 'qr') qrTotal++;
  }
  return {
    counts,
    deleted,
    total: Object.values(counts).reduce((sum, count) => sum + count, 0),
    active: counts.new + counts.incomplete + counts.processing,
    requestedTotal,
    qrTotal
  };
}

const NORMAL_TRANSITIONS = Object.freeze({
  new: new Set(['incomplete', 'processing', 'rejected']),
  incomplete: new Set(['processing', 'rejected']),
  processing: new Set(['approved', 'rejected', 'fraud', 'cancelled']),
  approved: new Set(['disbursed', 'cancelled'])
});

export function validateStatusTransition(oldStatus, newStatus, { role = null, note = '' } = {}) {
  const from = oldStatus === 'pending_approval' ? 'processing' : oldStatus;
  const reasonRequired = ['rejected', 'fraud', 'cancelled'].includes(newStatus)
    || (CLOSED_APPLICATION_STATUSES.has(from) && ACTIVE_APPLICATION_STATUSES.has(newStatus));
  if (!APPLICATION_STATUSES.includes(newStatus)) return { ok: false, error: 'Choose a valid application status.' };
  if (from === newStatus) return { ok: true, noChange: true };
  if (reasonRequired && !String(note || '').trim()) return { ok: false, error: `Add a reason before changing the status to ${newStatus}.` };
  if (CLOSED_APPLICATION_STATUSES.has(from) && ACTIVE_APPLICATION_STATUSES.has(newStatus)) {
    return role === 'admin'
      ? { ok: true, reopening: true }
      : { ok: false, error: 'Only an administrator can reopen a closed application.' };
  }
  if (!NORMAL_TRANSITIONS[from]?.has(newStatus)) return { ok: false, error: `Cannot change application status from ${from} to ${newStatus}.` };
  if (newStatus === 'approved' && role !== 'admin') return { ok: false, error: 'Only an administrator can approve an application.' };
  if (newStatus === 'disbursed' && !['admin', 'desk3'].includes(role)) return { ok: false, error: 'Only Desk 3 or an administrator can mark a loan disbursed.' };
  if (newStatus === 'rejected' && !['admin', 'desk1'].includes(role)) return { ok: false, error: 'Only Desk 1 or an administrator can reject an application.' };
  if (['fraud', 'cancelled'].includes(newStatus) && role !== 'admin') return { ok: false, error: 'Only an administrator can set this status.' };
  return { ok: true };
}
