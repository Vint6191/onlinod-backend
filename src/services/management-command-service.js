"use strict";
const { parseManagementCommand, fail } = require("./management-command-contract");
const { digest } = require("./team-command-contract");
const { runRootCommit, deferCommitHint, discardCommitHints } = require("./db-commit-kernel");
const { lockDbAdvisoryXact } = require("./db-transaction-service");
const { assertManagementCommitAuthority, lockAgencyLifecycle } = require("./management-commit-authority-service");
const { createCreatorDraft, beginCreatorConnection } = require("./creator-enrollment-authority-service");
const { updateCreatorMetadata } = require("./creator-metadata-service");
const {
  lockEligibleAccountUser,
  updateAccountProfile,
  getWorkspaceSettings,
  updateWorkspaceSettings,
} = require("./settings-service");
const { publicUser } = require("./auth-service");
const { audit } = require("./audit-service");
const network = require("./creator-network-profile-service");
const billingControl = require("./billing-control-command-service");
const { lockAgencyBillingMutation } = require("./billing-entitlement-service");
const { updateCreatorTelegramContact } = require("./creator-telegram-contact-authority-service");
const { publishDesktopControlEvent } = require("./desktop-control-events");

const human = require("./human-control-command-service");
const avatar = require("./avatar-asset-service");
const { canDecline, businessFailure, ManagementRefusal } = require("./management-command-refusals");
const stable = (value) => JSON.parse(JSON.stringify(value));
const boundedResult = (value) => value !== null && Buffer.byteLength(JSON.stringify(value)) <= 256 * 1024;
async function creatorScope(tx, agencyId, c, ref) {
  if (c.action === "creator.retire" && ref) return [];
  const ids = new Set(ref?.creatorIds || []);
  if(human.has(c)) for(const id of await human.targets(tx,agencyId,c))ids.add(id);
  if (
    [
      "creator.avatar",
      "creator.update",
      "creator.beginConnection",
      "creator.telegramContact",
      "network.create",
      "network.assign",
    ].includes(c.action) ||
    c.action.startsWith("billing.")
  )
    ids.add(c.targetId);
  if (["network.update", "network.delete"].includes(c.action)) {
    const proxy = await tx.agencyProxyEndpoint.findFirst({ where: { agencyId, id: c.targetId } });
    if (proxy?.ownerCreatorId) ids.add(proxy.ownerCreatorId);
    const assigned = await tx.creatorNetworkProfile.findFirst({
      where: { agencyId, proxyEndpointId: c.targetId, mode: "PROXY" },
      select: { creatorId: true },
    });
    if (assigned) ids.add(assigned.creatorId);
  }
  return [...ids].sort();
}
async function currentResult(tx, agencyId, userId, member, c, ref) {
  if(human.has(c)) return human.current(tx,agencyId,member,c,ref);
  if (c.action.startsWith("billing.")) return billingControl.currentBillingControl(tx, agencyId, c, ref);
  if (c.action === "account.profile" || c.action === "account.avatar") {
    const row = await tx.user.findUnique({ where: { id: userId } });
    return row ? { ok: true, user: publicUser(row) } : null;
  }
  if (c.action === "workspace.update")
    return { ok: true, ...(await getWorkspaceSettings({ db: tx, agencyId, member })) };
  if (c.action.startsWith("creator.")) {
    const creator = await tx.creatorAccount.findFirst({ where: { id: ref.creatorId, agencyId, deletedAt: null } });
    return creator
      ? {
          ok: true,
          creator,
          ...(c.action === "creator.beginConnection"
            ? {
                mode: ref.connectionMode,
                connectionGeneration: ref.connectionGeneration,
                unchanged: ref.unchanged,
              }
            : {}),
        }
      : null;
  }
  if (c.action === "network.delete") return ref.deletion;
  if (c.action === "network.assign")
    return {
      ok: true,
      profile: await network.getCreatorNetworkManifest({ db: tx, agencyId, creatorId: c.targetId }),
      unchanged: ref.unchanged,
    };
  const proxy = await tx.agencyProxyEndpoint.findFirst({ where: { agencyId, id: ref.proxyId } });
  if (!proxy) return null;
  return {
    ok: true,
    proxy: network.proxyPublic(proxy),
    ...(c.action === "network.create"
      ? { profile: await network.getCreatorNetworkManifest({ db: tx, agencyId, creatorId: c.targetId }) }
      : { unchanged: ref.unchanged, runtimeChanged: ref.runtimeChanged }),
  };
}
async function apply(tx, agencyId, userId, member, deviceId, c, context, preparedAvatar) {
  if(human.has(c)) return human.apply(tx,agencyId,userId,member,c,context,deviceId);
  const p = c.payload;
  if(c.action.endsWith(".avatar")) return {ok:true,...await avatar.applyAvatar(tx,{preparedAvatar,agencyId,userId,creatorId:c.action === "creator.avatar" ? c.targetId : null,payload:p})};
  if (c.action.startsWith("billing.")) return billingControl.applyBillingControl(tx, agencyId, userId, member, c);
  if (c.action === "creator.beginConnection")
    return {
      ok: true,
      ...(await beginCreatorConnection({
        db: tx,
        agencyId,
        creatorId: c.targetId,
        userId,
        actorMember: member,
        ...p,
      })),
    };
  if (c.action === "creator.telegramContact")
    return {
      ok: true,
      creator: await updateCreatorTelegramContact({
        db: tx,
        agencyId,
        creatorId: c.targetId,
        actorUserId: userId,
        actorMember: member,
        ...p,
      }),
    };
  if (c.action === "account.profile")
    return { ok: true, user: await updateAccountProfile({ db: tx, agencyId, userId, ...p }) };
  if (c.action === "workspace.update")
    return {
      ok: true,
      ...(await updateWorkspaceSettings({
        db: tx,
        agencyId,
        actorUserId: userId,
        member,
        patch: p,
        expectedRevision: p.expectedRevision,
      })),
    };
  if (c.action === "creator.create") return { ok: true, creator: await createCreatorDraft({ db: tx, agencyId, ...p }) };
  if (c.action === "creator.update")
    return {
      ok: true,
      creator: await updateCreatorMetadata({ db: tx, agencyId, actorMember: member, creatorId: c.targetId, input: p }),
    };
  const common = { db: tx, agencyId, actorUserId: userId, actorMember: member, deviceId };
  if (c.action === "network.create")
    return {
      ok: true,
      ...(await network.createProxyForCreator({
        ...common,
        creatorId: c.targetId,
        expectedNetworkVersion: p.expectedNetworkVersion,
        input: p,
      })),
    };
  if (c.action === "network.update")
    return {
      ok: true,
      ...(await network.updateProxyEndpoint({
        ...common,
        proxyId: c.targetId,
        expectedVersion: p.expectedVersion,
        patch: p,
      })),
    };
  if (c.action === "network.delete")
    return {
      ok: true,
      ...(await network.deleteProxyEndpoint({ ...common, proxyId: c.targetId, expectedVersion: p.expectedVersion })),
    };
  return { ok: true, ...(await network.setCreatorNetworkProfile({ ...common, creatorId: c.targetId, ...p })) };
}
// Progress is live state, not part of the immutable committed setting.
function commandResultDigest(command, result) {
  if(command.action !== "automation.control" || !result) return digest(result);
  const canonical = { ...result };
  delete canonical.transition;
  if (canonical.snapshot) {
    canonical.snapshot = { ...canonical.snapshot };
    delete canonical.snapshot.transition;
  }
  return digest(canonical);
}

async function executeManagementCommand({ db, agencyId, userId, actorMember, deviceId = null, input, cancel = false }) {
  if (!agencyId || !userId || actorMember?.userId !== userId || !actorMember?.id)
    throw fail("MANAGEMENT_COMMAND_ACTOR_REQUIRED", "Current membership is required", 403);
  const c = parseManagementCommand(input, { cancel, deferFieldErrors: true });
  const protectedMutation = !cancel && canDecline(c.action);
  // Decode outside DB locks. A previous receipt takes priority even when
  // image preparation failed or the decoding worker is temporarily unavailable.
  let preparedAvatar, preparationError;
  if (!cancel && c.action.endsWith(".avatar")) {
    try { preparedAvatar = await avatar.prepareAvatar(c.payload); }
    catch (error) { preparationError = error; }
  }
  // These owners only plan/pause child jobs and publish a transactional control
  // receipt. They never change CreatorAccount. Keep the ordinary SHARE fence
  // from assertManagementCommitAuthority instead of blocking the KEY SHARE
  // acquired by concurrent job inserts. FOR UPDATE here inverted Home's
  // collector -> job-FK order against the command's creator -> collector order.
  const collectorPlanningControl = !cancel && c.action === "operation.control"
    && (["financial", "analytics_refresh", "notification", "vault"].includes(c.payload.family)
      || (c.payload.family === "campaign" && c.payload.input.intent === "repair"));
  // Subscriber START is the same database-only owner called by a compound
  // analytics refresh. It can meet a refreshed generation after waiting on
  // that shared fence and must re-evaluate its original revision in a new
  // Serializable attempt, rather than leak a raw write conflict to the UI.
  // Media commands mutate assets under the catalog lock, never the creator.
  // The normal live-creator SHARE fence still blocks lifecycle changes. A
  // stronger lock here would invert the catalog -> asset FK order. Retry
  // the whole database-only command on a stale scope fence, receipt and
  // authorization included.
  const mediaControl = !cancel && ["media.delete", "media.folder", "media.metadata"].includes(c.action);
  const replayablePlanningControl = collectorPlanningControl || (!cancel && c.action === "operation.control"
    && c.payload.family === "subscriber");
  if (
    !cancel &&
    ["network.create", "network.update", "creator.beginConnection"].includes(c.action) &&
    (!deviceId || deviceId !== c.payload.deviceId)
  )
    throw fail(
      c.action === "creator.beginConnection"
        ? "CREATOR_CONNECTION_AUTH_DEVICE_MISMATCH"
        : "NETWORK_AUTH_DEVICE_MISMATCH",
      "Command belongs to another device",
      403
    );
  const id = "management_v1_" + digest([agencyId, userId, c.commandId]);
  // A saturated decoder cannot start new work. A miss is NOT a receipt:
  // never mark it final, even when an earlier request is still committing.
  // A hit must pass through the usual locked, authorized replay below.
  if (preparationError?.code === "AVATAR_BUSY" && preparationError.status === 503 &&
      !(await db.managementCommandReceipt.findUnique({ where: { id }, select: { id: true } })))
    throw preparationError;
  const outcome = await runRootCommit(
    db,
    async (context) => {
      const tx = context.tx;
      if(!cancel) await human.admission(tx,c);
      await lockAgencyLifecycle({ tx, agencyId });
      // Billing owns Agency FOR UPDATE before creator/member/business rows.
      if (!cancel && c.action.startsWith("billing.")) await lockAgencyBillingMutation(tx, agencyId);
      await lockDbAdvisoryXact({ db: tx, key: id });
      const [prior] = await tx.$queryRawUnsafe('SELECT * FROM "ManagementCommandReceipt" WHERE "id"=$1', id);
      if (prior && prior.fingerprint !== c.fingerprint)
        throw fail("MANAGEMENT_COMMAND_CONFLICT", "Command ID belongs to a different intent");
      const creatorIds = cancel ? [] : await creatorScope(tx, agencyId, c, prior?.reference);
      if(!cancel) await human.lockPrefix(tx,agencyId,c);
      if(!cancel && human.has(c) && !collectorPlanningControl && !mediaControl) for(const creatorId of creatorIds) await tx.$queryRawUnsafe('SELECT "id" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 FOR UPDATE',creatorId,agencyId);
      // Match account setters' User-lock order, including across agencies. No User
      // FOR SHARE -> advisory-lock inversion when the existing setter joins.
      if (!cancel && (c.action === "account.profile" || c.action === "account.avatar")) await lockEligibleAccountUser(tx, userId);
      if (!cancel && c.action === "workspace.update")
        await lockDbAdvisoryXact({ db: tx, key: `workspace-settings:${agencyId}` });
      // Writers that later UPDATE CreatorAccount must not first take FOR SHARE
      // and then deadlock while upgrading alongside another command.
      if (!cancel && ["creator.avatar", "creator.update", "creator.beginConnection", "creator.telegramContact"].includes(c.action))
        await tx.$queryRawUnsafe(
          'SELECT "id" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 AND "deletedAt" IS NULL FOR UPDATE',
          c.targetId,
          agencyId
        );
      const authority = await assertManagementCommitAuthority({
        tx,
        agencyId,
        actorMember,
        agencyAlreadyLocked: true,
        creatorIds,
        permissionKey:
          !cancel && human.has(c) ? human.permission(c) :
          cancel || c.action.startsWith("account.") || c.action.startsWith("billing.")
            ? null
            : c.action === "workspace.update"
              ? "workspace.manage_settings"
              : "creators.manage",
        requireBroadCreatorScope: !cancel && c.action === "creator.create",
      });
      if (!cancel && c.action.startsWith("billing.")) billingControl.assertBillingOwner(authority.member);
      if(!cancel && c.action === "operation.control") await require("./operational-command-service").authorizeExtra(tx,authority.member,c.payload);
      const store = async (status, reference) => {
        const encoded = JSON.stringify(reference);
        if (Buffer.byteLength(encoded) > 8192)
          throw fail("MANAGEMENT_COMMAND_RECEIPT_LIMIT", "Receipt exceeds limit", 500);
        await tx.$executeRawUnsafe(
          'INSERT INTO "ManagementCommandReceipt" ("id","agencyId","userId","action","targetId","fingerprint","status","reference") VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',
          id,
          agencyId,
          userId,
          c.action,
          c.targetId,
          c.fingerprint,
          status,
          encoded
        );
      };
      if (cancel) {
        if (!prior) await store("ABANDONED", {});
        return {
          ok: true,
          commandId: c.commandId,
          alreadyCommitted: prior?.status === "COMMITTED",
          abandoned: !prior || prior.status === "ABANDONED",
        };
      }
      if (prior?.status === "ABANDONED") {
        const ref = prior.reference;
        const rejection = ref?.rejection === 1 && businessFailure(c, ref.code, ref.field);
        if (rejection) return { rejection };
        throw fail("MANAGEMENT_COMMAND_ABANDONED", "This command was cancelled");
      }
      if (prior) {
        const current = await currentResult(tx, agencyId, userId, authority.member, c, prior.reference);
        const available = boundedResult(current) && commandResultDigest(c,stable(current)) === prior.reference.resultDigest;
        return {
          ok: true,
          commandId: c.commandId,
          action: c.action,
          replayed: true,
          resultUnavailable: !available,
          result: available ? stable(current) : null,
        };
      }
      let value;
      if (protectedMutation) await tx.$executeRawUnsafe("SAVEPOINT settings_command");
      try {
        if (c.refusal) throw c.refusal;
        if (preparationError) throw preparationError;
        value = await apply(tx, agencyId, userId, authority.member, deviceId, c, context, preparedAvatar);
      } catch (error) {
        const rejection = protectedMutation && businessFailure(c, error?.code, error?.field);
        if (rejection && error.status === rejection.status) {
          // Retain the principal, command and workspace locks. No domain
          // effects or deferred publications may accompany a refusal.
          await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT settings_command");
          await tx.$executeRawUnsafe("RELEASE SAVEPOINT settings_command");
          discardCommitHints(context);
          await store("ABANDONED", { rejection: 1, code: rejection.code, field: rejection.field });
          return { rejection, range: c.action === "automation.control" ? error.range : undefined };
        }
        // A definitive business refusal is meaningful only after checking the
        // receipt for this principal and command. Never infer it from HTTP alone.
        if (c.action === "media.delete" && c.payload.deleteFence && error?.status === 409 &&
            ["MEDIA_DELETE_GENERATION_CHANGED", "MEDIA_LIBRARY_CUSTOM_PIPELINE_OWNED"].includes(error.code)) {
          error.finalAutomationCommandId = c.commandId;
        }
        if (c.action === "operation.control" && (error?.code === "OPERATION_VERSION_CONFLICT" ||
            (c.payload.family === "vault" && ["VAULT_CATALOG_STAGING_INCOMPLETE", "VAULT_CATALOG_PAUSED", "VAULT_CATALOG_OWNER_CONFLICT", "VAULT_UNSORTED_JOB_NOT_ACTIVE"].includes(error?.code)) ||
            ["automation_delivery", "automation_candidate", "automation_plan"].includes(c.payload.family))
            && [400, 404, 409, 422].includes(error?.status) && error.code &&
            !["MANAGEMENT_COMMAND_CONFLICT", "OPERATION_RESULTS_UNAVAILABLE"].includes(error.code)) {
          error.finalAutomationCommandId = c.commandId;
        }
        throw error;
      }
      if (protectedMutation) await tx.$executeRawUnsafe("RELEASE SAVEPOINT settings_command");
      // No snapshots of notes, names or ciphertext in the receipt. These belong to
      // their canonical rows. Recovery compares a digest under fresh authority.
      const reference = {
        creatorIds,
        ...(value.humanReference ? {humanReference:value.humanReference} : {}),
        ...(value.billingReference ? { billingReference: value.billingReference } : {}),
        ...(c.action === "creator.beginConnection"
          ? { connectionMode: value.mode, connectionGeneration: value.connectionGeneration }
          : {}),
        ...(value.creator
          ? { creatorId: value.creator.id, creatorIds: [...new Set([...creatorIds, value.creator.id])] }
          : {}),
        ...(value.proxy ? { proxyId: value.proxy.id } : {}),
        ...(value.unchanged !== undefined ? { unchanged: value.unchanged } : {}),
        ...(value.runtimeChanged !== undefined ? { runtimeChanged: value.runtimeChanged } : {}),
        ...(c.action === "network.delete"
          ? { deletion: { ok: true, deleted: value.deleted, alreadyDeleted: value.alreadyDeleted } }
          : {}),
      };
      // Use the same public projection at commit and replay; domain helper-only
      // actor fields never become a response or change the digest.
      const projection = await currentResult(tx, agencyId, userId, authority.member, c, reference);
      if (!boundedResult(projection))
        throw fail("MANAGEMENT_COMMAND_RESULT_LIMIT", "Canonical result exceeds the response limit", 413);
      const result = stable(projection);
      await audit({
        required: true,
        db: tx,
        agencyId,
        actorUserId: userId,
        action: "management_command.committed",
        targetType: c.action,
        targetId: value.creator?.id || value.proxy?.id || c.targetId || agencyId,
        metadata: { commandId: c.commandId },
      });
      await store("COMMITTED", { ...reference, resultDigest: commandResultDigest(c,result) });
      if (c.action.startsWith("network.")) {
        for (const creatorId of creatorIds) {
          const profile = await tx.creatorNetworkProfile.findUnique({
            where: { agencyId_creatorId: { agencyId, creatorId } },
          });
          if (profile)
            deferCommitHint(context, `network:${creatorId}`, () =>
              publishDesktopControlEvent({
                type: "NETWORK_REVISION_CHANGED",
                agencyId,
                creatorId,
                networkVersion: profile.version,
                sourceDeviceId: deviceId,
              })
            );
        }
      }
      return { ok: true, commandId: c.commandId, action: c.action, replayed: false, resultUnavailable: false, result };
    },
    // Database-only owners may retry a confirmed serialization rollback.
    // Two claims can have the same expectedUpdatedAt before either obtains
    // the lock. A fresh attempt checks the receipt, authority, original CAS
    // and claim window again. Unknown commit outcomes are never retried.
    { profile: "SECRET_WRITE", authority: { kind: "MANAGEMENT_COMMAND", agencyId, userId },
      maxAttempts: replayablePlanningControl || mediaControl || (!cancel && (c.action === "creator.retire" || c.action === "claims.tip")) ? 3 : 1 }
  );
  // Only the completed root commit is proof. Exceptions during commit and
  // conflicts on a concurrent receipt cannot reach this branch.
  if (outcome.rejection) throw new ManagementRefusal(c, outcome.rejection, outcome.range);
  return outcome;
}
module.exports = { executeManagementCommand };
