"use strict";

const { createHmac, randomBytes } = require("node:crypto");
const c = require("./common");
const { terminalSql } = require("../vault-usage-coverage");
const { financialPublicationPendingSql } = require("../earnings-coverage-service");
const BASIC = ["SOLD", "NOT_OPENED", "FREE", "UNKNOWN"];
const MEDIA = ["UNRESOLVED_MEDIA", "EXCLUDED_FAN_MEDIA"];
const EXTERNAL = ["DELETED_USER", "REFUNDED"];
const PER_BATCH = 200, MAX_BATCHES = 5;

// A v1 manifest can predate a later merge. Test full ID coverage, not just
// the complete bit or equal lengths. NULL = not proved, 0 = all creator.
const creator = "(data#>'{mediaEvidence,creatorMediaIds}')";
const excluded = "(data#>'{mediaEvidence,excludedMediaIds}')";
const excludedCount = `CASE WHEN data->'mediaEvidence' @> '{"version":1,"complete":true}'::jsonb
  AND jsonb_typeof(data->'mediaIds')='array'
  AND jsonb_typeof(${creator})='array' AND jsonb_typeof(${excluded})='array' THEN
  CASE WHEN (data->'mediaIds') @> ${creator} AND ${creator} @> (data->'mediaIds')
    AND jsonb_array_length(${creator})<=100 AND jsonb_array_length(${excluded})<=100
    AND jsonb_array_length(${creator})+jsonb_array_length(${excluded})=(
      SELECT count(DISTINCT id) FROM jsonb_array_elements(${creator} || ${excluded}) x(id)
      WHERE jsonb_typeof(id)='string' AND id#>>'{}' ~ '^[0-9]{1,40}$')
  THEN jsonb_array_length(${excluded}) END END`;
const basicStatus = `CASE WHEN price_cents IS NULL OR (price_cents=0 AND data->>'moneyVersion' IS DISTINCT FROM '2')
  OR data->>'purchaseConflict'='true' THEN 'UNKNOWN' WHEN price_cents=0 THEN 'FREE'
  WHEN provider_opened OR canonical_opened THEN 'SOLD'
  WHEN provider_observed_at IS NOT NULL OR data->>'providerOpened'='false' THEN 'NOT_OPENED' ELSE 'UNKNOWN' END`;

async function listHistory(db, core, ctx, input, moneyProjection, mediaRow) {
  const status = String(input.status ?? "").trim().toUpperCase();
  c.check(!status || [...BASIC, ...MEDIA, ...EXTERNAL].includes(status), "VAULT_SALES_FILTER_UNAVAILABLE", 400);
  if (status === "REFUNDED") c.check(ctx.canViewMoney === true, "MONEY_VIEW_FORBIDDEN", 403);
  const external = EXTERNAL.includes(status);
  if (external) c.check(core, "VAULT_SALES_FILTER_UNAVAILABLE", 409);
  else c.check(input.cursor == null, "VAULT_SALES_CURSOR_INVALID", 400);
  const params = [ctx.scopeId], where = ["scope_id=$1", "sender='creator'"];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (status === "EXCLUDED_FAN_MEDIA") where.push(`(${excludedCount})>0`);
  else where.push("data->'mediaIds'<>'[]'::jsonb");
  if (status === "UNRESOLVED_MEDIA") where.push(`(${excludedCount}) IS NULL`);
  if (BASIC.includes(status)) add(`(${basicStatus})=?`, status);
  if (input.buyerId) add("dialog_id=?", c.platformId(input.buyerId));
  if (input.assetId) add("(data->'mediaIds') @> ?::jsonb", JSON.stringify([c.platformId(input.assetId)]));
  if (input.from) add("created_at>=?::timestamptz", c.iso(input.from));
  if (input.to) add("created_at<=?::timestamptz", c.iso(input.to));
  const offset = c.integer(input.offset, 0, Number.MAX_SAFE_INTEGER - PER_BATCH);
  const limit = Math.max(1, Math.min(PER_BATCH, c.integer(input.limit, 100, 1000)));
  const predicate = where.join(" AND ");
  const projection = `${moneyProjection}, ${excludedCount} AS excluded, ${basicStatus} AS offer_status`;
  const page = await db.$transaction(async tx => {
    if (external) return externalPage(tx, core, ctx, { status, offset, limit, cursor:input.cursor,
      buyerId:input.buyerId || null, predicate, params, projection });
    const count = c.integer((await c.one(tx,
      `SELECT count(*) n FROM dialog_archive_message WHERE ${predicate}`, ...params)).n,
    0, Number.MAX_SAFE_INTEGER);
    const rows = await c.rows(tx,
      `SELECT ${projection} FROM dialog_archive_message m WHERE ${predicate}
       ORDER BY created_at DESC,message_id DESC,dialog_id DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`,
      ...params, limit, offset);
    return { rows, count, countExact:true, hasMore:offset + rows.length < count };
  }, { isolationLevel:"RepeatableRead", maxWait:5000, timeout:15000 });
  const result = {
    ...page, offset, nextOffset:offset + page.rows.length,
    supportedFilters:[...MEDIA, ...(core ? ["DELETED_USER"] : []), ...(core && ctx.canViewMoney ? ["REFUNDED"] : [])],
    rows:page.rows.map(r => {
      // Attachment IDs excluded by the provider belong only in the evidence store.
      const { media_evidence, ...row } = mediaRow(r);
      return { ...row, unresolved_media:r.excluded == null, excluded_fan_media_count:r.excluded,
        ...(ctx.canViewMoney === false ? { price:null, price_cents:null, offer_status:r.offer_status, revenue_restricted:true } : {}),
        ...(status === "REFUNDED" ? { refunded:true } : {}),
        ...(status === "DELETED_USER" ? { buyer_deleted:true } : {}) };
    }),
  };
  c.bounded(result, 1048576);
  return result;
}

// Only the last discovery owns the current generation. R2 can plan by a
// platform dialog key and archive by its fan ID. Do not infer aliases.
const deletedProof = `generation AS (
  SELECT id, generation, status FROM "DialogScanRun"
  WHERE "creatorId"=$1 AND "agencyId"=$2 AND "dialogId"='__dialog_discovery__'
  ORDER BY "createdAt" DESC,id DESC LIMIT 1
), verified AS (
  SELECT COALESCE("dialogRetryState"->>'usageDialogId',"dialogId") AS fan,
    "dialogId", "fanId", ${terminalSql} AS terminal
  FROM "DialogScanState" WHERE "creatorId"=$1 AND "agencyId"=$2
    AND generation=(SELECT generation FROM generation)
    AND "dialogId" NOT IN ('__dialog_discovery__','__dialog_history_batch__')
), matches AS (
  SELECT fan AS d, ''::text AS m FROM verified
  WHERE fan ~ '^[1-9][0-9]{0,39}$' AND ($3::text IS NULL OR fan=$3)
  GROUP BY fan HAVING bool_and(terminal IS NOT DISTINCT FROM 'FAN_DELETED' AND (fan="dialogId" OR fan IS NOT DISTINCT FROM "fanId"))
), proof AS (
  SELECT id AS epoch, generation::text AS revision, status='COMPLETED' AS ready,
    EXISTS (SELECT 1 FROM verified v WHERE v.terminal='FAN_DELETED' AND ($3::text IS NULL OR v.fan=$3)
      AND NOT EXISTS (SELECT 1 FROM matches WHERE d=v.fan)) AS incomplete
  FROM generation
)`;

// A zero amount or a stale sale projection cannot prove a reversal. The
// active ledger entry owns status and category. Never fall back to a legacy
// entry when there is an active generation, even if the operation disappeared.
const refundProof = `ledger AS (
  SELECT p.generation,p."activeGeneration" AS active FROM "CreatorEarningsLedgerProof" p
  WHERE p."creatorId"=$1 AND p."agencyId"=$2
), payments AS (
  SELECT e."transactionId",e."fanOnlyFansUserId" FROM ledger p
  JOIN "CreatorEarningsGeneration" g ON g.id=p.active AND g."creatorId"=$1 AND g."agencyId"=$2
  JOIN "CreatorEarningsGenerationEntry" e ON e.generation=g.id
  WHERE e.category='messages' AND e.status='undo'
  UNION ALL
  SELECT e."transactionId",e."fanOnlyFansUserId" FROM "CreatorEarningsLedgerEntry" e
  WHERE e."creatorId"=$1 AND e."agencyId"=$2 AND e.category='messages' AND e.status='undo'
    AND NOT EXISTS (SELECT 1 FROM ledger WHERE active IS NOT NULL)
), linked AS (
  SELECT e."transactionId",l."dialogId" AS d,l."messageId" AS m FROM payments e
  JOIN "CreatorSale" s ON s."creatorId"=$1 AND s."agencyId"=$2 AND s."externalTransactionId"=e."transactionId"
  JOIN "CreatorMediaSaleLink" l ON l."saleId"=s.id AND l."agencyId"=$2 AND l."creatorId"=$1
  LEFT JOIN "CreatorFan" f ON f.id=s."fanId" AND f."creatorId"=$1 AND f."agencyId"=$2
  WHERE l."proofActive" AND s."saleType"='MESSAGE' AND lower(btrim(coalesce(s."transactionStatus",'')))<>'superseded'
    AND l."operationId"=e."transactionId" AND l."messageId"=s."messageId"
    AND l."dialogId"=coalesce(s."fanOnlyFansUserIdAtEvent",f."onlyFansUserId")
    AND (e."fanOnlyFansUserId" IS NULL OR l."dialogId"=e."fanOnlyFansUserId")
    AND l."sourceKey"='local-snapshot:' || encode(sha256(convert_to($1,'UTF8') ||
      decode('00','hex') || convert_to(l."dialogId",'UTF8')),'hex')
    AND l."dialogId" ~ '^[1-9][0-9]{0,39}$' AND l."messageId" ~ '^[1-9][0-9]{0,39}$'
), matches AS (
  SELECT DISTINCT d,m FROM linked WHERE ($3::text IS NULL OR d=$3)
), proof AS (
  SELECT (SELECT active FROM ledger) AS epoch, (SELECT generation FROM ledger) AS revision,
    NOT ${financialPublicationPendingSql("$1")} AND NOT EXISTS (
      SELECT 1 FROM ledger p WHERE p.active IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM "CreatorEarningsGeneration" g WHERE g.id=p.active AND g."agencyId"=$2
          AND g."creatorId"=$1 AND g.state='ACTIVE')) AS ready,
    EXISTS (SELECT 1 FROM payments e WHERE ($3::text IS NULL OR e."fanOnlyFansUserId" IS NULL OR e."fanOnlyFansUserId"=$3)
      AND NOT EXISTS (SELECT 1 FROM linked l WHERE l."transactionId"=e."transactionId")) AS incomplete
)`;

// No data is assembled from unverified client keys. Bind the last inspected
// server key to the exact scope, filter and number of rows already returned.
const localSecret = randomBytes(32);
function sign(binding, payload) {
  return createHmac("sha256", process.env.JWT_SECRET || localSecret)
    .update("vault-history/v1\0").update(binding).update(payload).digest("base64url");
}
function unpack(binding, cursor, offset) {
  if (cursor == null && !offset) return { d:"", m:"", incomplete:false };
  c.check(typeof cursor === "string" && cursor.length <= 2048, "VAULT_SALES_CURSOR_INVALID", 400);
  const [payload, mac, ...extra] = cursor.split(".");
  c.check(!extra.length && mac === sign(binding,payload), "VAULT_SALES_CURSOR_INVALID", 400);
  const state = JSON.parse(Buffer.from(payload, "base64url").toString());
  c.check(state.offset === offset, "VAULT_SALES_CURSOR_INVALID", 400);
  return state;
}

async function proofBatch(core, ctx, query, position, checkOnly = false) {
  const deleted = query.status === "DELETED_USER";
  // The fingerprint includes all *matching keys*, not just the current
  // page. Recovery or a withdrawal can occur without a new generation.
  const sql = `WITH ${deleted ? deletedProof : refundProof},
    fingerprint AS (
      SELECT count(*) n, sum(hashtextextended(ROW(d,m)::text,0))::text digest FROM matches
    )
    SELECT proof.*, n,digest ${checkOnly ? "" : `,
      (SELECT count(*) FROM matches WHERE (d,m)>($4,$5) OR ($6 AND d=$4)) AS remaining,
      (SELECT jsonb_agg(k ORDER BY d,m) FROM (SELECT d,m FROM matches
        WHERE (d,m)>($4,$5) OR ($6 AND d=$4) ORDER BY d,m LIMIT ${PER_BATCH}) k) AS keys`}
    FROM proof CROSS JOIN fingerprint`;
  let row;
  try {
    row = await c.one(core, sql, ctx.creatorId, ctx.agencyId, query.buyerId,
      ...(checkOnly ? [] : [position.d, position.m, deleted && !!position.m]));
  } catch {
    throw c.fail("VAULT_SALES_EVIDENCE_UNAVAILABLE", 503);
  }
  c.check(row?.ready, "VAULT_SALES_EVIDENCE_UNAVAILABLE", 409);
  const revision = c.hash([row.epoch,row.revision,row.n,row.digest,row.incomplete]);
  c.check(!position.proof || revision === position.proof, "VAULT_SALES_EVIDENCE_CHANGED");
  return { revision, keys:row.keys || [], remaining:Number(row.remaining), incomplete:row.incomplete };
}

async function externalPage(tx, core, ctx, query) {
  const { status, offset, limit, params, predicate, projection } = query;
  const binding = c.hash([ctx.agencyId,ctx.creatorId,ctx.scopeId,ctx.actorId,status,predicate,params]);
  const pos = unpack(binding,query.cursor,offset);
  const scope = await c.one(tx, `SELECT epoch,revision FROM dialog_archive_scope
    WHERE scope_id=$1 AND agency_id=$2 AND platform_creator_id=$3`,ctx.scopeId,ctx.agencyId,ctx.platformCreatorId);
  const archive = c.hash(scope);
  c.check(!pos.archive || pos.archive === archive, "VAULT_SALES_EVIDENCE_CHANGED");
  pos.archive = archive;
  const rows = [];
  let hasMore = false;
  const base = params.length;
  const sameMessage = status === "DELETED_USER" ? "" : " AND m.message_id=k.m";
  const scopeGuard = `m.platform_creator_id=$${base+2} AND m.platform_author_id=$${base+2}
      AND m.platform_fan_id=m.dialog_id`;
  for (let batch=0; batch<MAX_BATCHES; batch++) {
    const { revision, keys, remaining, incomplete } = await proofBatch(core,ctx,query,pos);
    pos.incomplete ||= incomplete;
    pos.proof = revision;
    hasMore = remaining > keys.length;
    if (!keys.length) break;
    // A deleted account may own more than a page of messages. Resume inside
    // that account, but only after Core has revalidated the terminal decision.
    const room = limit - rows.length;
    const part = await c.rows(tx, `WITH keys AS (
      SELECT * FROM jsonb_to_recordset($${base+1}::jsonb) k(d text,m text)
    ), coverage AS (
      SELECT EXISTS(SELECT 1 FROM keys k WHERE NOT EXISTS (
        SELECT 1 FROM dialog_archive_message m WHERE m.scope_id=$1 AND m.dialog_id=k.d${sameMessage}
          AND ${scopeGuard} AND m.sender='creator')) AS missing
    )
    SELECT page.*, coverage.missing FROM coverage LEFT JOIN (
      SELECT ${projection} FROM dialog_archive_message m
      JOIN keys k ON m.dialog_id=k.d${sameMessage}
      WHERE ${predicate} AND ${scopeGuard}
        AND (m.dialog_id,m.message_id)>($${base+3},$${base+4})
      ORDER BY m.dialog_id,m.message_id LIMIT $${base+5}
    ) page ON true ORDER BY page.dialog_id,page.message_id`,
    ...params, JSON.stringify(keys), ctx.platformCreatorId, pos.d, pos.m, room+1);
    pos.incomplete ||= part[0].missing;
    if (part[0].message_id != null) rows.push(...part.slice(0,room));
    if (part.length > room) {
      pos.d = rows.at(-1).dialog_id;
      pos.m = rows.at(-1).message_id;
      hasMore = true;
      break;
    }
    Object.assign(pos,keys.at(-1));
    if (!hasMore || rows.length === limit) break;
  }
  // Separate databases cannot share one snapshot. Fence the Core read
  // around the repeatable archive snapshot, including empty batches.
  await proofBatch(core,ctx,query,pos,true);
  pos.offset = offset + rows.length;
  const payload = Buffer.from(JSON.stringify(pos)).toString("base64url");
  return { rows, hasMore, count:pos.offset, countExact:!hasMore && !pos.incomplete,
    nextCursor:hasMore ? payload+"."+sign(binding,payload) : null };
}

module.exports = { listHistory };

