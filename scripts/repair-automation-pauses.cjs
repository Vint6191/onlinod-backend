'use strict';

// Explicit maintenance command for pre-NOD_256 control states. No startup hook,
// remote calls, automatic retries, new deliveries, permits or synthetic receipts.
const { parseArgs } = require('node:util');
const { runDbTransaction } = require('../src/services/db-transaction-service');
const { dbAuthorityNow } = require('../src/services/db-time-authority-service');
const { getAutomationControlSnapshot, projectControlDeliveryState } = require('../src/services/automation-control-service');
const { deliveryRequiresReconciliation, deliveryOutcomeSnapshotWhere } = require('../src/services/automation-outcome-contract');
const { isFollowRecoveryDelivery, isAmbiguousUnfollowFailure } = require('../src/services/follow-automation-constants');
const { followCandidateOwnerWhere } = require('../src/services/follow-automation-ownership');
const { isSfsCleanupDelivery } = require('../src/services/sfs-constants');
const { lockSfsScope, lockSfsCandidateBatch, sfsCandidateWhere } = require('../src/services/sfs-mutation-authority-service');
const { ensureBumpPotentialEffect } = require('../src/services/bump-potential-effect-service');

const OWNER_BUSY = ['CLAIMED', 'RUNNING', 'COMMITTING', 'RECONCILE_REQUIRED'];
const ACTIVE_TARGET = ['QUEUED', 'CLAIMED', 'RUNNING', 'RETRY_SCHEDULED'];
const PAUSE_CODES = ['workspace_disabled', 'creator_disabled', 'module_disabled'];
const PRECOMMIT_KEYS = new Set([
  'attemptStartedAt', 'attemptLeaseRevision', 'profileObservationTokenVersion', 'profileObservationReadLeaseVersion',
]);

// This shape identifies the old server-side lease debit + revocation. A missing
// commit timestamp alone is not evidence. Require an identified server lease,
// no commit in any generation, no outcome/receipt, and at most the start stamp
// of the immediately revoked lease. Contradictory or older formats need proof.
function uncommittedLease(row) {
  const r = row.result;
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some(key => !PRECOMMIT_KEYS.has(key))) return false;
  if (row.writeCommitRevision !== 0 || row.writeCommitAt !== null || row.sentAt !== null
    || row.messageId || row.remoteTargetId || row.remoteLifecycleState || row.remoteSettledAt
    || row.failureCategory || row.reportedFailureCategory || row.error
    || (row.failureCode && !PAUSE_CODES.includes(row.failureCode))
    || !row.leaseMemberId?.trim() || !(row.leaseAccessEpoch > 0)
    || row.leaseRevision < 2 * row.attempts || row.attempts !== row.maxAttempts || row.maxAttempts < 1) return false;
  return Object.keys(r).length === 0 || (r.attemptLeaseRevision === row.leaseRevision - 1
    && typeof r.attemptStartedAt === 'string' && Number.isFinite(Date.parse(r.attemptStartedAt)));
}

async function decide(db, row, control) {
  const follow = isFollowRecoveryDelivery(row);
  const sfs = isSfsCleanupDelivery(row);
  const exhausted = row.attempts >= row.maxAttempts;
  const ambiguous = isAmbiguousUnfollowFailure(row, row.failureCode);
  if (row.moduleKey === 'bumps' && row.actionType === 'SEND_MESSAGE' && !row.fanId?.trim()) {
    // Potential-effect projection requires the original fan. Never infer it
    // from an unrelated target or let a corrupt row abort the remaining pages.
    return { skip: 'missing_bump_fan' };
  }
  if (row.status === 'QUEUED' && (follow || sfs || ambiguous) && !deliveryRequiresReconciliation(row)) {
    // Already eligible under the existing claim exceptions.
    return { skip: 'already_claimable' };
  }
  if (row.moduleKey === 'follow_back') {
    const owner = await db.followBackCandidate.findFirst({ where: {
      agencyId: row.agencyId, creatorId: row.creatorId, fanId: row.targetId || row.fanId || '',
      generation: row.generation, ignored: false, blocked: false, state: { notIn: ['IGNORED', 'BLOCKED', 'CANCELED'] },
      OR: [{ latestDeliveryId: null }, { latestDeliveryId: row.id }],
    }, select: { id: true } });
    if (!owner) return { skip: 'follow_back_not_current' };
  }
  if (row.moduleKey === 'likes') {
    const { likeProjectionWhere, manualLikeDecision } = require('../src/services/like-decision');
    const owner = await db.automationContentCandidate.findFirst({ where: likeProjectionWhere(row) });
    if (!owner || manualLikeDecision(owner)) return { skip: 'like_not_current' };
  }
  if (row.moduleKey === 'follow') {
    if (!follow && row.actionType === 'FOLLOW_FAN') return { skip: 'not_follow_recovery' };
    const owner = await db.followAutomationCandidate.findFirst({
      where: { ...followCandidateOwnerWhere(row),
        ...(follow ? { phase: { in: ['FOLLOW', 'RECOVERY'] } } : { blocked: false, ignored: false }) },
      select: { id: true },
    });
    if (!owner) return { skip: 'follow_owner_changed' };
  }
  if (row.moduleKey === 'sfs' && !sfs) {
    const owner = await db.sfsTargetCandidate.findFirst({ where: {
      ...sfsCandidateWhere(row), blocked: false, ignored: false,
    }, select: { id: true } });
    if (!owner) return { skip: 'sfs_not_current' };
  }
  if (sfs) {
    const valid = await require('../src/services/sfs-service').validateSfsDelivery({ delivery: row, control, db });
    if (!valid.ok || !valid.cleanupOwnership?.owned || valid.candidate.targetUserId !== row.targetId) {
      return { skip: 'sfs_cleanup_not_owned' };
    }
  }
  if (deliveryRequiresReconciliation(row)) return { kind: 'reconcile' };
  const enabled = control.effective.workspaceEnabled && control.effective.creatorEnabled
    && (follow || sfs || control.modules[row.moduleKey]?.effectiveEnabled === true);
  if (follow || sfs) {
    if (!enabled) return { skip: 'outer_pause' };
    if (exhausted && uncommittedLease(row)) return { kind: 'refund', enabled };
    // A first planned cleanup has no prior effect of its own.
    if (row.writeCommitAt || row.writeCommitRevision || row.attempts > 0 || row.sentAt || row.result?.writeReachedWire) {
      return { kind: 'reconcile' };
    }
    return { kind: 'resume', enabled };
  }
  if (!exhausted) return { skip: 'not_exhausted' };
  if (!uncommittedLease(row)) return { kind: 'reconcile' };
  return { kind: 'refund', enabled };
}

async function inspectOrApply(db, snapshot, apply) {
  const { id, agencyId, creatorId } = snapshot;
  const enter = async tx => {
    if (apply) {
      // Shared lifecycle -> creator row -> automation fence, also used by
      // control writers. SFS candidate rows precede their delivery rows.
      const creator = await lockSfsScope(tx, { agencyId, creatorId });
      if (!creator || creator.deletedAt) return { skip: 'creator_unavailable' };
    }
    const transition = await tx.automationControlTransition.findFirst({ where: { agencyId }, select: { id: true } });
    if (transition) return { skip: 'transition_in_progress' };
    const row = await tx.automationDelivery.findFirst({ where: {
      ...snapshot, originKind: 'AUTOMATION', claimedAt: null, claimedByDeviceId: null,
      claimUntil: null, leaseTokenHash: null, finishedAt: null,
    } });
    if (!row) return { skip: 'changed' };
    if (apply && row.moduleKey === 'sfs') await lockSfsCandidateBatch(tx, [row], { allowMissing: true });
    const control = await getAutomationControlSnapshot({ db: tx, agencyId, creatorId });
    const decision = await decide(tx, row, control);
    if (decision.skip) return decision;
    const reconcile = decision.kind === 'reconcile';
    const refund = decision.kind === 'refund';
    const busy = reconcile && await tx.automationDelivery.findFirst({
      where: { creatorId, status: { in: OWNER_BUSY } }, select: { id: true },
    });
    // The unique creator write-lease index allows one reconciliation slot.
    // The native legacy queue consumes further unknowns strictly as reads.
    const status = reconcile ? (busy ? 'RETRY_SCHEDULED' : 'RECONCILE_REQUIRED')
      : decision.enabled ? 'QUEUED' : 'PAUSED';
    if (row.status === 'PAUSED' && ACTIVE_TARGET.includes(status) && row.targetId !== null) {
      const existing = await tx.automationDelivery.findFirst({ where: {
        creatorId, moduleKey: row.moduleKey, actionType: row.actionType, targetId: row.targetId,
        status: { in: ACTIVE_TARGET },
      }, select: { id: true } });
      if (existing) return { skip: 'active_target' };
    }
    if (!apply) return { kind: decision.kind, status };
    const now = await dbAuthorityNow({ db: tx });
    const code = !control.effective.workspaceEnabled ? 'workspace_disabled'
      : !control.effective.creatorEnabled ? 'creator_disabled' : 'module_disabled';
    const data = { status, leaseRevision: { increment: 1 }, lastCheckedAt: now,
      controlPausedFrom: status === 'PAUSED' ? 'QUEUED' : null };
    if (reconcile) {
      Object.assign(data, {
        failureCategory: 'OUTCOME_UNKNOWN_RECONCILE', failureCode: 'control_outcome_recovery',
        notBefore: now, lastError: 'Paused attempt needs reconciliation before any new write',
        result: { ...row.result, outcomeState: 'RECONCILE_REQUIRED', controlRecoveryVersion: 1,
          controlRecoveryFrom: row.status, controlRecoveredAt: now.toISOString(), reconciliationStartedAt: row.result?.reconciliationStartedAt || now.toISOString() },
      });
    } else {
      data.failureCode = status === 'PAUSED' ? code : null;
      data.lastError = status === 'PAUSED' ? row.lastError : null;
      if (refund) data.attempts = { decrement: 1 };
      // Keep notBefore and existing evidence, including the original start.
    }
    const applied = await tx.automationDelivery.updateMany({ where: {
      ...snapshot, originKind: 'AUTOMATION', claimedByDeviceId: null, claimedAt: null,
      leaseTokenHash: null, claimUntil: null, finishedAt: null, updatedAt: row.updatedAt,
      writeCommitAt: row.writeCommitAt, ...deliveryOutcomeSnapshotWhere(row),
    }, data });
    if (!applied.count) return { skip: 'changed' };
    await tx.fanObservationReadLease.deleteMany({ where: { deliveryId: id, leaseRevision: { lte: row.leaseRevision } } });
    const current = await tx.automationDelivery.findUniqueOrThrow({ where: { id } });
    if (reconcile) await ensureBumpPotentialEffect({ db: tx, delivery: current });
    await projectControlDeliveryState(tx, current, reconcile ? 'RECONCILE_REQUIRED' : status, current.failureCode);
    return { kind: decision.kind, status };
  };
  return apply ? runDbTransaction(db, enter) : enter(db);
}

async function runBackfill({ db, apply = false, batchSize = 50, agencyId = null }) {
  if (typeof apply !== 'boolean') throw Error('Expected a boolean repair mode');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 250) throw Error('Expected --batch-size 1..250');
  if (agencyId !== null && !agencyId.trim()) throw Error('Empty --agency');
  const report = { mode: apply ? 'apply' : 'dry-run', batches: 0, scanned: 0, eligible: 0,
    changed: 0, refund: 0, resume: 0, reconcile: 0, skipped: {} };
  let after = null;
  for (;;) {
    const page = await db.$queryRawUnsafe(`/* automation_pause_repair_page */
      SELECT d.id, d."agencyId", d."creatorId", d."moduleKey", d."actionType", d."targetId", d.status,
             d.generation, d."leaseRevision", d."writeCommitRevision", d.attempts, d."maxAttempts", d."failureCode", d."controlPausedFrom"
      FROM "AutomationDelivery" d
      JOIN "CreatorAccount" c ON c.id=d."creatorId" AND c."agencyId"=d."agencyId" AND c."deletedAt" IS NULL
      JOIN "Agency" a ON a.id=d."agencyId" AND a."deletedAt" IS NULL
      WHERE d."originKind"='AUTOMATION' AND ($1::text IS NULL OR d."agencyId"=$1)
        AND ($2::text IS NULL OR d.id > $2)
        AND d."claimedByDeviceId" IS NULL AND d."claimedAt" IS NULL AND d."claimUntil" IS NULL
        AND d."leaseTokenHash" IS NULL AND d."finishedAt" IS NULL AND d."controlPausedFrom" IS NULL
        AND ((d."moduleKey"='bumps' AND d."actionType" IN ('SEND_MESSAGE','DELETE_MESSAGE'))
          OR (d."moduleKey"='likes' AND d."actionType"='LIKE_POST')
          OR (d."moduleKey"='follow_back' AND d."actionType"='FOLLOW_BACK')
          OR (d."moduleKey"='follow' AND d."actionType" IN ('UNFOLLOW_FAN','FOLLOW_FAN'))
          OR (d."moduleKey"='sfs' AND d."actionType" IN ('SFS_FOLLOW_TARGET','SFS_COMMENT_POST','SFS_LIKE_COMMENT','SFS_UNFOLLOW_TARGET')))
        AND ((d.status='QUEUED' AND d.attempts>=d."maxAttempts")
          OR (d.status='PAUSED' AND d."failureCode"=ANY($3::text[])
            AND (d.attempts>=d."maxAttempts" OR d."actionType" IN ('FOLLOW_FAN','SFS_UNFOLLOW_TARGET'))))
      ORDER BY d.id LIMIT $4`, agencyId, after, PAUSE_CODES, batchSize);
    if (!page.length) break;
    report.batches++;
    for (const row of page) {
      report.scanned++;
      const result = await inspectOrApply(db, row, apply);
      if (result.skip) report.skipped[result.skip] = (report.skipped[result.skip] || 0) + 1;
      else {
        report.eligible++;
        report[result.kind]++;
        if (apply) report.changed++;
      }
    }
    after = page.at(-1).id;
    if (page.length < batchSize) break;
  }
  return report;
}

function parseOptions(args) {
  const { values } = parseArgs({ args, options: {
    'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, agency: { type: 'string' }, 'batch-size': { type: 'string' },
  } });
  if (values.apply && values['dry-run']) throw Error('Specify only one of --dry-run and --apply');
  return { apply: values.apply === true, batchSize: Number(values['batch-size'] ?? 50), agencyId: values.agency?.trim() ?? null };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const db = require('../src/prisma');
  try { console.log(JSON.stringify(await runBackfill({ db, ...options }))); }
  finally { await db.$disconnect(); }
}

if (require.main === module) main().catch(error => {
  console.error('Automation pause repair stopped.', error.code || error.name, 'Check arguments and database availability, then rerun.');
  process.exitCode = 1;
});
module.exports = { parseOptions, runBackfill };
