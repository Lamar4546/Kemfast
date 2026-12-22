export const APPLICATION_STATUSES = Object.freeze([
  'completed', 'incomplete', 'processing', 'approved', 'rejected', 'fraud', 'cancelled', 'disbursed'
]);

export const ACTIVE_APPLICATION_STATUSES = new Set(['completed', 'incomplete', 'processing']);
export const CLOSED_APPLICATION_STATUSES = new Set(['approved', 'rejected', 'fraud', 'cancelled', 'disbursed']);

const EMPTY_COUNTS = () => Object.fromEntries(APPLICATION_STATUSES.map(status => [status, 0]));

export function applicationStatus(row) {
  if (!row || row.deleted_at) return row?.deleted_at ? 'deleted' : 'completed';
  const rawStatus = String(row.status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (rawStatus === 'pending_approval') return 'processing';
  if (rawStatus === 'new') return 'completed';
  return APPLICATION_STATUSES.includes(rawStatus) ? rawStatus : 'completed';
}

export function applicationWorkflowStage(row) {
  if (!row || row.deleted_at) return 'complete';
  const stage = row.workflow_stage || 'desk1_intake';
  if (stage !== 'complete' || !ACTIVE_APPLICATION_STATUSES.has(applicationStatus(row))) return stage;
  if (applicationStatus(row) === 'incomplete' || applicationStatus(row) === 'completed') return 'desk1_intake';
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
  const requestedByStatus = Object.fromEntries(APPLICATION_STATUSES.map(status => [status, 0]));
  let qrTotal = 0;
  for (const row of rows || []) {
    if (row.deleted_at) {
      deleted++;
      continue;
    }
    const status = applicationStatus(row);
    counts[status]++;
    requestedByStatus[status] += Number(row.loan_amount) || 0;
    if (row.application_source === 'qr') qrTotal++;
  }
  return {
    counts,
    deleted,
    total: Object.values(counts).reduce((sum, count) => sum + count, 0),
    active: counts.completed + counts.incomplete + counts.processing,
    requestedTotal: Object.values(requestedByStatus).reduce((sum, amount) => sum + amount, 0),
    requestedByStatus,
    qrTotal
  };
}

const NORMAL_TRANSITIONS = Object.freeze({
  completed: new Set(['processing', 'rejected', 'fraud', 'cancelled']),
  incomplete: new Set(['completed', 'rejected', 'fraud', 'cancelled']),
  processing: new Set(['approved', 'rejected', 'fraud', 'cancelled']),
  approved: new Set(['disbursed', 'cancelled', 'rejected'])
});

export function validateStatusTransition(oldStatus, newStatus, { role = null, note = '' } = {}) {
  const from = oldStatus === 'pending_approval' ? 'processing' : oldStatus === 'new' ? 'completed' : oldStatus;
  const reasonRequired = ['rejected', 'fraud', 'cancelled'].includes(newStatus)
    || (newStatus !== 'processing' && CLOSED_APPLICATION_STATUSES.has(from) && ACTIVE_APPLICATION_STATUSES.has(newStatus));
  if (!APPLICATION_STATUSES.includes(newStatus)) return { ok: false, error: 'Choose a valid application status.' };
  if (from === newStatus) return { ok: true, noChange: true };
  if (reasonRequired && !String(note || '').trim()) return { ok: false, error: `Add a reason before changing the status to ${newStatus}.` };
  // Administrators may override the workflow at any time. Keep notes for
  // sensitive decisions and reopening as an audit requirement.
  if (role === 'admin') return { ok: true, reopening: CLOSED_APPLICATION_STATUSES.has(from) && ACTIVE_APPLICATION_STATUSES.has(newStatus) };
  if (newStatus === 'rejected' && ['desk1','desk2','desk3'].includes(role)
      && (ACTIVE_APPLICATION_STATUSES.has(from) || from === 'approved')) return { ok: true };
  if (newStatus === 'processing' && from === 'completed' && role !== 'desk1') return { ok: false, error: 'A Desk 1 employee starts Processing by claiming the completed application.' };
  if (CLOSED_APPLICATION_STATUSES.has(from) && ACTIVE_APPLICATION_STATUSES.has(newStatus)) {
    if (newStatus === 'processing') return { ok: false, error: 'Reopen the application as Completed first; Desk 1 starts Processing when they claim it.' };
    return role === 'admin'
      ? { ok: true, reopening: true }
      : { ok: false, error: 'Only an administrator can reopen a closed application.' };
  }
  if (!NORMAL_TRANSITIONS[from]?.has(newStatus)) return { ok: false, error: `Cannot change application status from ${from} to ${newStatus}.` };
  if (newStatus === 'approved' && role !== 'admin') return { ok: false, error: 'Only an administrator can approve an application.' };
  if (newStatus === 'disbursed' && !['admin', 'desk3'].includes(role)) return { ok: false, error: 'Only Desk 3 or an administrator can mark a loan disbursed.' };
  if (newStatus === 'rejected' && !['admin', 'desk1'].includes(role)) return { ok: false, error: 'Only Desk 1 or an administrator can reject an application.' };
  if (newStatus === 'fraud' && !['admin','desk1','desk2','desk3'].includes(role)) return { ok: false, error: 'Authorized staff access is required to flag suspected fraud.' };
  if (newStatus === 'cancelled' && role !== 'admin') return { ok: false, error: 'Use the staff cancellation action to record who cancelled the application.' };
  return { ok: true };
}
