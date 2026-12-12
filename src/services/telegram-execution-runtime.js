"use strict";
const { runDbTransaction } = require("./db-transaction-service");
const { sendPause, assertSendAllowed, recordAccountWait, normalizeTelegramWait } = require("./telegram-send-pause");
const { dbAuthorityNow } = require("./db-time-authority-service");

const crypto = require("node:crypto");
const { allowedCreatorScope, requireCreatorAccess } = require("../middleware/automation-permissions");
const { resolveTelegramAccountId } = require("./custom-order-reminders");
const { assertExecutionMemberFence, assertExecutionAccessFence } = require("./execution-access-fence-service");
const { activeLifecycleWhere, telegramLifecycleState, isActiveTelegramAccount, isRetiringTelegramAccount } = require("./telegram-account-reference-authority-service");
const { scanAllById, scanActiveFollowupIntents, fetchAccountRowsByIds } = require("./telegram-exact-authority-scan-service");
const {
  DEBT, providerOperationalBackfillReady,
  listCurrentIncompleteSourceAccountsForCreators,
  listProviderOperationalAccountsForCreators,
} = require("./provider-operational-debt-authority-service");

const RUNTIME_LEASE_MS = 90 * 1000;
const MAX_RUNTIME_CLAIMS = 100;
const RUNTIME_ACCOUNT_STATE_BATCH = 250;
const RUNTIME_AUTHORITY_SELECT = Object.freeze({
  sendPauseUntil: true, sendPauseObservation: true,
  id: true, lifecycleState: true, runtimeClaimedByDeviceId: true, runtimeClaimToken: true, runtimeClaimUntil: true,
  runtimeLeaseUserId: true, runtimeLeaseMemberId: true, runtimeLeaseAccessEpoch: true, runtimeLeaseCreatorId: true,
  runtimeClaimGeneration: true, runtimeDrainedGeneration: true, runtimeClaimInboundEligible: true,
});


function fail(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }
function clean(value, max = 180) { const text = String(value == null ? "" : value).trim(); return text ? text.slice(0, max) : ""; }

async function eligibleTelegramExecutionAccounts({ agencyId, member, db, includeRetiring = false }) {
  const scope = await allowedCreatorScope({ agencyId, member, db });
  if (!scope.broad && !scope.creatorIds.length) return [];
  const scopedCreatorIds = scope.broad ? null : scope.creatorIds.map(String);

  // Actual53/F53-10: discover configured live messaging demand directly instead
  // of materializing every creator visible to an owner/admin and filtering it in
  // Node. The accompanying partial DB index makes this proportional to current
  // Telegram-configured creators; pinned source/thread/follow-up demand is read
  // independently from its own current-work locators below.
  const creators = [];
  await scanAllById({
    delegate: db.creatorAccount,
    where: {
      agencyId,
      deletedAt: null,
      telegramContact: { not: null },
      ...(scopedCreatorIds ? { id: { in: scopedCreatorIds } } : {}),
    },
    select: { id: true, telegramContact: true, telegramAccountId: true },
    onPage: async (rows) => {
      for (const row of rows || []) if (clean(row.telegramContact, 160)) creators.push(row);
      return false;
    },
  });

  const rawCandidates = new Map();
  const mergeRawCandidate = ({ accountId, anchorCreatorId, messagingEligible = false, inboundEligible = false }) => {
    const normalizedAccountId = clean(accountId);
    const normalizedCreatorId = clean(anchorCreatorId);
    if (!normalizedAccountId || !normalizedCreatorId) return;
    const current = rawCandidates.get(normalizedAccountId);
    if (current) {
      current.messagingEligible = current.messagingEligible === true || messagingEligible === true;
      current.inboundEligible = current.inboundEligible === true || inboundEligible === true;
      return;
    }
    rawCandidates.set(normalizedAccountId, {
      accountId: normalizedAccountId,
      anchorCreatorId: normalizedCreatorId,
      messagingEligible: messagingEligible === true,
      inboundEligible: inboundEligible === true,
    });
  };

  const explicitAssignedIds = Array.from(new Set(creators.map((row) => clean(row.telegramAccountId)).filter(Boolean)));
  const explicitRows = await fetchAccountRowsByIds({ agencyId, accountIds: explicitAssignedIds, db });
  const explicitActive = new Set(explicitRows.filter((row) => isActiveTelegramAccount(row)).map((row) => String(row.id)));

  const autoCreators = creators.filter((row) => !clean(row.telegramAccountId));
  let autoAccountId = null;
  if (autoCreators.length && db.agencyTelegramMtprotoAccount?.findMany) {
    const activeRows = await db.agencyTelegramMtprotoAccount.findMany({
      where: { agencyId, ...activeLifecycleWhere() },
      select: { id: true, lifecycleState: true },
      orderBy: { id: "asc" },
      take: 2,
    });
    if ((activeRows || []).length === 1) autoAccountId = String(activeRows[0].id);
  }

  for (const creator of creators) {
    const assigned = clean(creator.telegramAccountId);
    const accountId = assigned ? (explicitActive.has(assigned) ? assigned : null) : autoAccountId;
    if (!accountId) continue;
    mergeRawCandidate({ accountId, anchorCreatorId: String(creator.id), messagingEligible: true, inboundEligible: true });
  }

  if (!(await providerOperationalBackfillReady({ db, agencyId }))) {
    throw fail("TELEGRAM_PROVIDER_OPERATIONAL_BACKFILL_INCOMPLETE", "Telegram provider current-work backfill is not complete", 503);
  }
  const currentSources = await listCurrentIncompleteSourceAccountsForCreators({ agencyId, creatorIds: scopedCreatorIds, db });
  for (const row of currentSources) {
    mergeRawCandidate({ accountId: row.telegramSourceAccountId, anchorCreatorId: String(row.creatorId), messagingEligible: false, inboundEligible: false });
  }
  const providerDebt = await listProviderOperationalAccountsForCreators({
    agencyId, creatorIds: scopedCreatorIds, db,
    debtClasses: [DEBT.INCOMPLETE_SOURCE_RELAY, DEBT.CURRENT_PROVIDER_THREAD_CAPABILITY],
  });
  for (const row of providerDebt) {
    if (!row.accountId || !row.creatorId) continue;
    mergeRawCandidate({
      accountId: row.accountId,
      anchorCreatorId: String(row.creatorId),
      messagingEligible: false,
      inboundEligible: String(row.debtClass) === DEBT.CURRENT_PROVIDER_THREAD_CAPABILITY,
    });
  }

  await scanActiveFollowupIntents({
    agencyId,
    creatorIds: scopedCreatorIds,
    db,
    onRow: async (row) => {
      mergeRawCandidate({ accountId: row.accountId, anchorCreatorId: String(row.creatorId), messagingEligible: false, inboundEligible: false });
      return false;
    },
  });

  if (!rawCandidates.size) return [];
  const accountRows = await fetchAccountRowsByIds({ agencyId, accountIds: [...rawCandidates.keys()], db });
  const allowed = new Set(accountRows.filter((row) => {
    const state = telegramLifecycleState(row);
    return includeRetiring ? state === "ACTIVE" || state === "RETIRING" : state === "ACTIVE";
  }).map((row) => String(row.id)));

  return [...rawCandidates.values()].filter((candidate) => allowed.has(candidate.accountId));
}

async function assertTelegramMessagingAccess({ agencyId, member, accountId, creatorId, db }) {
  const normalizedAccountId = clean(accountId);
  const normalizedCreatorId = clean(creatorId);
  if (!normalizedAccountId || !normalizedCreatorId) throw fail("TELEGRAM_EXECUTION_SCOPE_REQUIRED", "Telegram account and creator are required");
  const creator = await requireCreatorAccess({ agencyId, member, creatorId: normalizedCreatorId, db });
  const fullCreator = await db.creatorAccount.findFirst({
    where: { id: creator.id, agencyId, deletedAt: null },
    select: { id: true, telegramContact: true, telegramAccountId: true },
  });
  if (!fullCreator || !clean(fullCreator.telegramContact, 160)) throw fail("TELEGRAM_EXECUTION_CREATOR_CONTACT_REQUIRED", "This creator has no Telegram contact", 409);
  const resolvedAccountId = await resolveTelegramAccountId({ agencyId, creator: fullCreator, db });
  if (!resolvedAccountId || String(resolvedAccountId) !== normalizedAccountId) {
    throw fail("TELEGRAM_EXECUTION_ACCOUNT_FORBIDDEN", "This Telegram account is not assigned to this creator", 403);
  }
  const lifecycle = await db.agencyTelegramMtprotoAccount.findFirst({ where: { id: normalizedAccountId, agencyId }, select: { id: true, lifecycleState: true } });
  if (!isActiveTelegramAccount(lifecycle)) {
    throw fail("TELEGRAM_EXECUTION_ACCOUNT_RETIRING", "This Telegram account is retiring and cannot accept new messaging work", 409);
  }
  return { creator: fullCreator, accountId: normalizedAccountId };
}

async function fetchRuntimeAccountStateByIds({ agencyId, accountIds, db }) {
  const ids = Array.from(new Set((Array.isArray(accountIds) ? accountIds : []).map((value) => clean(value)).filter(Boolean)));
  const byId = new Map();
  for (let offset = 0; offset < ids.length; offset += RUNTIME_ACCOUNT_STATE_BATCH) {
    const batch = ids.slice(offset, offset + RUNTIME_ACCOUNT_STATE_BATCH);
    const rows = await db.agencyTelegramMtprotoAccount.findMany({
      where: { agencyId, id: { in: batch } },
      select: {
        id: true, lifecycleState: true, retirementRequestedAt: true, runtimeClaimedByDeviceId: true, runtimeClaimToken: true, runtimeClaimUntil: true,
        runtimeLeaseUserId: true, runtimeLeaseMemberId: true, runtimeLeaseAccessEpoch: true, runtimeLeaseCreatorId: true,
        runtimeClaimGeneration: true, runtimeDrainedGeneration: true, runtimeClaimInboundEligible: true,
      },
      take: batch.length,
    });
    for (const row of rows || []) byId.set(String(row.id), row);
  }
  return byId;
}

async function claimTelegramExecutionRuntimes({ agencyId, member, deviceId, accountId = null, limit = MAX_RUNTIME_CLAIMS, handoffVersion = 0, now = new Date(), db }) {
  const normalizedDeviceId = clean(deviceId, 180);
  if (!normalizedDeviceId) throw fail("TELEGRAM_EXECUTION_DEVICE_REQUIRED", "deviceId is required");
  const actor = { userId: clean(member?.userId, 180), memberId: clean(member?.id, 180), accessEpoch: Number(member?.accessEpoch) };
  if (!actor.userId || !actor.memberId || !Number.isInteger(actor.accessEpoch)) throw fail("TELEGRAM_EXECUTION_ACCESS_FENCE_REQUIRED", "Current member access fence is required", 409);
  await assertExecutionMemberFence({ db, agencyId, ...actor });

  // New work only considers ACTIVE accounts. RETIRING accounts are reintroduced below only when
  // this exact signed Desktop already owns their runtime identity; that path exists solely so a
  // crash/restart can finish the durable inbound-outbox drain. It is never a new retirement claim.
  const activeEligible = await eligibleTelegramExecutionAccounts({ agencyId, member, db });
  const candidateById = new Map(activeEligible.map((candidate) => [candidate.accountId, { ...candidate, retiring: false, drainOnly: false }]));
  if (db.agencyTelegramMtprotoAccount?.findMany) {
    // A local SQLite observation can outlive every server-visible reason that originally made an
    // ACTIVE account eligible (for example the creator was reassigned immediately after the helper
    // persisted a provider message). The backend cannot inspect that local durability. Preserve one
    // narrow recovery capability for the exact signed owner of an undrained generation so it can
    // replay already-durable observations and certify drained=true. This is never generic messaging
    // or new inbound intake and it never transfers to another Desktop.
    const undrainedOwned = await db.agencyTelegramMtprotoAccount.findMany({
      where: {
        agencyId,
        lifecycleState: { in: ["ACTIVE", "RETIRING"] },
        runtimeClaimedByDeviceId: normalizedDeviceId,
        runtimeLeaseUserId: actor.userId,
        runtimeLeaseMemberId: actor.memberId,
        ...(clean(accountId) ? { id: clean(accountId) } : {}),
      },
      select: { id: true, lifecycleState: true, runtimeLeaseAccessEpoch: true, runtimeLeaseCreatorId: true, runtimeClaimGeneration: true, runtimeDrainedGeneration: true, runtimeClaimInboundEligible: true },
      take: MAX_RUNTIME_CLAIMS,
    });
    for (const row of undrainedOwned || []) {
      const claimGeneration = Math.max(0, Number(row.runtimeClaimGeneration) || 0);
      const drainedGeneration = Math.max(0, Number(row.runtimeDrainedGeneration) || 0);
      if (claimGeneration <= drainedGeneration || row.runtimeLeaseAccessEpoch == null) continue;
      const anchorCreatorId = clean(row.runtimeLeaseCreatorId, 180);
      if (!anchorCreatorId) continue;
      const existing = candidateById.get(String(row.id));
      const retiring = telegramLifecycleState(row) === "RETIRING";
      const authorityChanged = Number(row.runtimeLeaseAccessEpoch) !== actor.accessEpoch;
      if (existing && !retiring && !authorityChanged && existing.anchorCreatorId === anchorCreatorId) {
        existing.durableReplayEligible = row.runtimeClaimInboundEligible === true;
        continue;
      }
      candidateById.set(String(row.id), {
        accountId: String(row.id), anchorCreatorId, messagingEligible: false, inboundEligible: false,
        durableReplayEligible: row.runtimeClaimInboundEligible === true, drainOnly: true, retiring,
        provenanceHandoff: authorityChanged || !existing || existing.anchorCreatorId !== anchorCreatorId,
      });
    }
  }

  const requestedAccountId = clean(accountId, 180);
  const allCandidates = [...candidateById.values()].sort((left, right) =>
    Number(right.retiring === true || right.drainOnly === true) - Number(left.retiring === true || left.drainOnly === true),
  );
  const candidates = requestedAccountId ? allCandidates.filter((candidate) => candidate.accountId === requestedAccountId) : allCandidates;
  if (requestedAccountId && candidates.length === 0) {
    throw fail("TELEGRAM_EXECUTION_ACCOUNT_FORBIDDEN", "This member has no creator access through this Telegram account", 403);
  }
  const take = Math.max(1, Math.min(MAX_RUNTIME_CLAIMS, Math.floor(Number(limit) || MAX_RUNTIME_CLAIMS)));

  const fallbackNow = now;
  now = await dbAuthorityNow({ db, fallbackNow });
  const accountStateById = await fetchRuntimeAccountStateByIds({ agencyId, accountIds: candidates.map(candidate => candidate.accountId), db });
  const leases = [];
  const updateRequiredAccounts = [];
  // Resource capacity is bounded by `take`, discovery is not. Walk every exact
  // eligible candidate until the lease budget is full. Stable early rows that
  // are owned by another Desktop must never hide a later claimable account.
  for (const candidate of candidates) {
    if (leases.length >= take) break;
    if (candidate.provenanceHandoff && Number(handoffVersion) !== 1) {
      updateRequiredAccounts.push(candidate.accountId);
      continue;
    }
    // Batched discovery is only an admission hint. Busy accounts incur no
    // transaction; a possible winner is re-read under its row/access locks.
    const hint = accountStateById.get(String(candidate.accountId));
    if (!hint) continue;
    const ownHint = hint.runtimeClaimedByDeviceId === normalizedDeviceId
      && hint.runtimeLeaseUserId === actor.userId && hint.runtimeLeaseMemberId === actor.memberId;
    if (!ownHint && (Number(hint.runtimeClaimGeneration || 0) > Number(hint.runtimeDrainedGeneration || 0)
      || hint.runtimeClaimUntil && new Date(hint.runtimeClaimUntil) > now)) continue;
    const granted = await runDbTransaction(db, async tx => {
      await assertExecutionMemberFence({ db: tx, agencyId, ...actor, lock: true });
      if (!candidate.drainOnly) await assertExecutionAccessFence({ db: tx, agencyId, creatorId: candidate.anchorCreatorId, ...actor, lock: true });
      if (typeof tx.$queryRawUnsafe === "function") await tx.$queryRawUnsafe('SELECT "id" FROM "AgencyTelegramMtprotoAccount" WHERE "agencyId"=$1 AND "id"=$2 FOR UPDATE', agencyId, candidate.accountId);
      const account = await tx.agencyTelegramMtprotoAccount.findFirst({ where: { agencyId, id: candidate.accountId }, select: RUNTIME_AUTHORITY_SELECT });
      const now = await dbAuthorityNow({ db: tx, fallbackNow: fallbackNow });
    if (!account) return null;
    const lifecycleState = telegramLifecycleState(account);
    if (lifecycleState !== "ACTIVE" && lifecycleState !== "RETIRING") return null;
    const ownedIdentity = String(account.runtimeClaimedByDeviceId || "") === normalizedDeviceId
      && String(account.runtimeLeaseUserId || "") === actor.userId
      && String(account.runtimeLeaseMemberId || "") === actor.memberId
      && account.runtimeLeaseAccessEpoch != null
      && String(account.runtimeLeaseCreatorId || "") === String(candidate.anchorCreatorId)
      && String(account.runtimeClaimToken || "");
    const claimGeneration = Math.max(0, Number(account.runtimeClaimGeneration) || 0);
    const drainedGeneration = Math.max(0, Number(account.runtimeDrainedGeneration) || 0);
    const generationInboundEligible = account.runtimeClaimInboundEligible === true;
    const priorUndrained = claimGeneration > drainedGeneration;
    const drainOnly = candidate.drainOnly === true || lifecycleState === "RETIRING"
      || Boolean(ownedIdentity && priorUndrained && Number(account.runtimeLeaseAccessEpoch) !== actor.accessEpoch);
    if (drainOnly && !ownedIdentity) return null;
    const existingOwned = Boolean(ownedIdentity && account.runtimeClaimUntil && new Date(account.runtimeClaimUntil).getTime() > now.getTime());
    const resumeUndrainedOwner = Boolean(ownedIdentity && priorUndrained);
    // A crashed/released runtime may own durable SQLite observations that the backend cannot see.
    // Never transfer that generation to a different Desktop merely because its TTL expired.
    if (priorUndrained && !ownedIdentity) return null;
    if (lifecycleState === "RETIRING" && !ownedIdentity) return null;
    const occupiedByOther = !ownedIdentity
      && account.runtimeClaimUntil
      && new Date(account.runtimeClaimUntil).getTime() > now.getTime();
    if (occupiedByOther) return null;
    const claimToken = existingOwned || resumeUndrainedOwner || lifecycleState === "RETIRING" ? String(account.runtimeClaimToken) : crypto.randomUUID();
    if (!claimToken) return null;
    const nextGeneration = existingOwned || resumeUndrainedOwner || lifecycleState === "RETIRING" ? claimGeneration : claimGeneration + 1;
    const claimUntil = new Date(now.getTime() + RUNTIME_LEASE_MS);
    const where = lifecycleState === "RETIRING"
      ? {
          id: account.id, agencyId, lifecycleState: "RETIRING",
          runtimeClaimedByDeviceId: normalizedDeviceId,
          runtimeClaimToken: String(account.runtimeClaimToken),
          runtimeLeaseUserId: actor.userId,
          runtimeLeaseMemberId: actor.memberId,
          runtimeLeaseAccessEpoch: account.runtimeLeaseAccessEpoch,
          runtimeLeaseCreatorId: candidate.anchorCreatorId,
          runtimeClaimGeneration: claimGeneration,
          runtimeDrainedGeneration: drainedGeneration,
        }
      : resumeUndrainedOwner
        ? {
            id: account.id, agencyId,
            runtimeClaimedByDeviceId: normalizedDeviceId,
            runtimeClaimToken: String(account.runtimeClaimToken),
            runtimeLeaseUserId: actor.userId,
            runtimeLeaseMemberId: actor.memberId,
            runtimeLeaseAccessEpoch: account.runtimeLeaseAccessEpoch,
            runtimeLeaseCreatorId: candidate.anchorCreatorId,
            runtimeClaimGeneration: claimGeneration,
            runtimeDrainedGeneration: drainedGeneration,
          }
        : {
            id: account.id, agencyId,
            runtimeClaimGeneration: claimGeneration,
            runtimeDrainedGeneration: drainedGeneration,
            OR: [
              { runtimeClaimUntil: null },
              { runtimeClaimUntil: { lt: now } },
              { runtimeClaimedByDeviceId: normalizedDeviceId },
            ],
          };
    const changed = await tx.agencyTelegramMtprotoAccount.updateMany({
      where,
      data: {
        runtimeClaimedByDeviceId: normalizedDeviceId,
        runtimeClaimToken: claimToken,
        runtimeClaimUntil: claimUntil,
        runtimeLeaseUserId: actor.userId,
        runtimeLeaseMemberId: actor.memberId,
        runtimeLeaseAccessEpoch: resumeUndrainedOwner || lifecycleState === "RETIRING" ? account.runtimeLeaseAccessEpoch : actor.accessEpoch,
        runtimeLeaseCreatorId: candidate.anchorCreatorId,
        runtimeClaimGeneration: nextGeneration,
        runtimeClaimInboundEligible: nextGeneration === claimGeneration
          ? (generationInboundEligible || (!drainOnly && candidate.inboundEligible === true))
          : (!drainOnly && candidate.inboundEligible === true),
      },
    });
    if (Number(changed?.count || 0) !== 1) return null;
    return {
      accountId: account.id,
      sendPause: sendPause(account, now),
      anchorCreatorId: candidate.anchorCreatorId,
      messagingEligible: !drainOnly && candidate.messagingEligible === true,
      inboundEligible: !drainOnly && candidate.inboundEligible === true,
      durableReplayEligible: candidate.durableReplayEligible === true || (resumeUndrainedOwner && generationInboundEligible) || (lifecycleState === "RETIRING" && generationInboundEligible),
      drainOnly,
      retiring: lifecycleState === "RETIRING",
      handoffVersion: 1,
      claimGeneration: nextGeneration,
      claimToken,
      claimUntil: claimUntil.toISOString(),
    };
    }, { timeout: 15000, authority: { kind: "PRODUCT_ACTOR", agencyId, creatorId: candidate.anchorCreatorId, userId: actor.userId } });
    if (granted) leases.push(granted);
  }
  return { ok: true, leases, updateRequiredAccounts, serverNow: now.toISOString(), leaseMs: RUNTIME_LEASE_MS };
}

async function assertTelegramRuntimeLease({ agencyId, member, accountId, deviceId, claimToken, allowProvenanceDrain = false, accountLock = "shared", now = new Date(), db }) {
  const normalizedAccountId = clean(accountId);
  const normalizedDeviceId = clean(deviceId);
  const normalizedToken = clean(claimToken, 180);
  if (!normalizedAccountId || !normalizedDeviceId || !normalizedToken) throw fail("TELEGRAM_EXECUTION_LEASE_REQUIRED", "Telegram runtime lease is required", 409);
  let account = await db.agencyTelegramMtprotoAccount.findFirst({
    where: { id: normalizedAccountId, agencyId },
    select: { id: true, lifecycleState: true, runtimeClaimedByDeviceId: true, runtimeClaimToken: true, runtimeClaimUntil: true, runtimeLeaseUserId: true, runtimeLeaseMemberId: true, runtimeLeaseAccessEpoch: true, runtimeLeaseCreatorId: true, runtimeClaimGeneration: true, runtimeDrainedGeneration: true, runtimeClaimInboundEligible: true },
  });
  if (!account) throw fail("TELEGRAM_EXECUTION_ACCOUNT_FORBIDDEN", "This Telegram account is not available", 403);
  await assertExecutionMemberFence({ db, agencyId, userId: member?.userId, memberId: member?.id, accessEpoch: member?.accessEpoch, lock: true });
  const eligible = await eligibleTelegramExecutionAccounts({ agencyId, member, db, includeRetiring: true });
  let anchor = eligible.find((row) => row.accountId === normalizedAccountId) || null;
  let lifecycleState = telegramLifecycleState(account);
  // Retirement drain may outlive the account's mutable creator assignment. In that case the
  // signed runtime identity itself is the temporary drain anchor; it cannot grant new work and
  // is still checked against current member/creator access below.
  const signedOwner = String(account.runtimeClaimedByDeviceId || "") === normalizedDeviceId
    && String(account.runtimeClaimToken || "") === normalizedToken
    && String(account.runtimeLeaseUserId || "") === String(member?.userId || "")
    && String(account.runtimeLeaseMemberId || "") === String(member?.id || "")
    && account.runtimeLeaseAccessEpoch != null
    && clean(account.runtimeLeaseCreatorId, 180);
  const claimGeneration = Math.max(0, Number(account.runtimeClaimGeneration) || 0);
  const drainedGeneration = Math.max(0, Number(account.runtimeDrainedGeneration) || 0);
  const undrainedSignedOwner = Boolean(signedOwner && claimGeneration > drainedGeneration);
  const provenanceHandoff = undrainedSignedOwner && (Number(account.runtimeLeaseAccessEpoch) !== Number(member?.accessEpoch)
    || !anchor || String(anchor.anchorCreatorId) !== String(account.runtimeLeaseCreatorId));
  if (provenanceHandoff && !allowProvenanceDrain) throw fail("TELEGRAM_EXECUTION_DRAIN_REQUIRED", "The prior runtime generation must drain before new provider work", 409);
  if ((provenanceHandoff || !anchor) && (lifecycleState === "RETIRING" || lifecycleState === "ACTIVE") && undrainedSignedOwner) {
    anchor = {
      accountId: normalizedAccountId, anchorCreatorId: String(account.runtimeLeaseCreatorId),
      messagingEligible: false, inboundEligible: false, durableReplayEligible: account.runtimeClaimInboundEligible === true, drainOnly: true,
    };
  }
  if (!anchor) throw fail("TELEGRAM_EXECUTION_ACCOUNT_FORBIDDEN", "This member has no creator access through this Telegram account", 403);
  if (!provenanceHandoff) await assertExecutionAccessFence({ db, agencyId, creatorId: anchor.anchorCreatorId,
    userId: member?.userId, memberId: member?.id, accessEpoch: member?.accessEpoch, lock: true });
  if (typeof db.$queryRawUnsafe === "function") {
    const sql = accountLock === "exclusive"
      ? 'SELECT "id" FROM "AgencyTelegramMtprotoAccount" WHERE "agencyId"=$1 AND "id"=$2 FOR UPDATE'
      : 'SELECT "id" FROM "AgencyTelegramMtprotoAccount" WHERE "agencyId"=$1 AND "id"=$2 FOR SHARE';
    await db.$queryRawUnsafe(sql, agencyId, normalizedAccountId);
  }
  account = await db.agencyTelegramMtprotoAccount.findFirst({ where: { agencyId, id: normalizedAccountId }, select: RUNTIME_AUTHORITY_SELECT });
  if (!account) throw fail("TELEGRAM_EXECUTION_LEASE_INVALID", "Telegram runtime disappeared before admission", 409);
  lifecycleState = telegramLifecycleState(account);
  if (!["ACTIVE", "RETIRING"].includes(lifecycleState)) throw fail("TELEGRAM_EXECUTION_LEASE_INVALID", "Runtime account retired before admission", 409);
  now = await dbAuthorityNow({ db, fallbackNow: now });
  const valid = String(account.runtimeClaimedByDeviceId || "") === normalizedDeviceId
    && String(account.runtimeClaimToken || "") === normalizedToken
    && String(account.runtimeLeaseUserId || "") === String(member?.userId || "")
    && String(account.runtimeLeaseMemberId || "") === String(member?.id || "")
    && (provenanceHandoff ? allowProvenanceDrain && Number(account.runtimeClaimGeneration) === claimGeneration
      && Number(account.runtimeDrainedGeneration) < claimGeneration : Number(account.runtimeLeaseAccessEpoch) === Number(member?.accessEpoch))
    && String(account.runtimeLeaseCreatorId || "") === String(anchor.anchorCreatorId)
    && account.runtimeClaimUntil
    && new Date(account.runtimeClaimUntil).getTime() > now.getTime();
  if (!valid) throw fail("TELEGRAM_EXECUTION_LEASE_INVALID", "Telegram runtime lease is no longer valid", 409);
  return {
    account,
    authorityNow: now,
    anchorCreatorId: anchor.anchorCreatorId,
    messagingEligible: lifecycleState === "ACTIVE" && anchor.messagingEligible === true,
    inboundEligible: lifecycleState === "ACTIVE" && anchor.inboundEligible === true,
    durableReplayEligible: anchor.durableReplayEligible === true || (undrainedSignedOwner && account.runtimeClaimInboundEligible === true),
    drainOnly: anchor.drainOnly === true || lifecycleState === "RETIRING",
    retiring: lifecycleState === "RETIRING",
  };
}

async function assertTelegramInboundRuntimeLease(args) {
  const runtime = await assertTelegramRuntimeLease({ ...args, allowProvenanceDrain: Number(args.handoffVersion) === 1 });
  if (!runtime.inboundEligible && !runtime.durableReplayEligible) {
    throw fail("TELEGRAM_INBOUND_ACCOUNT_FORBIDDEN", "This Telegram runtime cannot accept or durably replay inbound provider observations", 403);
  }
  return runtime;
}

// A live runtime may be retained solely to replay accepted effects and drain
// inbound observations. That capability must never mint a new send permit.
// assertTelegramRuntimeLease re-reads under the account SHARE lock, which is
// held by the caller's transaction until its claim/COMMITTING transition commits.
async function assertTelegramSendRuntimeLease(args) {
  const runtime = await assertTelegramRuntimeLease(args);
  // messagingEligible is GENERIC creator messaging, not the authority for a
  // pinned Custom follow-up after creator/account reassignment. Delivery callers
  // separately resolve the current intent/thread binding at claim and begin.
  // ACTIVE source-only anchors grant nothing without that typed binding.
  if (runtime.account?.lifecycleState !== "ACTIVE" || runtime.drainOnly === true || runtime.retiring === true) {
    throw fail("TELEGRAM_EXECUTION_NEW_SEND_FORBIDDEN", "Telegram runtime is draining or no longer eligible for new sends", 409);
  }
  assertSendAllowed(runtime.account, runtime.authorityNow);
  await args.db.$executeRawUnsafe("SELECT set_config('onlinod.telegram_send_generation','external_delivery_v2',true)");
  return runtime;
}

async function releaseTelegramExecutionRuntime({ agencyId, member, accountId, deviceId, claimToken, drained = false, providerWait = null, handoffVersion = 0, now = new Date(), db }) {
  const normalizedAccountId = clean(accountId);
  const normalizedDeviceId = clean(deviceId);
  const normalizedToken = clean(claimToken, 180);
  return runDbTransaction(db, async (tx) => {
    // Keep the live member and exact generation fenced until the release commits.
    // Take UPDATE directly: concurrent releases must not both hold SHARE and then
    // deadlock while upgrading it for the same account mutation.
    const runtime = await assertTelegramRuntimeLease({ agencyId, member, accountId: normalizedAccountId, deviceId: normalizedDeviceId, claimToken: normalizedToken, allowProvenanceDrain: Number(handoffVersion) === 1, accountLock: "exclusive", now, db: tx });
    const retiring = isRetiringTelegramAccount(runtime.account);
    const generation = Math.max(0, Number(runtime.account?.runtimeClaimGeneration) || 0);
    const drainedRelease = drained === true;
    // A signed owner may drain before its settlement ACK arrives. Persist the
    // remaining provider wait atomically with ownership transfer.
    const wait = drainedRelease && normalizeTelegramWait(providerWait);
    if (wait) await recordAccountWait({ db: tx, agencyId, accountId: normalizedAccountId, deviceId: normalizedDeviceId,
      account: runtime.account, wait, now: runtime.authorityNow, attempt: generation });
    const changed = await tx.agencyTelegramMtprotoAccount.updateMany({
      where: { id: normalizedAccountId, agencyId, runtimeClaimedByDeviceId: normalizedDeviceId, runtimeClaimToken: normalizedToken, runtimeClaimGeneration: generation },
      data: drainedRelease
        ? {
            runtimeClaimedByDeviceId: null,
            runtimeClaimToken: null,
            runtimeClaimUntil: null,
            runtimeLeaseUserId: null,
            runtimeLeaseMemberId: null,
            runtimeLeaseAccessEpoch: null,
            runtimeLeaseCreatorId: null,
            runtimeDrainedGeneration: generation,
            ...(retiring ? { retirementDrainCompletedAt: now } : {}),
          }
        : {
            // Ordinary shutdown/scope release is NOT a durable outbox proof. Keep the signed
            // owner identity and generation so only this Desktop can resume an undrained lease.
            runtimeClaimUntil: null,
          },
    });
    return { ok: true, ...(wait && { providerWaitAccepted: true }), released: Number(changed?.count || 0) === 1, retirementDrained: retiring && drainedRelease, drained: drainedRelease, anchorCreatorId: runtime.anchorCreatorId };
  });
}

module.exports = {
  RUNTIME_LEASE_MS,
  eligibleTelegramExecutionAccounts,
  assertTelegramMessagingAccess,
  claimTelegramExecutionRuntimes,
  assertTelegramRuntimeLease,
  assertTelegramSendRuntimeLease,
  assertTelegramInboundRuntimeLease,
  releaseTelegramExecutionRuntime,
};
