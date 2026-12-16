"use strict";
const c = require("./common");
class DialogChanges {
  constructor(dialogs, core) {
    this.dialogs = dialogs;
    this.db = dialogs.db;
    this.core = core;
  }
  async purchase(ctx, input, command, receiptInput = { operation: "purchase", input }) {
    const result = await this.dialogs.commitPurchase(ctx, input, command, receiptInput);
    return result
      ? { found: true, changed: result.summary.updated > 0, needsProviderValidation: false }
      : { found: false, changed: false, needsProviderValidation: false };
  }

  async apply(ctx, input, command) {
    const change = input.change;
    c.check(change?.creatorId === ctx.creatorId, "DIALOG_CHANGE_SCOPE_INVALID", 403);
    const event = c.object(change.event),
      server = change.source === "SERVER";
    let result;
    if (server || event.type === "ppv_purchase_received") {
      let payload = server ? c.object(event.payload) : event,
        revision = 0,
        opened = true;
      if (server) {
        const authoritative = await c.one(
          this.core,
          'SELECT * FROM "CreatorEntityCurrent" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "entityType"=\'MESSAGE_PURCHASE\' AND "entityId"=$3',
          ctx.agencyId,
          ctx.creatorId,
          event.entityId
        );
        c.check(authoritative, "DIALOG_CANONICAL_PROOF_UNAVAILABLE", 409);
        payload = authoritative.payload;
        revision = String(authoritative.revision);
        opened = !authoritative.tombstone && payload.opened === true;
      }
      const messageId = c.platformId(String(payload.messageId || payload.purchaseMessageId || ""));
      c.check(!payload.dialogId || payload.dialogId === input.dialogId, "DIALOG_PURCHASE_SCOPE_INVALID", 403);
      result = await this.purchase(
        ctx,
        {
          dialogId: input.dialogId,
          messageId,
          kind: server ? "canonical" : "provider",
          opened,
          live: !server,
          revision,
          // Keep wire validation for 268. Ordering uses the DB-issued marker
          // or continuous transport age, never a workstation timestamp.
          observedAt: c.iso(change.receivedAt),
          ...(server && !opened && input.providerPurchaseObservation?.observation
            ? { providerPurchaseObservation: input.providerPurchaseObservation } : {}),
        },
        command,
        { operation: "changes.apply", input }
      );
      if (!result.found)
        return {
          status: "WAITING",
          dependency: `message:${ctx.creatorId}:${input.dialogId}:${messageId}`,
          reason: "message_not_collected",
        };
    } else {
      c.check(input.message && Array.isArray(change.presentFields), "DIALOG_CHANGE_MESSAGE_REQUIRED", 400);
      const commit = await this.dialogs.commitScanPage(
        ctx,
        { dialogId: input.dialogId, messages: [input.message], statePatch: {}, presentFields: change.presentFields },
        command
      );
      if (!commit) return {
        status: "WAITING",
        dependency: `message:${ctx.creatorId}:${input.dialogId}:${input.message.messageId}`,
        reason: "message_creation_time_missing",
      };
      result = { changed: commit.summary.inserted + commit.summary.updated > 0 };
    }
    return { status: result.changed ? "APPLIED" : "ALREADY_APPLIED", receiptId: change.id };
  }
  async due(ctx, input) {
    // Exhausted expired leases are terminal work, not eligible queue entries.
    // Repair a bounded batch before pagination; the eligibility predicate also
    // excludes the remaining exhausted tail so healthy work cannot be hidden.
    await c.exec(this.db, `WITH expired AS (
      SELECT scope_id,dialog_id,owner FROM dialog_archive_debt
      WHERE scope_id=$1::text AND desired>completed AND status<>'STOPPED'
        AND attempts>=12 AND next_at<=now()
      ORDER BY next_at,dialog_id,owner LIMIT 64 FOR UPDATE SKIP LOCKED
    ) UPDATE dialog_archive_debt d SET status='STOPPED',reason='attempt_limit:interrupted_handoff',lease_device=NULL
      FROM expired e WHERE (d.scope_id,d.dialog_id,d.owner)=(e.scope_id,e.dialog_id,e.owner)
        AND d.attempts>=12 AND d.next_at<=now() AND d.status<>'STOPPED'`, ctx.scopeId);
    return (
      await c.rows(
        this.db,
        "SELECT * FROM dialog_archive_debt WHERE scope_id=$1 AND desired>completed AND status<>'STOPPED' AND attempts<12 AND next_at<=now() ORDER BY next_at,dialog_id,owner LIMIT $2",
        ctx.scopeId,
        Math.min(32, input.limit || 16)
      )
    ).map((r) => ({
      creatorId: ctx.creatorId,
      dialogId: r.dialog_id,
      owner: r.owner,
      version: Number(r.desired),
      attempts: r.attempts,
    }));
  }
  async reserve(ctx, input) {
    return Boolean(
      await c.exec(
        this.db,
        "UPDATE dialog_archive_debt SET status='RUNNING',attempts=attempts+1,next_at=now()+interval '5 minutes',lease_device=$6::text WHERE scope_id=$1::text AND dialog_id=$2::text AND owner=$3::text AND desired=$4::bigint AND attempts=$5::integer AND attempts<12 AND next_at<=now() AND desired>completed AND status<>'STOPPED'",
        ctx.scopeId,
        input.dialogId,
        input.owner,
        input.version,
        input.attempts,
        ctx.deviceId
      )
    );
  }
  async complete(ctx, input) {
    c.check(Number.isSafeInteger(input.attempts) && input.attempts >= 0, "DIALOG_DEBT_ATTEMPT_REQUIRED", 400);
    await c.exec(
      this.db,
      "UPDATE dialog_archive_debt SET completed=GREATEST(completed,$4::bigint),status=CASE WHEN desired<=$4::bigint THEN 'HANDED_OFF' ELSE status END,receipt_id=$5::text WHERE scope_id=$1::text AND dialog_id=$2::text AND owner=$3::text AND lease_device=$6::text AND desired>completed AND desired>=$4::bigint AND status='RUNNING' AND next_at>now() AND attempts=$7::integer",
      ctx.scopeId,
      input.dialogId,
      input.owner,
      input.version,
      String(input.receiptId || "").slice(0, 240),
      ctx.deviceId,
      input.attempts + 1
    );
  }
  async settle(ctx, input, kind) {
    c.check(Number.isSafeInteger(input.attempts) && input.attempts >= 0, "DIALOG_DEBT_ATTEMPT_REQUIRED", 400);
    const wait = kind === "wait";
    await c.exec(
      this.db,
      `UPDATE dialog_archive_debt SET status=CASE WHEN $7::text='stop' OR attempts-$8::integer>=12 THEN 'STOPPED' ELSE 'WAITING' END,
    attempts=GREATEST(0,attempts-$8::integer),next_at=now()+interval '30 seconds',reason=$5::text,lease_device=NULL WHERE scope_id=$1::text AND dialog_id=$2::text AND owner=$3::text AND desired=$4::bigint AND lease_device=$6::text AND status='RUNNING' AND attempts=$9::integer AND next_at>now()`,
      ctx.scopeId,
      input.dialogId,
      input.owner,
      input.version,
      String(input.reason || "").slice(0, 300),
      ctx.deviceId,
      kind,
      wait ? 1 : 0,
      input.attempts + 1
    );
  }
}
module.exports = { DialogChanges };
