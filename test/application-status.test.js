import test from 'node:test';
import assert from 'node:assert/strict';
import { applicationWorkflowStage, shouldShowOnMainDashboard, summarizeApplications, validateStatusTransition } from '../src/application-status.js';

test('dashboard includes only active statuses, independent of application source', () => {
  for (const status of ['new', 'incomplete', 'processing']) {
    assert.equal(shouldShowOnMainDashboard({ status, application_source: 'qr' }), true, `${status} QR entry`);
    assert.equal(shouldShowOnMainDashboard({ status, application_source: 'website' }), true, `${status} website entry`);
  }
  for (const status of ['approved', 'rejected', 'fraud', 'cancelled', 'disbursed']) {
    assert.equal(shouldShowOnMainDashboard({ status, application_source: 'qr' }), false, `${status} QR entry`);
    assert.equal(shouldShowOnMainDashboard({ status, application_source: 'website' }), false, `${status} website entry`);
  }
  assert.equal(shouldShowOnMainDashboard({ status: 'incomplete', deleted_at: '2026-12-01' }), false);
});

test('active applications never display a completed workflow stage', () => {
  assert.equal(applicationWorkflowStage({ status: 'incomplete', workflow_stage: 'complete' }), 'desk1_intake');
  assert.equal(applicationWorkflowStage({ status: 'processing', workflow_stage: 'complete', current_desk: 'desk2' }), 'desk2_review');
  assert.equal(applicationWorkflowStage({ status: 'rejected', workflow_stage: 'complete' }), 'complete');
});

test('shared summary counts statuses once and normalizes legacy processing rows', () => {
  const summary = summarizeApplications([
    { status: 'incomplete', loan_amount: 100 },
    { status: 'processing', loan_amount: 250, application_source: 'qr' },
    { status: 'pending_approval', loan_amount: 50 },
    { status: 'approved' },
    { status: 'rejected', deleted_at: '2026-12-01' }
  ]);
  assert.equal(summary.counts.incomplete, 1);
  assert.equal(summary.counts.processing, 2);
  assert.equal(summary.counts.approved, 1);
  assert.equal(summary.total, 4);
  assert.equal(summary.deleted, 1);
  assert.equal(summary.qrTotal, 1);
  assert.equal(summary.requestedTotal, 400);
});

test('transition matrix accepts only specified forward moves', () => {
  const allowed = [
    ['new', 'incomplete'], ['new', 'processing'], ['new', 'rejected'],
    ['incomplete', 'processing'], ['incomplete', 'rejected'],
    ['processing', 'approved'], ['processing', 'rejected'], ['processing', 'fraud'],
    ['processing', 'cancelled'], ['approved', 'disbursed'], ['approved', 'cancelled']
  ];
  for (const [from, to] of allowed) {
    const role = to === 'approved' || ['fraud', 'cancelled'].includes(to) ? 'admin' : to === 'rejected' ? 'desk1' : to === 'disbursed' ? 'desk3' : 'admin';
    assert.equal(validateStatusTransition(from, to, { role, note: 'Reviewed and recorded.' }).ok, true, `${from} -> ${to}`);
  }
  for (const [from, to] of [['new', 'approved'], ['rejected', 'processing'], ['disbursed', 'cancelled']]) {
    assert.equal(validateStatusTransition(from, to, { role: 'desk1', note: 'Reason supplied.' }).ok, false, `${from} -> ${to}`);
  }
  for (const from of ['new', 'incomplete', 'processing']) {
    assert.equal(validateStatusTransition(from, 'rejected', { role: 'desk1', note: 'Reason supplied.' }).ok, true, `Desk 1 can reject ${from}`);
    assert.equal(validateStatusTransition(from, 'rejected', { role: 'admin', note: 'Reason supplied.' }).ok, true, `Admin can reject ${from}`);
  }
});

test('reject, fraud, cancel, and reopening require a note; only admin can reopen', () => {
  for (const to of ['rejected', 'fraud', 'cancelled']) {
    assert.equal(validateStatusTransition('processing', to, { role: 'admin' }).ok, false);
    assert.equal(validateStatusTransition('processing', to, { role: 'admin', note: 'Reason recorded.' }).ok, true);
  }
  assert.equal(validateStatusTransition('rejected', 'processing', { role: 'desk1', note: 'Review again.' }).ok, false);
  assert.equal(validateStatusTransition('rejected', 'processing', { role: 'admin', note: 'New documents received.' }).ok, true);
});
