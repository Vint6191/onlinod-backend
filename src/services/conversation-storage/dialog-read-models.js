"use strict";
const c = require("./common");
const { emptyStats } = require("./dialog-repository");
const LIMIT = 100,
  BYTES = 262144;
const iso = (value) => (value ? c.iso(value) : null);
const { moneyOf } = require("./dialog-observations");
const { integerUsdCents } = require("../currency-contract");
// A v1 zero may be a normalizer default. Read these rows conservatively until
// a real observation upgrades them. No migration rewrites archived messages.
const legacyUnknown = `sender='creator' AND data->>'moneyVersion' IS DISTINCT FROM '2'
  AND (price_cents IS NULL OR price_cents=0 OR (provider_observed_at IS NULL AND NOT provider_opened AND NOT canonical_opened))`;
const moneyProjection = `m.dialog_id,m.message_id,m.price_cents,m.provider_opened,m.provider_observed_at,
  m.canonical_opened,m.revision,m.created_at,m.first_seen_at,
  jsonb_build_object('mediaIds',m.data->'mediaIds','mediaEvidence',m.data->'mediaEvidence',
    'updatedAt',m.data->'updatedAt','moneyVersion',m.data->'moneyVersion',
    'providerOpened',m.data->'providerOpened','purchaseConflict',m.data->'purchaseConflict') data`;
function mediaRow(r) {
  const { priceCents, price, providerOpened, opened } = moneyOf(r);
  return {
    dialog_id: r.dialog_id,
    message_id: r.message_id,
    media_ids_json: JSON.stringify(r.data.mediaIds),
    price, price_cents: priceCents, opened,
    provider_opened: providerOpened, canonical_opened: r.canonical_opened,
    revision: String(r.revision), purchase_conflict: r.data.purchaseConflict === true,
    created_at: c.iso(r.created_at),
    updated_at: r.data.updatedAt || c.iso(r.first_seen_at),
    purchase_evidence: r.canonical_opened ? "CANONICAL" : providerOpened ? "PROVIDER" : "NONE",
    ...(r.data.mediaEvidence ? { media_evidence: r.data.mediaEvidence } : {}),
  };
}
function emptyCrmStats() {
  return {
    ...emptyStats(),
    purchasedMessagesCount: 0,
    purchasedPrice: 0,
    offeredPrice: 0,
    averagePurchase: 0,
    maxPurchase: 0,
    oldestMessageAt: null,
    newestMessageAt: null,
    lastScanAt: null,
    fullScanDone: false,
    scanHasMore: false,
    scanPagesDone: 0,
  };
}
class DialogReadModels {
  constructor(dialogs) {
    this.dialogs = dialogs;
    this.db = dialogs.db;
  }
  async panel(ctx, input) {
    const row = await c.one(
      this.db,
      `SELECT s.epoch,s.collection_from,s.quota_bytes,s.used_bytes,s.status,t.state,t.stats,t.revision,t.rewrite_revision,t.upper_at,t.upper_id,
      coalesce((SELECT jsonb_agg(m.data ORDER BY m.created_at DESC,length(m.message_id) DESC,m.message_id DESC) FROM
        (SELECT (data - 'text') ||
          CASE WHEN data->>'moneyVersion' IS DISTINCT FROM '2' THEN jsonb_build_object(
            'price',CASE WHEN price_cents>0 THEN price_cents::numeric/100 END,
            'priceCents',NULLIF(price_cents,0),
            'opened',CASE WHEN canonical_opened OR provider_opened THEN 1 WHEN provider_observed_at IS NOT NULL THEN 0 END
          ) ELSE '{}'::jsonb END || jsonb_build_object('text',left(data->>'text',1024)) ||
          CASE WHEN char_length(data->>'text')>1024 THEN jsonb_build_object('textView',jsonb_build_object(
            'policy','crm-panel-preview-v1','truncated',true,'originalTextCodePoints',char_length(data->>'text'))) ELSE '{}'::jsonb END AS data,
          created_at,message_id FROM dialog_archive_message WHERE scope_id=s.scope_id AND dialog_id=$2 ORDER BY created_at DESC,length(message_id) DESC,message_id DESC LIMIT $3) m),'[]'::jsonb) recent
      FROM dialog_archive_scope s LEFT JOIN dialog_archive_thread t ON t.scope_id=s.scope_id AND t.dialog_id=$2 WHERE s.scope_id=$1`,
      ctx.scopeId,
      input.dialogId,
      Math.min(40, c.integer(input.recentLimit, 20, 40))
    );
    const stats = {
      ...emptyCrmStats(),
      ...row?.stats,
      totalPrice: 0,
      purchasedPrice: 0,
      averagePurchase: 0,
      maxPurchase: 0,
      purchasedMessagesCount: Number(row?.stats?.purchasedMessagesCount || 0),
      offeredPrice: Number(row?.stats?.totalPrice || 0),
      newestMessageAt: iso(row?.upper_at),
      lastScanAt: row?.state?.lastScanAt || null,
      scanHasMore: row?.state?.scanHasMore === true,
      scanPagesDone: row?.state?.scanPagesDone || 0,
    };
    const recentMessages = row?.recent || [];
    c.bounded(recentMessages, 1048576);
    return {
      stats,
      recentMessages,
      history: {
        available: true,
        error: null,
        collectionFromAt: iso(row?.collection_from),
        complete: row?.state?.collectionComplete === true,
        revision: Number(row?.revision || 0),
        usedBytes: Number(row?.used_bytes || 0),
        limitBytes: Number(row?.quota_bytes || 200000000),
        status: row?.status || "NOT_STARTED",
      },
      currentInput: row ? { epoch: row.epoch, revision: Number(row.revision || 0) } : null,
    };
  }
  async getThreadRow(ctx, input) {
    const r = await c.one(
      this.db,
      "SELECT * FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id=$2",
      ctx.scopeId,
      c.platformId(input.dialogId)
    );
    if (!r) return null;
    return {
      creator_id: ctx.creatorId,
      dialog_id: r.dialog_id,
      fan_id: r.platform_fan_id,
      ...Object.fromEntries(
        Object.entries(r.stats).map(([k, v]) => [k.replace(/[A-Z]/g, (l) => "_" + l.toLowerCase()), v])
      ),
      oldest_message_at: r.stats.oldestMessageAt || null,
      newest_message_at: iso(r.upper_at),
      newest_message_id: r.upper_id,
      updated_at: iso(r.updated_at),
      full_scan_done: 0,
      collection_complete: r.state.collectionComplete ? 1 : 0,
      scan_has_more: r.state.scanHasMore ? 1 : 0,
      scan_pages_done: r.state.scanPagesDone || 0,
      last_scan_at: r.state.lastScanAt || null,
    };
  }
  async buildCrmStats(ctx, input) {
    const t = await c.one(
      this.db,
      "SELECT * FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id=$2",
      ctx.scopeId,
      c.platformId(input.dialogId)
    );
    if (!t) return emptyCrmStats();
    return {
      ...emptyCrmStats(),
      ...t.stats,
      totalPrice: 0,
      purchasedPrice: 0,
      averagePurchase: 0,
      maxPurchase: 0,
      purchasedMessagesCount: Number(t.stats.purchasedMessagesCount || 0),
      offeredPrice: Number(t.stats.totalPrice || 0),
      newestMessageAt: iso(t.upper_at),
      lastScanAt: t.state.lastScanAt || null,
      scanHasMore: t.state.scanHasMore === true,
      scanPagesDone: t.state.scanPagesDone || 0,
      collectionComplete: t.state.collectionComplete === true,
    };
  }
  async listDirtyRuntimeMessageCountRows(ctx, input) {
    c.check(Array.isArray(input.dialogIds) && input.dialogIds.length <= 500, "DIALOG_LOOKUP_TOO_LARGE", 400);
    return c.rows(
      this.db,
      "SELECT ids.dialog_id,coalesce((t.stats->>'messagesCount')::bigint,0) messages,t.upper_id newest_message_id,t.upper_at newest_message_at FROM unnest($2::text[]) ids(dialog_id) LEFT JOIN dialog_archive_thread t ON t.scope_id=$1 AND t.dialog_id=ids.dialog_id ORDER BY ids.dialog_id",
      ctx.scopeId,
      input.dialogIds
    );
  }
  async version(ctx, input) {
    c.check(
      Array.isArray(input.dialogIds) && input.dialogIds.length > 0 && input.dialogIds.length <= 100,
      "MEDIA_USAGE_SCOPE_INVALID",
      400
    );
    const scope = await this.dialogs.scope(ctx);
    const stateRows = await c.rows(
      this.db,
      `SELECT ids.dialog_id,t.revision,t.updated_at,0 full_scan_done,
      t.state->'coverageProof' coverage_proof,t.state->>'collectionComplete' collection_complete,
      t.state->>'fullScanGeneration' requested_generation,
      coalesce((t.stats->>'unknownCount')::bigint,0) unknown_count,
      CASE WHEN t.state->>'scanHasMore'='true' THEN 1 ELSE 0 END scan_has_more,t.state->>'scanError' scan_error,
      (t.stats->>'messagesCount')::bigint messages_count,t.stats->>'oldestMessageAt' oldest_message_at,t.upper_at newest_message_at,t.updated_at thread_updated_at FROM unnest($2::text[]) ids(dialog_id)
      LEFT JOIN dialog_archive_thread t ON t.scope_id=$1 AND t.dialog_id=ids.dialog_id ORDER BY ids.dialog_id`,
      ctx.scopeId,
      input.dialogIds
    );
    return { epoch: scope.epoch, fromAt: iso(scope.collection_from),
      revision: c.hash(["dialog-usage-v3",scope.epoch, stateRows]), stateRows: c.jsonResult(stateRows) };
  }
  async assertMediaUsageRevision(ctx, input) {
    c.check((await this.version(ctx, input)).revision === input.revision, "MEDIA_USAGE_INPUT_CONFLICT");
  }
  async listMediaUsageRows(ctx, input) {
    const version = await this.version(ctx, input);
    if (input.revision) c.check(version.revision === input.revision, "MEDIA_USAGE_INPUT_CONFLICT");
    // Sizes are read before bodies; neither a large archive nor a corrupt row can make this fetch unbounded.
    const meta = await c.rows(
      this.db,
      `SELECT dialog_id,message_id,octet_length((data->'mediaIds')::text)+coalesce(octet_length((data->'mediaEvidence')::text),0)+1024 bytes FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=ANY($2::text[]) AND sender='creator'
      AND (data->'mediaIds'<>'[]'::jsonb OR data->'mediaEvidence'->>'complete'='true') AND (dialog_id,message_id)>($3,$4) ORDER BY dialog_id,message_id LIMIT $5`,
      ctx.scopeId,
      input.dialogIds,
      input.after?.dialogId || "",
      input.after?.messageId || "",
      LIMIT + 1
    );
    const keys = [];
    let bytes = 2;
    for (const row of meta.slice(0, LIMIT)) {
      if (bytes + row.bytes > BYTES) {
        c.check(keys.length, "MEDIA_USAGE_ROW_TOO_LARGE", 413);
        break;
      }
      bytes += row.bytes;
      keys.push([row.dialog_id, row.message_id]);
    }
    const rows = keys.length
      ? await c.rows(
          this.db,
          `SELECT ${moneyProjection} FROM dialog_archive_message m JOIN jsonb_to_recordset($2::jsonb) x(dialog_id text,message_id text) USING(dialog_id,message_id) WHERE m.scope_id=$1 ORDER BY m.dialog_id,m.message_id`,
          ctx.scopeId,
          JSON.stringify(keys.map(([dialog_id, message_id]) => ({ dialog_id, message_id })))
        )
      : [];
    await this.assertMediaUsageRevision(ctx, { ...input, revision: version.revision });
    const last = keys.at(-1);
    return {
      ...version,
      messageRows: rows.map(mediaRow),
      next: last ? { dialogId: last[0], messageId: last[1] } : input.after || null,
      done: meta.length === keys.length,
    };
  }
  async listMediaUsageDialogIds(ctx, input) {
    return (
      await c.rows(
        this.db,
        "SELECT dialog_id FROM dialog_archive_thread WHERE scope_id=$1 AND dialog_id>$2 AND ((stats->>'mediaCount')::bigint>0 OR state->>'hasCreatorMediaEvidence'='true' OR jsonb_typeof(state->'coverageProof')='object') ORDER BY dialog_id LIMIT 100",
        ctx.scopeId,
        input.afterDialogId || ""
      )
    ).map((r) => r.dialog_id);
  }
  async listMediaUsageFactPage(ctx, input) {
    const page = await this.listMediaUsageRows(ctx, {
      dialogIds: [input.dialogId],
      after: input.after ? { dialogId: input.dialogId, messageId: input.after.messageId } : null,
      revision: input.revision,
    });
    if (input.after) {
      const prior = await c.one(
        this.db,
        "SELECT * FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND message_id=$3 AND sender='creator'",
        ctx.scopeId,
        input.dialogId,
        input.after.messageId
      );
      if (prior) page.messageRows.unshift(mediaRow(prior));
    }
    const state = page.stateRows[0], proof = state?.coverage_proof;
    // Even a verified empty dialog has a real collection timestamp. Missing
    // threads cannot manufacture an all-history manifest or a 1970 capture.
    const capturedAt = iso(state?.updated_at) || page.fromAt;
    const complete = Boolean(proof && proof.epoch === page.epoch && proof.fromAt === page.fromAt
      && (proof.boundary === 'end' || proof.boundary === 'window') && proof.completedAt
      && !state.scan_error && state.scan_has_more === 0 && state.collection_complete === 'true'
      && (!state.requested_generation || proof.generation === state.requested_generation));
    // A verified traversal already reobserved the rows in its window. For a
    // partial legacy run avoid rescanning the whole archive on every page.
    const coverage = {
      version: 1, evidenceVersion: 2, complete,
      epoch: page.epoch, revision: String(state?.revision ?? 0),
      generation: complete ? proof.generation ?? null : null,
      boundary: complete ? proof.boundary : null, fromAt: page.fromAt,
      completedAt: complete ? iso(proof.completedAt) : null,
      unknownCount: Number(state?.unknown_count ?? 0),
      localRevision: page.revision,
      messageCount: Number(state?.messages_count || 0),
      oldestMessageAt: state?.oldest_message_at || null,
      newestMessageAt: state?.newest_message_at || null,
    };
    const facts = [], messageMediaEvidence = [];
    let next = input.after || null;
    for (const row of page.messageRows) {
      const ids = JSON.parse(row.media_ids_json).sort(),
        price = row.price_cents,
        purchased = row.canonical_opened || (row.opened === 1 && price > 0);
      if (row.media_evidence) messageMediaEvidence.push({ dialogId: row.dialog_id, messageId: row.message_id, ...row.media_evidence });
      if (!ids.length) next = { messageId: row.message_id, mediaId: "" };
      for (let index = 0; index < ids.length; index++) {
        const mediaId = ids[index];
        if (input.after && row.message_id === input.after.messageId && mediaId <= input.after.mediaId) continue;
        if (facts.length >= 1000) {
          await this.assertMediaUsageRevision(ctx, { dialogIds: [input.dialogId], revision: page.revision });
          return { facts, messageMediaEvidence, coverage, revision: page.revision, capturedAt, next, done: false };
        }
        facts.push({
          messageId: row.message_id,
          mediaId,
          ...(Date.parse(row.created_at) > 0 ? { sentAt: row.created_at } : {}),
          allocationCount: ids.length,
          allocationIndex: index,
          priceCents: price,
          observationEpoch: page.epoch, observationRevision: row.revision,
          providerOpened: row.provider_opened, purchaseConflict: row.purchase_conflict,
          purchaseEvidence: purchased ? row.purchase_evidence : "NONE",
          sentCount: 1,
          soldCount: purchased ? 1 : 0,
          notOpenedCount: price > 0 && row.opened === 0 && !purchased ? 1 : 0,
          freeCount: price === 0 && !purchased ? 1 : 0,
          revenueCents: price == null || row.opened == null ? null : purchased ? Math.floor(price / ids.length) + (index < price % ids.length ? 1 : 0) : 0,
          uniqueBuyers: purchased ? 1 : 0,
          lastSoldAt: purchased ? row.created_at : null,
        });
        next = { messageId: row.message_id, mediaId };
      }
    }
    await this.assertMediaUsageRevision(ctx, { dialogIds: [input.dialogId], revision: page.revision });
    return { facts, messageMediaEvidence, coverage, revision: page.revision, capturedAt, next, done: page.done };
  }
  async listDialogMediaFacts(ctx, input) {
    const rows = await c.rows(
      this.db,
      "SELECT message_id,data->'mediaIds' media_ids,price_cents,provider_observed_at,provider_opened,canonical_opened,jsonb_build_object('moneyVersion',data->'moneyVersion','providerOpened',data->'providerOpened') data,created_at,data->>'updatedAt' updated_at FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND sender='creator' AND data->'mediaIds'<>'[]'::jsonb AND message_id>$3 ORDER BY message_id LIMIT 101",
      ctx.scopeId,
      input.dialogId,
      input.afterMessageId || ""
    );
    const more = rows.length > 100;
    rows.length = Math.min(rows.length, 100);
    return {
      items: rows.map((r) => ({
        messageId: r.message_id,
        mediaIds: r.media_ids,
        priceCents: moneyOf(r).priceCents,
        purchased: moneyOf(r).opened == null ? null : moneyOf(r).opened === 1,
        createdAt: c.iso(r.created_at),
        updatedAt: r.updated_at || c.iso(r.created_at),
      })),
      next: more ? rows.at(-1).message_id : null,
    };
  }
  async listVaultSalesRows(ctx, input) {
    const params = [ctx.scopeId],
      where = ["scope_id=$1", "sender='creator'", "data->'mediaIds'<>'[]'::jsonb"];
    const add = (sql, value) => {
      params.push(value);
      where.push(sql.replace("?", `$${params.length}`));
    };
    if (input.status)
      add(
        "(CASE WHEN price_cents IS NULL OR (price_cents=0 AND data->>'moneyVersion' IS DISTINCT FROM '2') OR data->>'purchaseConflict'='true' THEN 'UNKNOWN' WHEN price_cents=0 THEN 'FREE' WHEN provider_opened OR canonical_opened THEN 'SOLD' WHEN provider_observed_at IS NOT NULL OR data->>'providerOpened'='false' THEN 'NOT_OPENED' ELSE 'UNKNOWN' END)=?",
        input.status
      );
    if (input.buyerId) add("dialog_id=?", c.platformId(input.buyerId));
    if (input.assetId) add("(data->'mediaIds') @> ?::jsonb", JSON.stringify([c.platformId(input.assetId)]));
    if (input.from) add("created_at>=?::timestamptz", c.iso(input.from));
    if (input.to) add("created_at<=?::timestamptz", c.iso(input.to));
    // The archive may contain far more than 10,000 creator messages. Bound the
    // page, not its source position; leave room for nextOffset to remain exact.
    const offset = c.integer(input.offset, 0, Number.MAX_SAFE_INTEGER - 200),
      limit = Math.max(1, Math.min(200, c.integer(input.limit, 100, 1000)));
    const { count, rows } = await this.db.$transaction(async tx => {
      const count = c.integer((await c.one(tx,
        `SELECT count(*) n FROM dialog_archive_message WHERE ${where.join(" AND ")}`, ...params)).n,
      0, Number.MAX_SAFE_INTEGER);
      const rows = await c.rows(
        tx,
        `SELECT ${moneyProjection} FROM dialog_archive_message m WHERE ${where.join(" AND ")} ORDER BY created_at DESC,message_id DESC,dialog_id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        ...params, limit, offset
      );
      return { count, rows };
    }, { isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 15000 });
    const result = {
      rows: rows.map(mediaRow),
      count,
      offset,
      nextOffset: offset + rows.length,
      hasMore: offset + rows.length < count,
    };
    c.bounded(result, 1048576);
    return result;
  }
  async getDailyMessageMetricsRows(ctx, input) {
    c.check(
      /^\d{4}-\d\d-\d\d$/.test(input.startDate) &&
        /^\d{4}-\d\d-\d\d$/.test(input.endDate) &&
        input.startDate <= input.endDate,
      "DIALOG_RANGE_INVALID",
      400
    );
    c.check(Date.parse(input.endDate) - Date.parse(input.startDate) <= 366 * 86400000, "DIALOG_RANGE_TOO_LARGE", 400);
    // One statement and one snapshot for both groupings. v1 rows retain the
    // original price; no guessed reclassification or UPDATE during rollout.
    const result = await c.rows(this.db, `WITH legacy AS (
      SELECT (created_at AT TIME ZONE 'UTC')::date AS day,dialog_id,count(*) n
      FROM dialog_archive_message WHERE scope_id=$1 AND created_at >= ($2::date::timestamp AT TIME ZONE 'UTC')
        AND created_at < (($3::date+1)::timestamp AT TIME ZONE 'UTC') AND ${legacyUnknown}
      GROUP BY 1,2
    ) SELECT to_char(day,'YYYY-MM-DD') date,
      sum(incoming)::bigint incoming_messages,sum(outgoing)::bigint outgoing_messages,
      sum(incoming+outgoing)::bigint total_messages,count(DISTINCT dialog_id) FILTER(WHERE incoming+outgoing>0) unique_dialogs,
      count(DISTINCT dialog_id) FILTER(WHERE incoming>0) unique_incoming_fans,
      count(DISTINCT dialog_id) FILTER(WHERE outgoing>0) unique_outgoing_fans,
      sum(ppv_sent)::bigint ppv_sent,sum(ppv_opened)::bigint ppv_purchased,
      coalesce(sum(purchased_cents),0)::bigint ppv_purchased_cents,
      coalesce(sum(unknown_count+coalesce(n,0)),0)::bigint unknown_count
      FROM dialog_archive_day LEFT JOIN legacy USING(day,dialog_id)
      WHERE scope_id=$1 AND day BETWEEN $2::date AND $3::date
      GROUP BY GROUPING SETS ((day),()) ORDER BY day NULLS LAST`,
      ctx.scopeId,input.startDate,input.endDate);
    for (const r of result) {
      const cents = integerUsdCents(String(r.ppv_purchased_cents));
      c.check(cents !== null && cents >= 0, "DIALOG_TOTAL_OUT_OF_RANGE");
      // Read-only compatibility display for 268. New consumers read integer cents.
      r.ppv_purchased_gross = cents / 100;
      r.revenue_complete = r.unknown_count === 0n;
      r.revenue_unavailable_reason = r.revenue_complete ? null : "UNKNOWN_PRICE_OR_OPENING";
    }
    const rows = result.filter(r => r.date !== null), totalRows = result.filter(r => r.date === null);
    const coverageRows = await c.rows(this.db, `SELECT count(*) known_dialogs,count(*) FILTER (
        WHERE jsonb_typeof(state->'coverageProof') IS DISTINCT FROM 'object' OR state->>'scanHasMore'='true' OR state->>'scanError' IS NOT NULL
        OR (state->'coverageProof'->>'boundary'='window' AND
        (state->'coverageProof'->>'fromAt')::timestamptz > ($2::date::timestamp AT TIME ZONE 'UTC'))
      ) incomplete_dialogs, sum((stats->>'messagesCount')::bigint)::bigint messages_indexed,
      min(stats->>'oldestMessageAt') oldest_message_at,max(upper_at) newest_message_at
      FROM dialog_archive_thread WHERE scope_id=$1`,ctx.scopeId,input.startDate);
    return c.jsonResult({ rows, totalRows, coverageRows, storageRows:coverageRows });
  }
  async listUserMessageMetadataFirstSeenSince(ctx, input) {
    return (
      await c.rows(
        this.db,
        "SELECT message_id,created_at,first_seen_at FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND sender='user' AND first_seen_at>=$3::timestamptz AND ($4::timestamptz IS NULL OR (first_seen_at,message_id)>($4::timestamptz,$5)) ORDER BY first_seen_at,message_id LIMIT $6",
        ctx.scopeId,
        input.dialogId,
        c.iso(input.firstSeenAt),
        input.afterFirstSeenAt || null,
        input.afterMessageId || "",
        Math.min(500, input.limit || 100)
      )
    ).map((r) => ({ messageId: r.message_id, createdAt: c.iso(r.created_at), firstSeenAt: c.iso(r.first_seen_at) }));
  }
  async listTeamPendingBootstrapDialogs(ctx, input) {
    // A new collection window is not proof of the old full history. Bootstrap
    // only tails with a collected creator reply anchoring all following fan messages.
    const messageCursors = c.object(input.messageCursors);
    // Older Desktop consumers treat every returned dialog as complete. They
    // must never receive a truncated page during a Backend-first rollout.
    const supportsTailPaging = Object.prototype.hasOwnProperty.call(input, "messageCursors")
      && input.messageCursors === messageCursors;
    c.check(Object.keys(messageCursors).length <= 100, "TEAM_BOOTSTRAP_CURSOR_SCOPE_INVALID", 400);
    const minCreatedAt = input.minCreatedAt ? c.iso(input.minCreatedAt) : null;
    // Anchor, rewrite generation and message page must be from one committed
    // archive view. The cursor survives append-only growth; an archive rewrite,
    // new creator reply or reset starts a fresh idempotent tail reconstruction.
    return this.db.$transaction(async tx => {
      const rows = await c.rows(
        tx,
        `SELECT t.dialog_id,t.rewrite_revision,s.epoch FROM dialog_archive_thread t JOIN dialog_archive_scope s ON s.scope_id=t.scope_id WHERE t.scope_id=$1 AND t.dialog_id>$2 AND t.state->>'collectionComplete'='true' AND coalesce(t.state->>'scanHasMore','false')='false' AND ($3::text[] IS NULL OR t.dialog_id=ANY($3::text[])) AND EXISTS(SELECT 1 FROM dialog_archive_message m WHERE m.scope_id=t.scope_id AND m.dialog_id=t.dialog_id AND m.sender='creator') ORDER BY t.dialog_id LIMIT $4`,
        ctx.scopeId, input.afterDialogId || "", input.dialogIds || null,
        Math.max(1, Math.min(100, c.integer(input.limit, 50, 1000)))
      );
      const result = [];
      for (const row of rows) {
        const last = await c.one(tx,
          "SELECT created_at,message_id FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND sender='creator' ORDER BY created_at DESC,length(message_id) DESC,message_id DESC LIMIT 1",
          ctx.scopeId, row.dialog_id);
        if (!last) continue;
        const basis = c.hash(["team-pending-tail-v1", ctx.scopeId, row.dialog_id, row.epoch,
          String(row.rewrite_revision), c.iso(last.created_at), last.message_id]);
        let afterAt = c.iso(last.created_at), afterId = last.message_id;
        const raw = messageCursors[row.dialog_id];
        if (typeof raw === "string" && raw.length <= 1024) {
          try {
            const cursor = JSON.parse(raw);
            if (cursor.v === 1 && cursor.basis === basis
              && typeof cursor.afterId === "string" && /^[1-9][0-9]{0,39}$/.test(cursor.afterId)
              && typeof cursor.afterAt === "string" && c.iso(cursor.afterAt) === cursor.afterAt
              && (cursor.minCreatedAt === null || (minCreatedAt && c.iso(cursor.minCreatedAt) <= minCreatedAt))) {
              const anchorCheckpoint = cursor.afterId === last.message_id && cursor.afterAt === c.iso(last.created_at);
              const checkpoint = anchorCheckpoint ? null : await c.one(tx,
                "SELECT sender,created_at FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND message_id=$3",
                ctx.scopeId, row.dialog_id, cursor.afterId);
              if (anchorCheckpoint || (checkpoint?.sender === "user" && c.iso(checkpoint.created_at) === cursor.afterAt)) {
                afterAt = cursor.afterAt; afterId = cursor.afterId;
              }
            }
          } catch { /* A stale/corrupt local checkpoint cannot suppress archive facts. */ }
        }
        const tail = await c.rows(tx,
          "SELECT message_id,created_at FROM dialog_archive_message WHERE scope_id=$1 AND dialog_id=$2 AND sender='user' AND (created_at,length(message_id),message_id)>($3::timestamptz,length($4::text),$4) AND ($5::timestamptz IS NULL OR created_at>=$5::timestamptz) AND (created_at,length(message_id),message_id)>($6::timestamptz,length($7::text),$7) ORDER BY created_at,length(message_id),message_id LIMIT 501",
          ctx.scopeId, row.dialog_id, last.created_at, last.message_id, minCreatedAt, afterAt, afterId);
        if (!supportsTailPaging) c.check(tail.length <= 500, "TEAM_DIALOG_TAIL_TOO_LARGE", 413);
        const page = tail.slice(0, 500), end = page.at(-1);
        result.push({
          dialogId: row.dialog_id, fanId: row.dialog_id, fullScanDone: false,
          tailComplete: tail.length <= 500,
          tailCursor: JSON.stringify({ v: 1, basis, afterId: end?.message_id || afterId,
            afterAt: end ? c.iso(end.created_at) : afterAt, minCreatedAt }),
          messages: page.map(m => ({ messageId: m.message_id, createdAt: c.iso(m.created_at) })),
        });
      }
      return result;
    }, { isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 15000 });
  }
}
module.exports = { DialogReadModels, emptyCrmStats };
