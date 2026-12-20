"use strict";
const c = require("./common");
const obs = require("./dialog-observations");
const { decimalUsdCents, usdAmountFromCents } = require("../currency-contract");
const { pruneDialogHistory } = require("./garbage-collection");
const { HISTORY_PROJECTION, historyFragment } = require("./ai-context-policy");
const THREAD_BYTES = 16384,
  MESSAGE_OVERHEAD = 1536,
  RECEIPT_BYTES = 4096,
  MAX_PAGE_BYTES = 524288;
const STATE_FIELDS = new Set([
  "fullScanDone",
  "fullScanGeneration",
  "newestMessageId",
  "newestMessageAt",
  "lastScanAt",
  "scanError",
  "scanCursorId",
  "scanMode",
  "scanHasMore",
  "scanPagesDone",
  "scanStartedAt",
  "scanPausedAt",
  "collectionComplete",
]);
function emptyStats() {
  return {
    messagesCount: 0,
    creatorMessagesCount: 0,
    userMessagesCount: 0,
    mediaMessagesCount: 0,
    mediaCount: 0,
    paidMessagesCount: 0,
    openedCount: 0,
    purchasedMessagesCount: 0,
    totalPriceCents: 0,
    unknownCount: 0,
  };
}
function contribution(m) {
  if (!m) return emptyStats();
  return {
    messagesCount: 1,
    creatorMessagesCount: m.sender === "creator" ? 1 : 0,
    userMessagesCount: m.sender === "user" ? 1 : 0,
    mediaMessagesCount: m.mediaIds.length ? 1 : 0,
    mediaCount: m.mediaIds.length,
    paidMessagesCount: m.price > 0 ? 1 : 0,
    openedCount: m.opened ? 1 : 0,
    purchasedMessagesCount: m.sender === "creator" && m.price > 0 && m.opened ? 1 : 0,
    totalPriceCents: m.priceCents ?? 0,
    unknownCount: obs.unknownCount(m, true),
  };
}
async function threadStats(db, thread) {
  const saved = thread.stats || {};
  const stats = { ...emptyStats(), ...saved, totalPriceCents:saved.totalPriceCents ?? decimalUsdCents(saved.totalPrice) ?? 0 };
  // Seed a v1 thread only once, while its dialog is already locked. Untouched
  // v1 rows (including deleted-at-source messages) must remain visible gaps.
  if (saved.unknownCount == null && saved.messagesCount) {
    const row = await c.one(db, `SELECT count(*) n FROM dialog_archive_message
      WHERE scope_id=$1 AND dialog_id=$2 AND sender='creator' AND data->>'moneyVersion' IS DISTINCT FROM '2'
        AND (price_cents IS NULL OR price_cents=0 OR
          (provider_observed_at IS NULL AND NOT provider_opened AND NOT canonical_opened))`,
      thread.scope_id, thread.dialog_id);
    stats.unknownCount = Number(row.n);
  }
  return stats;
}
function accumulate(stats, before, after) {
  for (const key of Object.keys(emptyStats())) {
    const value = Number(stats[key] || 0) + (after[key] - before[key]);
    c.check(Number.isSafeInteger(value) && value >= 0, "DIALOG_AGGREGATE_INVALID");
    stats[key] = value;
  }
  stats.totalPrice = usdAmountFromCents(stats.totalPriceCents);
}
function comparable(m, includeMediaEvidence = true) {
  return {
    platformCreatorId: m.platformCreatorId,
    platformFanId: m.platformFanId,
    platformAuthorId: m.platformAuthorId,
    sender: m.sender,
    text: m.text,
    mediaIds: m.mediaIds,
    ...(includeMediaEvidence && m.mediaEvidence ? { mediaEvidence: m.mediaEvidence } : {}),
    price: m.price,
    createdAt: m.createdAt,
    changedAt: m.changedAt,
  };
}
function normalizeMediaEvidence(value, mediaIds) {
  if (value == null) return null;
  const proof = c.object(value);
  c.check(proof.version === 1 && proof.complete === true
    && Array.isArray(proof.creatorMediaIds) && Array.isArray(proof.excludedMediaIds)
    && proof.creatorMediaIds.length <= 100 && proof.excludedMediaIds.length <= 100,
  "DIALOG_MEDIA_EVIDENCE_INVALID", 400);
  const creatorMediaIds = proof.creatorMediaIds.map(c.platformId).sort();
  const excludedMediaIds = proof.excludedMediaIds.map(c.platformId).sort();
  c.check(new Set(creatorMediaIds).size === creatorMediaIds.length
    && new Set(excludedMediaIds).size === excludedMediaIds.length
    && !creatorMediaIds.some(id => excludedMediaIds.includes(id))
    && creatorMediaIds.every(id => mediaIds.includes(id))
    && !excludedMediaIds.some(id => mediaIds.includes(id)), "DIALOG_MEDIA_EVIDENCE_INVALID", 400);
  return { version: 1, complete: true, creatorMediaIds, excludedMediaIds };
}
function mergeMediaEvidence(previous, incoming) {
  if (!previous && !incoming) return null;
  const excludedMediaIds = [...new Set([...(previous?.excludedMediaIds || []), ...(incoming?.excludedMediaIds || [])])].sort();
  // An old PC or delayed provider response cannot revive a previously proven
  // fan attachment as creator-owned. It needs a separate reviewed correction.
  c.check(!(incoming?.creatorMediaIds || []).some(id => (previous?.excludedMediaIds || []).includes(id)),
    "DIALOG_MEDIA_OWNERSHIP_CONFLICT", 409);
  const creatorMediaIds = [...new Set([...(previous?.creatorMediaIds || []), ...(incoming?.creatorMediaIds || [])])]
    .filter(id => !excludedMediaIds.includes(id)).sort();
  c.check(creatorMediaIds.length <= 100 && excludedMediaIds.length <= 100, "DIALOG_MEDIA_EVIDENCE_TOO_LARGE", 413);
  return { version: 1, complete: true, creatorMediaIds, excludedMediaIds };
}
function normalize(ctx, dialogId, raw, partial = false) {
  c.check(
    raw && raw.creatorId === ctx.creatorId && String(raw.dialogId) === dialogId,
    "DIALOG_MESSAGE_SCOPE_MISMATCH",
    403
  );
  const messageId = c.platformId(raw.messageId),
    fanId = c.platformId(raw.platformFanId || dialogId);
  c.check(fanId === dialogId, "DIALOG_FAN_IDENTITY_MISMATCH", 400);
  c.check(
    !raw.platformCreatorId || raw.platformCreatorId === ctx.platformCreatorId,
    "DIALOG_CREATOR_IDENTITY_MISMATCH",
    403
  );
  c.check(raw.sender === "creator" || raw.sender === "user", "DIALOG_AUTHOR_REQUIRED", 400);
  const author = c.platformId(raw.platformAuthorId || (raw.sender === "creator" ? ctx.platformCreatorId : fanId));
  c.check(
    author === (raw.sender === "creator" ? ctx.platformCreatorId : fanId),
    "DIALOG_AUTHOR_IDENTITY_MISMATCH",
    400
  );
  c.check(typeof raw.text === "string" && Buffer.byteLength(raw.text) <= 65536, "DIALOG_MESSAGE_TOO_LARGE", 413);
  c.check(Array.isArray(raw.mediaIds) && raw.mediaIds.length <= 100, "DIALOG_MEDIA_INVALID", 400);
  const money = obs.normalizeMoney(raw);
  const m = {
    messageId,
    platformCreatorId: ctx.platformCreatorId,
    platformFanId: fanId,
    platformAuthorId: author,
    sender: raw.sender,
    text: raw.text,
    mediaIds: [...new Set(raw.mediaIds.map(c.platformId))],
    ...money,
    createdAt: partial ? null : c.iso(raw.createdAt),
    changedAt: raw.changedAt ? c.iso(raw.changedAt) : null,
    source: raw.source === "delta_scan" ? "delta_scan" : "full_scan",
  };
  if (raw.mediaEvidence != null) {
    c.check(m.sender === "creator", "DIALOG_MEDIA_EVIDENCE_AUTHOR_INVALID", 400);
    m.mediaEvidence = normalizeMediaEvidence(raw.mediaEvidence, m.mediaIds);
  }
  c.bounded(m, 98304);
  return m;
}
function publicRecord(ctx, dialogId, row) {
  // A read contains effective state, never a fresh provider observation.
  const { providerPurchaseObservedAt: _observation, providerRevision: _provider, providerConflict: _conflict,
    priceRevision: _price, priceChangedAt: _priceAt, textRevision: _text, textChangedAt: _textAt,
    mediaRevision: _media, mediaChangedAt: _mediaAt, ...data } = row.data;
  const money = obs.moneyOf(row);
  return {
    ...data,
    id: `${ctx.creatorId}:${dialogId}:${row.message_id}`,
    creatorId: ctx.creatorId,
    dialogId,
    ...money,
    presentFields: data.presentFields ?? ["createdAt", "text", "mediaIds",
      ...(money.priceCents == null ? [] : ["price"]), ...(money.opened == null ? [] : ["opened"])],
    firstSeenAt: c.iso(row.first_seen_at),
    updatedAt: row.data.updatedAt || c.iso(row.first_seen_at),
  };
}
class DialogRepository {
  constructor(db, admitGrowth = async () => {}) {
    this.db = db;
    this.admitGrowth = admitGrowth;
  }
  async beginObservation(ctx, input) {
    const scope = await this.scope(ctx);
    return obs.issueObservation(this.db, ctx, input, scope);
  }
  async scope(ctx, db = this.db) {
    let row = await c.one(
      db,
      `SELECT *,${obs.CLOCK_SQL} AS db_us FROM dialog_archive_scope WHERE scope_id=$1 AND agency_id=$2`,
      ctx.scopeId,
      ctx.agencyId
    );
    if (!row) {
      await c.exec(
        db,
        `INSERT INTO dialog_archive_scope(scope_id,agency_id,platform,platform_creator_id,epoch) VALUES($1::text,$2::text,'onlyfans',$3::text,$4::text) ON CONFLICT DO NOTHING`,
        ctx.scopeId,
        ctx.agencyId,
        ctx.platformCreatorId,
        c.randomUUID()
      );
      row = await c.one(
        db,
        `SELECT *,${obs.CLOCK_SQL} AS db_us FROM dialog_archive_scope WHERE scope_id=$1 AND agency_id=$2`,
        ctx.scopeId,
        ctx.agencyId
      );
    }
    c.check(row && row.platform_creator_id === ctx.platformCreatorId, "DIALOG_SCOPE_INVALID", 403);
    if (ctx.expectedEpoch) c.check(ctx.expectedEpoch === row.epoch, "DIALOG_STORAGE_EPOCH_CHANGED");
    return row;
  }
  async thread(ctx, dialogId, db = this.db) {
    c.platformId(dialogId);
    let row = await c.one(
      db,
      `SELECT *,${obs.CLOCK_SQL} AS db_us FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id=$2`,
      ctx.scopeId,
      dialogId
    );
    if (row) return row;
    const added = await c.rows(
      db,
      `INSERT INTO dialog_archive_thread(scope_id,dialog_id,platform_fan_id,stats) VALUES($1::text,$2::text,$2::text,$3::jsonb) ON CONFLICT DO NOTHING RETURNING dialog_id`,
      ctx.scopeId,
      dialogId,
      JSON.stringify(emptyStats())
    );
    if (added.length) {
      const charged = await c.rows(
        db,
        `UPDATE dialog_archive_scope SET used_bytes=used_bytes+$2::bigint WHERE scope_id=$1::text AND used_bytes+$2::bigint<=quota_bytes RETURNING scope_id`,
        ctx.scopeId,
        THREAD_BYTES
      );
      c.check(charged.length, "DIALOG_STORAGE_LIMIT", 507);
    }
    return c.one(db, `SELECT *,${obs.CLOCK_SQL} AS db_us FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id=$2`, ctx.scopeId, dialogId);
  }
  state(ctx, scope, thread) {
    return {
      id: `${ctx.creatorId}:${thread.dialog_id}`,
      creatorId: ctx.creatorId,
      dialogId: thread.dialog_id,
      fullScanDone: false,
      newestMessageId: thread.upper_id,
      newestMessageAt: thread.upper_at ? c.iso(thread.upper_at) : null,
      lastScanAt: null,
      scanError: null,
      scanCursorId: null,
      scanMode: null,
      scanHasMore: false,
      scanPagesDone: 0,
      scanPausedAt: null,
      ...thread.state,
      revision: String(thread.revision || 0),
      scanStartedAt: thread.collector_token || null,
      updatedAt: c.iso(thread.updated_at),
      collectionFromAt: c.iso(scope.collection_from),
      storageEpoch: scope.epoch,
      storageStatus: scope.status,
      storageUsedBytes: Number(scope.used_bytes),
      storageLimitBytes: Number(scope.quota_bytes),
    };
  }
  async getState(ctx, input) {
    return c.transaction(this.db, async (tx) => {
      const scope = await this.scope(ctx, tx);
      const dialogId = c.platformId(input.dialogId);
      const thread = (await c.one(
        tx,
        `SELECT *,${obs.CLOCK_SQL} AS db_us FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id=$2`,
        ctx.scopeId,
        dialogId
      )) || { dialog_id: dialogId, upper_id: null, upper_at: null, state: {}, updated_at: scope.created_at };
      return this.state(ctx, scope, thread);
    });
  }
  async prune(ctx, { skipLocked = false } = {}) {
    return c.transaction(this.db, async (tx) => {
      const locked = await c.one(tx, `SELECT scope_id FROM dialog_archive_scope WHERE scope_id=$1 FOR UPDATE${skipLocked ? " SKIP LOCKED" : ""}`, ctx.scopeId);
      if (!locked) return { skipped: true, receipts: 0, pages: 0, freedBytes: 0 };
      return pruneDialogHistory(tx, ctx.scopeId);
    });
  }
  async getStatus(ctx) {
    await this.scope(ctx);
    await this.prune(ctx);
    const s = await this.scope(ctx);
    return {
      mode: "server",
      platformCreatorId: s.platform_creator_id,
      epoch: s.epoch,
      collectionFromAt: c.iso(s.collection_from),
      usedBytes: Number(s.used_bytes),
      limitBytes: Number(s.quota_bytes),
      status: s.status,
      inventoryComplete: s.inventory_complete,
    };
  }
  async lease(ctx, thread, patch, db, expectedEpisode) {
    // A lease timeout permits a new owner to acquire, never an old owner to
    // finish/error a newer episode. Fence terminal and paused writes as well.
    c.check(expectedEpisode === (thread.collector_token || null), "DIALOG_COLLECTOR_LEASE_LOST");
    const starting = Object.hasOwn(patch, "scanStartedAt");
    if (starting) {
      c.text(patch.scanStartedAt);
      c.check(["full", "delta"].includes(patch.scanMode), "DIALOG_SCAN_MODE_INVALID", 400);
      c.check(
        !thread.collector_until ||
          new Date(thread.collector_until).getTime() <= Number(thread.db_us) / 1000 ||
          thread.collector_device === ctx.deviceId,
        "DIALOG_COLLECTOR_BUSY",
        423
      );
    } else {
      c.check(thread.collector_token && thread.collector_device === ctx.deviceId, "DIALOG_COLLECTOR_LEASE_LOST");
    }
    const released = patch.scanHasMore === false || Boolean(patch.scanPausedAt) || Boolean(patch.scanError);
    await c.exec(
      db,
      `UPDATE dialog_archive_thread SET collector_device=$3::text,collector_token=$4::text,collector_until=CASE WHEN $5::boolean THEN now() ELSE now()+interval '2 minutes' END WHERE scope_id=$1::text AND dialog_id=$2::text`,
      ctx.scopeId,
      thread.dialog_id,
      ctx.deviceId,
      patch.scanStartedAt || thread.collector_token,
      released
    );
  }
  async markState(ctx, input) {
    return c.transaction(this.db, async (tx) => {
      await this.scope(ctx, tx);
      const scope = await c.one(tx, "SELECT * FROM dialog_archive_scope WHERE scope_id=$1 FOR UPDATE", ctx.scopeId);
      c.check(input.storageEpoch === scope.epoch, "HISTORY_INPUT_CONFLICT");
      const thread = await this.thread(ctx, c.platformId(input.dialogId), tx);
      const patch = Object.fromEntries(Object.entries(c.object(input.patch)).filter(([k]) => STATE_FIELDS.has(k)));
      // Only a committed collection page can establish completeness or advance its durable cursor.
      delete patch.fullScanDone;
      delete patch.collectionComplete;
      delete patch.newestMessageId;
      delete patch.newestMessageAt;
      delete patch.scanCursorId;
      delete patch.scanPagesDone;
      c.bounded(patch, 2000);
      await this.lease(ctx, thread, patch, tx, input.expectedEpisode);
      if (patch.scanStartedAt && patch.scanStartedAt !== thread.state.scanStartedAt) {
        patch.scanCursorId = null;
        patch.scanPagesDone = 0;
        patch.knownBefore = obs.iso(thread.db_us);
        if (patch.scanMode === "full") {
          patch.fullScanGeneration = patch.fullScanGeneration ?? null;
          patch.coverageProof = null;
          patch.proofInProgress = null;
        } else delete patch.fullScanGeneration;
      }
      if (!patch.scanStartedAt || patch.scanStartedAt === thread.state.scanStartedAt) delete patch.fullScanGeneration;
      if (patch.fullScanGeneration != null) c.text(patch.fullScanGeneration);
      if (patch.scanError) patch.coverageProof = null;
      const next = { ...thread.state, ...patch };
      if (!next.coverageProof) delete next.coverageProof;
      await c.exec(
        tx,
        "UPDATE dialog_archive_thread SET state=$3::jsonb,updated_at=now() WHERE scope_id=$1::text AND dialog_id=$2::text",
        ctx.scopeId,
        input.dialogId,
        JSON.stringify(next)
      );
      return this.state(ctx, scope, { ...thread, state: next, updated_at: obs.iso(thread.db_us) });
    });
  }
  async commitPurchase(ctx, input, command, receiptInput) {
    const dialogId = c.platformId(input.dialogId), messageId = c.platformId(input.messageId);
    const requestHash = c.hash(receiptInput);
    if (command) c.commandId(command, { receiptReplay: true });
    try {
      return await c.transaction(this.db, async (tx) => {
        await this.scope(ctx, tx);
        let scope = await c.one(tx, "SELECT * FROM dialog_archive_scope WHERE scope_id=$1 FOR UPDATE", ctx.scopeId);
        if (command) {
          const receipt = await c.one(tx,
            "SELECT * FROM dialog_archive_receipt WHERE scope_id=$1 AND command_id=$2", ctx.scopeId, command);
          if (receipt) {
            c.check(receipt.request_hash === requestHash, "DIALOG_COMMAND_CONFLICT");
            return receipt.result;
          }
        }
        // Read under the same scope lock as all archive writers. A purchase
        // owns purchase evidence only; it never replays a content snapshot.
        const old = await c.one(tx,
          "SELECT * FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND message_id=$3",
          ctx.scopeId, dialogId, messageId);
        if (!old) return null;
        if (command) c.commandId(command);
        await this.admitGrowth();
        await pruneDialogHistory(tx, ctx.scopeId, 32);
        const thread = await this.thread(ctx, dialogId, tx);
        const data = { ...old.data, ...obs.moneyOf(old) };
        const stamp = obs.verifyObservation(scope, ctx, dialogId,
          input.providerPurchaseObservation?.observation ?? input.observation, null, messageId)
          || obs.liveRevision(ctx, thread.db_us);
        const {providerOpened, canonicalOpened, canonicalRevision, providerObservedAt} =
          obs.mergePurchase(old, data, input, stamp, thread.db_us);
        const changed = old.data.moneyVersion !== 2 || providerOpened !== old.provider_opened || canonicalOpened !== old.canonical_opened
          || canonicalRevision !== String(old.canonical_revision) || data.providerRevision !== (old.data.providerRevision ?? null)
          || data.providerOpened !== obs.moneyOf(old).providerOpened || data.purchaseConflict !== Boolean(old.data.purchaseConflict);
        const summary = { inserted: 0, updated: changed ? 1 : 0, duplicates: changed ? 0 : 1 };
        let delta = command ? RECEIPT_BYTES : 0;
        let revision = Number(thread.revision), stats = await threadStats(tx, thread);
        if (changed) {
          revision++;
          data.updatedAt = obs.iso(thread.db_us);
          const bytes = Buffer.byteLength(JSON.stringify(data)) + MESSAGE_OVERHEAD;
          delta += bytes - Number(old.storage_bytes);
          const before = contribution(publicRecord(ctx, dialogId, old)), after = contribution(data);
          accumulate(stats,before,after);
          await c.exec(tx, `UPDATE dialog_archive_message SET provider_opened=$4::boolean,canonical_opened=$5::boolean,
            canonical_revision=$6::bigint,provider_observed_at=$7::timestamptz,
            data=$8::jsonb,price_cents=$9::bigint,storage_bytes=$10::integer,revision=$11::bigint,
            content_hash=$12::text WHERE scope_id=$1::text AND dialog_id=$2::text AND message_id=$3::text`,
          ctx.scopeId, dialogId, messageId, providerOpened, canonicalOpened, canonicalRevision,
          providerObservedAt, JSON.stringify(data), data.priceCents, bytes, revision, c.hash(comparable(data)));
          const purchasedDelta = after.purchasedMessagesCount - before.purchasedMessagesCount;
          const centsDelta = data.priceCents === null ? 0 : purchasedDelta * data.priceCents;
          await c.exec(tx, `INSERT INTO dialog_archive_day(scope_id,day,dialog_id,ppv_opened,purchased_cents,unknown_count)
            VALUES($1::text,$2::date,$3::text,$4::bigint,$5::bigint,$6::bigint) ON CONFLICT(scope_id,day,dialog_id) DO UPDATE SET
            ppv_opened=dialog_archive_day.ppv_opened+EXCLUDED.ppv_opened,
            purchased_cents=dialog_archive_day.purchased_cents+EXCLUDED.purchased_cents,
            unknown_count=dialog_archive_day.unknown_count+EXCLUDED.unknown_count`,
          ctx.scopeId, c.iso(old.created_at).slice(0, 10), dialogId, purchasedDelta, centsDelta, after.unknownCount - obs.unknownCount(old.data));
          await c.exec(tx, `UPDATE dialog_archive_thread SET revision=$3::bigint,rewrite_revision=$3::bigint,stats=$4::jsonb,updated_at=now()
            WHERE scope_id=$1::text AND dialog_id=$2::text`, ctx.scopeId, dialogId, revision, JSON.stringify(stats));
          await c.exec(tx, `INSERT INTO dialog_archive_outbox(scope_id,dialog_id,revision,rewrite_revision) VALUES($1::text,$2::text,$3::bigint,$3::bigint)
            ON CONFLICT(scope_id,dialog_id) DO UPDATE SET revision=EXCLUDED.revision,rewrite_revision=EXCLUDED.rewrite_revision,retry_at=now()`,
          ctx.scopeId, dialogId, revision);
          await c.exec(tx, `INSERT INTO dialog_archive_debt(scope_id,dialog_id,owner,desired)
            SELECT $1::text,$2::text,x,$3::bigint FROM unnest(ARRAY['analysis','media','ui']) x
            ON CONFLICT(scope_id,dialog_id,owner) DO UPDATE SET desired=EXCLUDED.desired,status='WAITING',next_at=now(),attempts=0`,
          ctx.scopeId, dialogId, revision);
        }
        const charged = await c.rows(tx, `UPDATE dialog_archive_scope SET used_bytes=used_bytes+$2::bigint,revision=revision+$3::bigint,
          status='ACTIVE',relay_pending=relay_pending OR $3::bigint>0 WHERE scope_id=$1::text AND ($2::bigint<=0 OR used_bytes+$2::bigint<=quota_bytes) RETURNING *`,
        ctx.scopeId, delta, summary.updated);
        c.check(charged.length, "DIALOG_STORAGE_LIMIT", 507);
        scope = charged[0];
        const result = { summary, state: this.state(ctx, scope, { ...thread, revision, updated_at: changed ? obs.iso(thread.db_us) : thread.updated_at }) };
        c.bounded(result, RECEIPT_BYTES - 1024);
        if (command) await c.exec(tx, `INSERT INTO dialog_archive_receipt(scope_id,command_id,request_hash,result,expires_at)
          VALUES($1::text,$2::text,$3::text,$4::jsonb,now()+interval '2 days')`, ctx.scopeId, command, requestHash, JSON.stringify(result));
        return result;
      });
    } catch (error) {
      if (error.code === "DIALOG_STORAGE_LIMIT")
        await c.exec(this.db, "UPDATE dialog_archive_scope SET status='QUOTA_REACHED' WHERE scope_id=$1::text", ctx.scopeId);
      throw error;
    }
  }
  async commitScanPage(ctx, input, command, receiptInput = input, { direct = false } = {}) {
    const dialogId = c.platformId(input.dialogId);
    c.check(Array.isArray(input.messages) && input.messages.length <= 200, "DIALOG_BATCH_INVALID", 400);
    c.bounded(input, MAX_PAGE_BYTES);
    const partial = input.presentFields && !input.presentFields.includes("createdAt");
    const normalized = input.messages.map((m) => normalize(ctx, dialogId, m, partial)),
      requestHash = c.hash(receiptInput);
    if (command) c.commandId(command, { receiptReplay: true });
    try {
      return await c.transaction(this.db, async (tx) => {
        let scope = await this.scope(ctx, tx);
        scope = await c.one(tx, "SELECT * FROM dialog_archive_scope WHERE scope_id=$1 FOR UPDATE", ctx.scopeId);
        if (command) {
          const old = await c.one(
            tx,
            "SELECT * FROM dialog_archive_receipt WHERE scope_id=$1 AND command_id=$2",
            ctx.scopeId,
            command
          );
          if (old) {
            c.check(old.request_hash === requestHash, "DIALOG_COMMAND_CONFLICT");
            return old.result;
          }
          // An old command may retrieve its receipt, but can never execute again
          // after receipt retention or an independent database restore.
          c.commandId(command);
        }
        if (direct) input.messages.forEach(obs.assertDirectPrice);
        if (partial && !(await c.one(tx,
          "SELECT 1 FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND message_id=$3",
          ctx.scopeId, dialogId, normalized[0].messageId))) return null;
        await this.admitGrowth();
        let thread = await this.thread(ctx, dialogId, tx);
        const f = input.frontier;
        await pruneDialogHistory(tx, ctx.scopeId, 32);
        if (f) {
          c.text(f.episode);
          if (f.storageEpoch) c.check(f.storageEpoch === scope.epoch, "HISTORY_INPUT_CONFLICT");
          c.check(
            !thread.collector_token ||
              (thread.collector_token === f.episode && thread.collector_device === ctx.deviceId),
            "DIALOG_COLLECTOR_LEASE_LOST",
            409
          );
          c.check(
            !thread.collector_until ||
              new Date(thread.collector_until).getTime() < Number(thread.db_us) / 1000 ||
              thread.collector_device === ctx.deviceId,
            "DIALOG_COLLECTOR_BUSY",
            423
          );
          const old = await c.one(
            tx,
            "SELECT * FROM dialog_archive_page WHERE scope_id=$1 AND dialog_id=$2 AND episode=$3 AND cursor=$4",
            ctx.scopeId,
            dialogId,
            f.episode,
            f.cursor || ""
          );
          if (old) {
            c.check(old.request_hash === requestHash, "DIALOG_PAGE_REPLAY_CONFLICT");
            return old.result;
          }
          c.check((f.cursor || null) === (thread.state.scanCursorId || null), "DIALOG_SCAN_FRONTIER_CHANGED");
          if (f.nextCursor) {
            const cycle = await c.one(
              tx,
              "SELECT 1 FROM dialog_archive_page WHERE scope_id=$1 AND dialog_id=$2 AND episode=$3 AND cursor=$4",
              ctx.scopeId,
              dialogId,
              f.episode,
              f.nextCursor
            );
            c.check(!cycle && f.nextCursor !== f.cursor, "DIALOG_CURSOR_STALLED");
          }
        }
        const summary = { inserted: 0, updated: 0, duplicates: 0 };
        let delta = ((command ? 1 : 0) + (f ? 1 : 0)) * RECEIPT_BYTES,
          stats = await threadStats(tx, thread),
          revision = Number(thread.revision),
          rewrite = Number(thread.rewrite_revision);
        let upper = thread.upper_at ? { at: c.iso(thread.upper_at), id: thread.upper_id } : null;
        const priorRows = normalized.length
          ? await c.rows(
              tx,
              "SELECT * FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND message_id=ANY($3::text[])",
              ctx.scopeId,
              dialogId,
              normalized.map((m) => m.messageId)
            )
          : [];
        const priorById = new Map(priorRows.map((row) => [row.message_id, row])),
          writes = [],
          days = new Map();
        c.check(
          new Set(normalized.map((m) => m.messageId)).size === normalized.length,
          "DIALOG_DUPLICATE_MESSAGE_IN_PAGE",
          400
        );
        const pageStamp = obs.verifyObservation(scope, ctx, dialogId, f?.observation, f);
        let completePage = Boolean(pageStamp);
        for (const [index, candidate] of normalized.entries()) {
          const old = priorById.get(candidate.messageId);
          const raw = input.messages[index];
          const stamp = obs.verifyObservation(scope, ctx, dialogId, raw.observation, f,
            input.targeted ? candidate.messageId : null) || obs.liveRevision(ctx,thread.db_us);
          if (pageStamp && stamp !== pageStamp) completePage = false;
          if (partial) candidate.createdAt = c.iso(old.created_at);
          // The new server archive starts at activation; this is not an implicit local-history import.
          if (!old && new Date(candidate.createdAt) < new Date(scope.collection_from) && !input.targeted) {
            completePage = false;
            summary.duplicates++;
            continue;
          }
          const oldData = old ? publicRecord(ctx, dialogId, old) : null;
          const { next, observeMedia, observeProvider } =
            obs.mergeContent(old, candidate, raw, input.presentFields, stamp);
          if (old)
            c.check(
              (input.presentFields && !input.presentFields.includes("createdAt") ||
                candidate.createdAt === c.iso(old.created_at)) && candidate.sender === old.sender,
              "DIALOG_IMMUTABLE_IDENTITY_CONFLICT"
            );
          if (candidate.sender === "creator" && observeMedia) {
            // Attachments are historical observations. A sparse message update
            // cannot erase them. Only explicit fan-ownership evidence removes
            // an ID; an unknown legacy ID never becomes certified by this union.
            const mediaEvidence = mergeMediaEvidence(old?.data.mediaEvidence, candidate.mediaEvidence);
            const excluded = new Set(mediaEvidence?.excludedMediaIds || []);
            next.mediaIds = [...new Set([...(old?.data.mediaIds || []), ...candidate.mediaIds])]
              .filter(id => !excluded.has(id));
            c.check(next.mediaIds.length <= 100, "DIALOG_MEDIA_TOO_LARGE", 413);
            if (mediaEvidence) next.mediaEvidence = mediaEvidence;
          }
          const proof = input.purchaseProof?.messageId === candidate.messageId ? input.purchaseProof :
            observeProvider && candidate.providerOpened != null ? {kind:"provider",opened:candidate.providerOpened,live:Boolean(input.presentFields)} : null;
          const { providerOpened, canonicalOpened, canonicalRevision, providerObservedAt } =
            obs.mergePurchase(old, next, proof, stamp, thread.db_us);
          const fingerprint = c.hash(comparable(next));
          const duplicate = old &&
            old.content_hash === fingerprint &&
            old.provider_opened === providerOpened &&
            old.canonical_opened === canonicalOpened &&
            String(old.canonical_revision) === canonicalRevision &&
            old.data.moneyVersion === 2 &&
            old.data.providerOpened === next.providerOpened &&
            old.data.purchaseConflict === next.purchaseConflict &&
            old.data.priceConflict === next.priceConflict &&
            old.data.providerConflict === next.providerConflict;
          if (duplicate) {
            // Retain the newer observation fences even for equal content. Do
            // not invalidate history, publish debt, or touch day totals for it.
            summary.duplicates++;
            if (old.data.providerRevision === next.providerRevision &&
                old.data.priceRevision === next.priceRevision &&
                old.data.textRevision === next.textRevision &&
                old.data.mediaRevision === next.mediaRevision &&
                old.data.priceChangedAt === next.priceChangedAt &&
                old.data.textChangedAt === next.textChangedAt &&
                old.data.mediaChangedAt === next.mediaChangedAt) continue;
          }
          if (!duplicate) revision++;
          if (!duplicate && (old ||
            (upper && (next.createdAt < upper.at || (next.createdAt === upper.at && BigInt(next.messageId) < BigInt(upper.id))))))
            rewrite = revision;
          stats.oldestMessageAt =
            !stats.oldestMessageAt || next.createdAt < stats.oldestMessageAt ? next.createdAt : stats.oldestMessageAt;
          next.firstSeenAt = old ? c.iso(old.first_seen_at) : obs.iso(thread.db_us);
          next.updatedAt = duplicate ? old.data.updatedAt : obs.iso(thread.db_us);
          const bytes = Buffer.byteLength(JSON.stringify(next)) + MESSAGE_OVERHEAD;
          delta += bytes - Number(old?.storage_bytes || 0);
          const before = contribution(oldData),
            after = contribution(next);
          if (!duplicate) accumulate(stats,before,after);
          if (
            !upper ||
            next.createdAt > upper.at ||
            (next.createdAt === upper.at && BigInt(next.messageId) > BigInt(upper.id))
          )
            upper = { at: next.createdAt, id: next.messageId };
          writes.push({
            message_id: next.messageId,
            platform_creator_id: ctx.platformCreatorId,
            platform_fan_id: next.platformFanId,
            platform_author_id: next.platformAuthorId,
            created_at: next.createdAt,
            changed_at: next.changedAt,
            sender: next.sender,
            price_cents: next.priceCents,
            provider_opened: providerOpened,
            canonical_opened: canonicalOpened,
            canonical_revision: canonicalRevision,
            provider_observed_at: providerObservedAt,
            data: next,
            content_hash: fingerprint,
            storage_bytes: bytes,
            revision: duplicate ? String(old.revision) : revision,
          });
          if (duplicate) continue;
          for (const [value, sign] of [
            [oldData, -1],
            [next, 1],
          ])
            if (value) {
              const creator = value.sender === "creator",
                day = value.createdAt.slice(0, 10);
              const agg = days.get(day) || {
                day,
                incoming: 0,
                outgoing: 0,
                media: 0,
                ppv_sent: 0,
                ppv_opened: 0,
                offered_cents: 0,
                purchased_cents: 0,
                unknown_count: 0,
              };
              agg.incoming += creator ? 0 : sign;
              agg.outgoing += creator ? sign : 0;
              agg.media += value.mediaIds.length * sign;
              agg.ppv_sent += creator && value.price > 0 ? sign : 0;
              agg.ppv_opened += creator && value.price > 0 && value.opened ? sign : 0;
              agg.unknown_count += obs.unknownCount(value) * sign;
              if (creator && value.priceCents != null) {
                agg.offered_cents += value.priceCents * sign;
                if (value.opened) agg.purchased_cents += value.priceCents * sign;
                c.check(Number.isSafeInteger(agg.offered_cents) && Number.isSafeInteger(agg.purchased_cents),
                  "DIALOG_AGGREGATE_INVALID");
              }
              days.set(day, agg);
            }
          if (old) summary.updated++;
          else summary.inserted++;
        }
        if (writes.length) {
          await c.exec(
            tx,
            `INSERT INTO dialog_archive_message(scope_id,dialog_id,message_id,platform_creator_id,platform_fan_id,platform_author_id,created_at,changed_at,sender,price_cents,provider_opened,canonical_opened,canonical_revision,provider_observed_at,data,content_hash,storage_bytes,revision)
        SELECT $1::text,$2::text,x.* FROM jsonb_to_recordset($3::jsonb) x(message_id text,platform_creator_id text,platform_fan_id text,platform_author_id text,created_at timestamptz,changed_at timestamptz,sender text,price_cents bigint,provider_opened boolean,canonical_opened boolean,canonical_revision bigint,provider_observed_at timestamptz,data jsonb,content_hash text,storage_bytes integer,revision bigint)
        ON CONFLICT(scope_id,dialog_id,message_id) DO UPDATE SET changed_at=EXCLUDED.changed_at,price_cents=EXCLUDED.price_cents,provider_opened=EXCLUDED.provider_opened,canonical_opened=EXCLUDED.canonical_opened,canonical_revision=EXCLUDED.canonical_revision,provider_observed_at=EXCLUDED.provider_observed_at,data=EXCLUDED.data,content_hash=EXCLUDED.content_hash,storage_bytes=EXCLUDED.storage_bytes,revision=EXCLUDED.revision`,
            ctx.scopeId,
            dialogId,
            JSON.stringify(writes)
          );
          if (days.size) await c.exec(
            tx,
            `INSERT INTO dialog_archive_day(scope_id,day,dialog_id,incoming,outgoing,media,ppv_sent,ppv_opened,offered_cents,purchased_cents,unknown_count)
          SELECT $1::text,x.day,$2::text,x.incoming,x.outgoing,x.media,x.ppv_sent,x.ppv_opened,x.offered_cents,x.purchased_cents,x.unknown_count
          FROM jsonb_to_recordset($3::jsonb) x(day date,incoming bigint,outgoing bigint,media bigint,ppv_sent bigint,ppv_opened bigint,offered_cents bigint,purchased_cents bigint,unknown_count bigint)
          ON CONFLICT(scope_id,day,dialog_id) DO UPDATE SET incoming=dialog_archive_day.incoming+EXCLUDED.incoming,outgoing=dialog_archive_day.outgoing+EXCLUDED.outgoing,
          media=dialog_archive_day.media+EXCLUDED.media,ppv_sent=dialog_archive_day.ppv_sent+EXCLUDED.ppv_sent,ppv_opened=dialog_archive_day.ppv_opened+EXCLUDED.ppv_opened,
          unknown_count=dialog_archive_day.unknown_count+EXCLUDED.unknown_count,
          offered_cents=dialog_archive_day.offered_cents+EXCLUDED.offered_cents,purchased_cents=dialog_archive_day.purchased_cents+EXCLUDED.purchased_cents`,
            ctx.scopeId,
            dialogId,
            JSON.stringify([...days.values()])
          );
        }
        const charged = await c.rows(
          tx,
          `UPDATE dialog_archive_scope SET used_bytes=used_bytes+$2::bigint,revision=revision+$3::bigint,status='ACTIVE',relay_pending=relay_pending OR $3::bigint>0 WHERE scope_id=$1::text AND ($2::bigint<=0 OR used_bytes+$2::bigint<=quota_bytes) RETURNING *`,
          ctx.scopeId,
          delta,
          summary.inserted + summary.updated
        );
        c.check(charged.length, "DIALOG_STORAGE_LIMIT", 507);
        scope = charged[0];
        const patch = Object.fromEntries(
          Object.entries(c.object(input.statePatch)).filter(([k]) => STATE_FIELDS.has(k))
        );
        c.bounded(patch, 2000);
        c.check((!patch.fullScanDone && !patch.collectionComplete) || Boolean(f), "DIALOG_COMPLETENESS_PROOF_REQUIRED");
        delete patch.fullScanGeneration;
        const nextState = {
          ...thread.state,
          ...patch,
          newestMessageId: upper?.id || null,
          newestMessageAt: upper?.at || null,
          ...(thread.state.hasCreatorMediaEvidence === true || writes.some(row => row.data.sender === "creator" && row.data.mediaEvidence)
            ? { hasCreatorMediaEvidence: true } : {}),
        };
        if (f) {
          nextState.scanCursorId = nextState.scanHasMore ? f.nextCursor || null : null;
          nextState.scanPagesDone = Number(thread.state.scanPagesDone || 0) + 1;
          const continuous = !f.cursor ? nextState.scanPagesDone === 1 : thread.state.proofInProgress === f.episode;
          const verifiedFull = completePage && continuous && thread.state.scanMode === "full" &&
            thread.collector_token === f.episode && !nextState.scanError;
          nextState.proofInProgress = verifiedFull && nextState.scanHasMore && f.nextCursor ? f.episode : null;
          if (verifiedFull && patch.scanHasMore === false && patch.fullScanDone === true &&
              (f.boundary === "end" || f.boundary === "window")) {
            nextState.coverageProof = { epoch:scope.epoch, generation:thread.state.fullScanGeneration ?? null,
              boundary:f.boundary, completedAt:obs.iso(thread.db_us), fromAt:c.iso(scope.collection_from),
              episode:f.episode, revision:String(revision) };
          }
        }
        if (scope.collection_from) {
          nextState.fullScanDone = false;
          if (patch.fullScanDone || patch.collectionComplete) nextState.collectionComplete = true;
        }
        await c.exec(
          tx,
          `UPDATE dialog_archive_thread SET revision=$3::bigint,rewrite_revision=$4::bigint,state=$5::jsonb,stats=$6::jsonb,upper_at=$7::timestamptz,upper_id=$8::text,updated_at=now(),
        collector_device=CASE WHEN $9::boolean THEN $10::text ELSE collector_device END,collector_token=CASE WHEN $9::boolean THEN $11::text ELSE collector_token END,collector_until=CASE WHEN $9::boolean THEN CASE WHEN $12::boolean THEN now()+interval '2 minutes' ELSE now() END ELSE collector_until END
        WHERE scope_id=$1::text AND dialog_id=$2::text`,
          ctx.scopeId,
          dialogId,
          revision,
          rewrite,
          JSON.stringify(nextState),
          JSON.stringify(stats),
          upper?.at || null,
          upper?.id || null,
          Boolean(f),
          ctx.deviceId,
          f?.episode || null,
          nextState.scanHasMore === true
        );
        if (summary.inserted + summary.updated)
          await c.exec(
            tx,
            `INSERT INTO dialog_archive_outbox(scope_id,dialog_id,revision,rewrite_revision) VALUES($1::text,$2::text,$3::bigint,$4::bigint)
        ON CONFLICT(scope_id,dialog_id) DO UPDATE SET revision=EXCLUDED.revision,rewrite_revision=EXCLUDED.rewrite_revision,retry_at=now()`,
            ctx.scopeId,
            dialogId,
            revision,
            rewrite
          );
        const result = {
          summary,
          state: this.state(ctx, scope, { ...thread, revision, state: nextState, updated_at: obs.iso(thread.db_us) }),
        };
        c.bounded(result, RECEIPT_BYTES - 1024);
        if (summary.inserted + summary.updated)
          await c.exec(
            tx,
            `INSERT INTO dialog_archive_debt(scope_id,dialog_id,owner,desired) SELECT $1::text,$2::text,x,$3::bigint FROM unnest(ARRAY['analysis','media','ui']) x ON CONFLICT(scope_id,dialog_id,owner) DO UPDATE SET desired=EXCLUDED.desired,status='WAITING',next_at=now(),attempts=0`,
            ctx.scopeId,
            dialogId,
            revision
          );
        if (f)
          await c.exec(
            tx,
            "INSERT INTO dialog_archive_page(scope_id,dialog_id,episode,cursor,next_cursor,known_page,result,request_hash) VALUES($1::text,$2::text,$3::text,$4::text,$5::text,$6::integer,$7::jsonb,$8::text)",
            ctx.scopeId,
            dialogId,
            f.episode,
            f.cursor || "",
            f.nextCursor || "",
            f.knownPage,
            JSON.stringify(result),
            requestHash
          );
        if (command)
          await c.exec(
            tx,
            `INSERT INTO dialog_archive_receipt(scope_id,command_id,request_hash,result,expires_at) VALUES($1::text,$2::text,$3::text,$4::jsonb,now()+interval '2 days')`,
            ctx.scopeId,
            command,
            requestHash,
            JSON.stringify(result)
          );
        return result;
      });
    } catch (error) {
      if (error.code === "DIALOG_STORAGE_LIMIT")
        await c.exec(this.db, "UPDATE dialog_archive_scope SET status='QUOTA_REACHED' WHERE scope_id=$1::text", ctx.scopeId);
      throw error;
    }
  }
  async getMessages(ctx, input) {
    return (await this.getMessagePage(ctx, input)).items;
  }
  async getMessagePage(ctx, input) {
    const order = input.order === "asc" ? "ASC" : "DESC";
    const limit = Math.min(200, c.integer(input.limit, 100, 1000));
    const offset = c.integer(input.offset, 0, 1000000);
    // Size the contiguous prefix before transferring bodies. Full message text
    // is never truncated; callers advance by actual count, not requested count.
    const result = await c.rows(this.db, `WITH candidates AS MATERIALIZED (
      SELECT message_id,created_at,octet_length(data::text)+2048 bytes FROM dialog_archive_message
      WHERE scope_id=$1 AND dialog_id=$2 ORDER BY created_at ${order},length(message_id) ${order},message_id ${order} LIMIT $3 OFFSET $4
    ), sized AS (SELECT *,sum(bytes) OVER(ORDER BY created_at ${order},length(message_id) ${order},message_id ${order} ROWS UNBOUNDED PRECEDING) used FROM candidates)
    SELECT m.* FROM sized n JOIN dialog_archive_message m ON m.scope_id=$1 AND m.dialog_id=$2 AND m.message_id=n.message_id
    WHERE n.used<=983040 ORDER BY m.created_at ${order},length(m.message_id) ${order},m.message_id ${order}`,
      ctx.scopeId, c.platformId(input.dialogId), limit, offset);
    const items = result.map(row => publicRecord(ctx, input.dialogId, row));
    const total = Number((await c.one(this.db, "SELECT count(*) n FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2", ctx.scopeId, input.dialogId)).n);
    c.check(items.length || offset >= total, "DIALOG_MESSAGE_READ_BUDGET_EXCEEDED", 413);
    const out = { items, count: items.length, total, offset, nextOffset: offset + items.length, hasMore: offset + items.length < total };
    c.bounded(out, 1048576);
    return out;
  }
  async getReplyMessages(ctx, input) {
    if (!input.upper) return [];
    const result = await c.rows(this.db, `WITH candidates AS MATERIALIZED (
      SELECT message_id,created_at,provider_opened,canonical_opened,first_seen_at,price_cents,provider_observed_at,
        jsonb_build_object('messageId',message_id,'createdAt',data->'createdAt','sender',sender,
          'text',right(data->>'text',5632),'mediaIds',data->'mediaIds','moneyVersion',data->'moneyVersion','providerOpened',data->'providerOpened') ||
        CASE WHEN char_length(data->>'text')>5632 THEN jsonb_build_object('textView',jsonb_build_object(
          'policy','crm-replies-context-v1','omittedPrefixCodePoints',char_length(data->>'text')-5632,'originalTextCodePoints',char_length(data->>'text'))) ELSE '{}'::jsonb END AS data
      FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND
        (created_at,length(message_id),message_id)<=($3::timestamptz,length($4::text),$4)
      ORDER BY created_at DESC,length(message_id) DESC,message_id DESC LIMIT 40
    ), sized AS (SELECT *,sum(octet_length(data::text)+512) OVER(ORDER BY created_at DESC,length(message_id) DESC,message_id DESC ROWS UNBOUNDED PRECEDING) used FROM candidates)
    SELECT * FROM sized WHERE used<=65536 ORDER BY created_at DESC,length(message_id) DESC,message_id DESC`,
      ctx.scopeId, c.platformId(input.dialogId), input.upper.createdAt, input.upper.messageId);
    return result.map(row => publicRecord(ctx, input.dialogId, row));
  }

  async findExistingMessageIds(ctx, input) {
    c.check(Array.isArray(input.messageIds) && input.messageIds.length <= 500, "DIALOG_LOOKUP_TOO_LARGE", 400);
    await this.scope(ctx);
    if (!input.messageIds.length) return [];
    const records = await c.rows(
      this.db,
      `SELECT m.* FROM dialog_archive_message m JOIN dialog_archive_thread t USING(scope_id,dialog_id)
        WHERE m.scope_id=$1 AND m.dialog_id=$2 AND m.message_id=ANY($3::text[])
        AND ($4::boolean IS FALSE OR m.first_seen_at<(t.state->>'knownBefore')::timestamptz)`,
      ctx.scopeId,
      input.dialogId,
      input.messageIds,
      Boolean(input.knownBefore)
    );
    const candidates = new Map(
      (input.unchangedMessages || []).map((m) => [m.messageId, normalize(ctx, input.dialogId, m)])
    );
    return records
      .filter(
        (row) =>
          !input.unchangedMessages ||
          (candidates.has(row.message_id) &&
            // Acquiring ownership proof for an unchanged legacy message must
            // not defeat the bounded known-page overlap and rescan all history.
            // The commit fingerprint still includes the proof and publishes it.
            c.hash(comparable(candidates.get(row.message_id), false)) === c.hash(comparable(row.data, false)) &&
            (candidates.get(row.message_id).providerOpened == null ||
             candidates.get(row.message_id).providerOpened === obs.moneyOf(row).providerOpened))
      )
      .map((row) => row.message_id);
  }
  async inspectScanFrontier(ctx, input) {
    await this.scope(ctx);
    const latest = await c.one(
      this.db,
      "SELECT known_page FROM dialog_archive_page WHERE scope_id=$1 AND dialog_id=$2 AND episode=$3 ORDER BY created_at DESC,cursor DESC LIMIT 1",
      ctx.scopeId,
      input.dialogId,
      input.episode
    );
    const repeated = input.nextCursor
      ? await c.one(
          this.db,
          "SELECT 1 FROM dialog_archive_page WHERE scope_id=$1 AND dialog_id=$2 AND episode=$3 AND cursor=$4",
          ctx.scopeId,
          input.dialogId,
          input.episode,
          input.nextCursor
        )
      : null;
    return {
      knownPage: latest?.known_page ?? null,
      cursorRepeated: Boolean(repeated) || Boolean(input.nextCursor && input.cursor === input.nextCursor),
    };
  }
  async listResumableStates(ctx, input = {}) {
    const scope = await this.scope(ctx);
    const records = await c.rows(
      this.db,
      `SELECT * FROM dialog_archive_thread WHERE scope_id=$1 AND state->>'scanHasMore'='true' AND coalesce(state->>'scanCursorId','')<>'' ORDER BY updated_at,dialog_id LIMIT $2`,
      ctx.scopeId,
      Math.min(200, c.integer(input.limit, 50, 1000))
    );
    return records.map((t) => this.state(ctx, scope, t));
  }
  async count(ctx, input) {
    const t = await c.one(
      this.db,
      "SELECT stats FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id=$2",
      ctx.scopeId,
      input.dialogId
    );
    return { messages: Number(t?.stats.messagesCount || 0), media: Number(t?.stats.mediaCount || 0) };
  }
  async listLocalMessageCounts(ctx, input) {
    return (
      await c.rows(
        this.db,
        "SELECT dialog_id,stats,upper_at,upper_id FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id>$2 AND state->>'collectionComplete'='true' ORDER BY dialog_id LIMIT $3",
        ctx.scopeId,
        input.afterDialogId || "",
        Math.min(500, c.integer(input.limit, 100, 1000))
      )
    ).map((t) => ({
      dialogId: t.dialog_id,
      messages: Number(t.stats.messagesCount || 0),
      newestMessageId: t.upper_id,
      newestMessageAt: t.upper_at ? c.iso(t.upper_at) : null,
    }));
  }
  async beginInput(ctx, scope) {
    const s = await this.scope(ctx);
    const t = await c.one(
      this.db,
      `SELECT *,${obs.CLOCK_SQL} AS db_us FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id=$2`,
      ctx.scopeId,
      scope.dialogId
    );
    return {
      archiveScopeId: ctx.scopeId,
      scope: { agencyId: ctx.agencyId, creatorId: ctx.creatorId, dialogId: scope.dialogId },
      epoch: s.epoch,
      revision: Number(t?.revision || 0),
      rewriteRevision: Number(t?.rewrite_revision || 0),
      upper: t?.upper_at ? { createdAt: c.iso(t.upper_at), messageId: t.upper_id } : null,
      collectionFromAt: c.iso(s.collection_from),
    };
  }
  async validateInput(ctx, input, db = this.db) {
    const s = await this.scope(ctx, db);
    c.check(
      input.scope.agencyId === ctx.agencyId &&
        (input.archiveScopeId ? input.archiveScopeId === ctx.scopeId : input.scope.creatorId === ctx.creatorId) &&
        input.epoch === s.epoch,
      "HISTORY_INPUT_CONFLICT"
    );
    const t = await c.one(
      db,
      "SELECT revision,rewrite_revision FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id=$2",
      ctx.scopeId,
      input.scope.dialogId
    );
    c.check(Number(t?.rewrite_revision || 0) <= input.revision, "HISTORY_INPUT_CONFLICT");
    return Number(t?.revision || 0);
  }
  async readPage(ctx, input, options = {}) {
    if (input.projectionVersion === HISTORY_PROJECTION) return this.readFragmentPage(ctx, input, options);
    return c.transaction(this.db, async (tx) => {
      await this.validateInput(ctx, input, tx);
      if (!input.upper) return { items: [], next: null, done: true, bytes: 2 };
      const maxItems = Math.min(200, c.integer(options.maxItems, 100, 1000)),
        maxBytes = Math.min(262144, c.integer(options.maxBytes, 262144, 1048576));
      const after = options.after;
      const metadata = await c.rows(
        tx,
        `SELECT message_id,storage_bytes FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2
      AND (created_at,length(message_id),message_id)<=($3::timestamptz,length($4::text),$4) AND ($5::timestamptz IS NULL OR (created_at,length(message_id),message_id)>($5::timestamptz,length($6::text),$6))
      ORDER BY created_at,length(message_id),message_id LIMIT $7`,
        ctx.scopeId,
        input.scope.dialogId,
        input.upper.createdAt,
        input.upper.messageId,
        after?.createdAt || null,
        after?.messageId || "",
        maxItems + 1
      );
      const keys = [];
      let bodyBytes = 0;
      for (const row of metadata.slice(0, maxItems)) {
        if (bodyBytes + Number(row.storage_bytes) > maxBytes + MESSAGE_OVERHEAD) {
          c.check(keys.length, "HISTORY_ITEM_TOO_LARGE", 413);
          break;
        }
        keys.push(row.message_id);
        bodyBytes += Number(row.storage_bytes);
      }
      const values = keys.length
        ? await c.rows(
            tx,
            "SELECT * FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND message_id=ANY($3::text[]) ORDER BY created_at,length(message_id),message_id",
            ctx.scopeId,
            input.scope.dialogId,
            keys
          )
        : [];
      const items = [];
      let bytes = 2;
      for (const row of values.slice(0, maxItems)) {
        const m = publicRecord(ctx, input.scope.dialogId, row);
        const item = {
          messageId: m.messageId,
          createdAt: m.createdAt,
          sender: m.sender,
          text: m.text,
          mediaIds: m.mediaIds,
          price: m.price,
          opened: m.opened == null ? null : m.opened === 1,
        };
        const size = Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0);
        if (bytes + size > maxBytes) {
          c.check(items.length, "HISTORY_ITEM_TOO_LARGE", 413);
          break;
        }
        items.push(item);
        bytes += size;
      }
      await this.validateInput(ctx, input, tx);
      const last = items.at(-1);
      return {
        items,
        next: last ? { createdAt: last.createdAt, messageId: last.messageId } : after || null,
        done: metadata.length === items.length,
        bytes,
      };
    });
  }
  async readFragmentPage(ctx, input, options = {}) {
    return c.transaction(this.db, async tx => {
      await this.validateInput(ctx, input, tx);
      if (!input.upper) return { items: [], next: null, done: true, bytes: 2 };
      const maxItems = Math.min(100, c.integer(options.maxItems, 100, 1000));
      const maxBytes = Math.min(8192, c.integer(options.maxBytes, 8192, 1048576));
      c.check(maxItems > 0 && maxBytes >= 6144, "HISTORY_PAGE_BUDGET_INVALID", 400);
      const after = options.after;
      const continuing = after?.textOffset != null;
      if (continuing) c.check(after.policy === HISTORY_PROJECTION && Number.isSafeInteger(after.textOffset) && after.textOffset > 0, "HISTORY_CURSOR_INVALID", 400);
      const metadata = await c.rows(tx, `SELECT message_id,storage_bytes FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2
        AND (created_at,length(message_id),message_id)<=($3::timestamptz,length($4::text),$4)
        AND ($5::timestamptz IS NULL OR (created_at,length(message_id),message_id)>($5::timestamptz,length($6::text),$6)
          OR ($7 AND created_at=$5::timestamptz AND message_id=$6))
        ORDER BY created_at,length(message_id),message_id LIMIT $8`,
      ctx.scopeId, input.scope.dialogId, input.upper.createdAt, input.upper.messageId, after?.createdAt || null, after?.messageId || "", continuing, maxItems + 1);
      const keys = [];
      let estimated = 0;
      for (const row of metadata.slice(0, maxItems)) {
        if (keys.length && estimated + Number(row.storage_bytes) > maxBytes + MESSAGE_OVERHEAD) break;
        keys.push(row.message_id); estimated += Number(row.storage_bytes);
      }
      const rows = keys.length ? await c.rows(tx,
        "SELECT * FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND message_id=ANY($3::text[]) ORDER BY created_at,length(message_id),message_id",
        ctx.scopeId, input.scope.dialogId, keys) : [];
      const items = [];
      let bytes = 2, next = after || null, completed = 0;
      for (const row of rows) {
        const m = publicRecord(ctx, input.scope.dialogId, row);
        let item = { messageId: m.messageId, createdAt: m.createdAt, sender: m.sender, text: m.text, mediaIds: m.mediaIds, price: m.price, opened: m.opened == null ? null : m.opened === 1 };
        const offset = continuing && m.messageId === after.messageId ? after.textOffset : 0;
        const available = maxBytes - bytes - (items.length ? 1 : 0);
        if (offset || Buffer.byteLength(JSON.stringify(item)) > available) {
          if (items.length) break;
          item = historyFragment(item, offset, available);
        }
        items.push(item); bytes += Buffer.byteLength(JSON.stringify(item)) + (items.length > 1 ? 1 : 0);
        next = { createdAt: item.createdAt, messageId: item.messageId };
        if (item.textPart && !item.textPart.complete) {
          next = { ...next, policy: HISTORY_PROJECTION, textOffset: item.textPart.end }; break;
        }
        completed++;
      }
      c.check(!metadata.length || items.length > 0, "HISTORY_PAGE_NO_PROGRESS", 503);
      await this.validateInput(ctx, input, tx);
      return { items, next, done: completed === metadata.length, bytes };
    });
  }
}
module.exports = { DialogRepository, normalize, comparable, publicRecord, emptyStats, THREAD_BYTES, MESSAGE_OVERHEAD };
