"use strict";

// PostgreSQL owns both calendar boundaries and grant accounting. This module
// uses the existing transaction port and never imports Prisma or process TZ.
const { randomUUID } = require("node:crypto");
const { runDbTransaction } = require("./db-transaction-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");

const AUTOMATION_DAILY_QUOTA_PROTOCOL = "AUTOMATION_DAILY_QUOTA_V1";
const QUOTA_ACTIONS = Object.freeze({
  BUMPS_SEND: ["bumps", "SEND_MESSAGE"],
  SFS_FOLLOW: ["sfs", "SFS_FOLLOW_TARGET"],
  SFS_COMMENT_LIKE: ["sfs", "SFS_LIKE_COMMENT"],
  SFS_COMMENT_TEMPLATE: ["sfs", "SFS_COMMENT_POST"],
});
const ACTIVE = ["QUEUED", "CLAIMED", "RUNNING", "COMMITTING", "RECONCILE_REQUIRED", "RETRY_SCHEDULED", "PAUSED"];
function failure(code, message = code, status = 409) { return Object.assign(new Error(message), { code, status }); }
function text(value) { return typeof value === "string" ? value.trim() : ""; }
function date(value) {
  if (value instanceof Date) return new Date(value.getTime());
  if (typeof value === "string" && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)) return new Date(value.replace(" ", "T") + "Z");
  return new Date(value);
}
function iso(value) { return value == null ? null : date(value).toISOString(); }
function dbRequired(db) {
  if (!db || typeof db.$queryRawUnsafe !== "function" || typeof db.$executeRawUnsafe !== "function") throw failure("AUTOMATION_QUOTA_DB_REQUIRED");
}
function scope(input) {
  const agencyId = text(input.agencyId), creatorId = text(input.creatorId);
  if (!agencyId || !creatorId) throw failure("AUTOMATION_QUOTA_SCOPE_REQUIRED", undefined, 400);
  return { agencyId, creatorId };
}
function quotaSpec(input) {
  const quotaKind = text(input.quotaKind), quotaKey = text(input.quotaKey), limit = Number(input.limit);
  if (!QUOTA_ACTIONS[quotaKind] || !Number.isSafeInteger(limit) || limit < 0) throw failure("AUTOMATION_QUOTA_SPEC_INVALID", undefined, 400);
  if (quotaKind === "SFS_COMMENT_TEMPLATE" ? !quotaKey || quotaKey === "*" : Boolean(quotaKey)) throw failure("AUTOMATION_QUOTA_KEY_INVALID", undefined, 400);
  const unlimited = quotaKind === "SFS_COMMENT_LIKE" && input.unlimited === true && limit === 0;
  if (input.unlimited === true && !unlimited) throw failure("AUTOMATION_QUOTA_UNLIMITED_INVALID", undefined, 400);
  return { quotaKind, quotaKey, limit, unlimited };
}
async function withScope(input, work) {
  dbRequired(input.db);
  const s = scope(input);
  return runDbTransaction(input.db, async tx => {
    await lockAutomationWriteCommitFence({ db: tx, ...s });
    const creator = await tx.$queryRawUnsafe('SELECT "id" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2', s.creatorId, s.agencyId);
    if (!creator[0]) throw failure("AUTOMATION_QUOTA_SCOPE_INVALID", undefined, 403);
    return work(tx, s);
  }, { timeout: 30_000 });
}
async function timezoneName(db, value, fallback = false) {
  const rows = await db.$queryRawUnsafe('SELECT name FROM pg_timezone_names WHERE lower(name)=lower($1) LIMIT 1', text(value));
  if (rows[0]) return rows[0].name;
  if (fallback) return "UTC";
  throw failure("AUTOMATION_QUOTA_TIMEZONE_INVALID", "Timezone is not supported by PostgreSQL", 400);
}
async function configuredTimezone(db, agencyId) {
  const rows = await db.$queryRawUnsafe('SELECT value #>> \'{}\' AS zone FROM "WorkspaceSetting" WHERE "agencyId"=$1 AND key=\'timezone\'', agencyId);
  return timezoneName(db, rows[0]?.zone || "UTC", true);
}
async function boundaries(db, now, timezone) {
  const rows = await db.$queryRawUnsafe(`WITH local AS (SELECT date_trunc('day',$1::timestamptz AT TIME ZONE $2) AS at)
    SELECT to_char(at,'YYYY-MM-DD') AS day,
      (at AT TIME ZONE $2) AT TIME ZONE 'UTC' AS start,
      ((at+INTERVAL '1 day') AT TIME ZONE $2) AT TIME ZONE 'UTC' AS end FROM local`, now, timezone);
  return rows[0];
}
// History is a read. It must observe a pending zone at the same instant as
// the quota calendar without seeding or advancing the mutable quota row.
async function readAutomationReportClock({ db, agencyId }) {
  const [row] = await db.$queryRawUnsafe(
    'SELECT timezone, "pendingTimezone", "periodEnd" FROM "AutomationDailyQuotaCalendar" WHERE "agencyId"=$1',
    agencyId);
  const now = await dbAuthorityNow({ db });
  if (!row) return { now, timezone: await configuredTimezone(db, agencyId) };
  const switched = row.pendingTimezone && date(row.periodEnd) <= now;
  return { now, timezone: switched ? row.pendingTimezone : row.timezone };
}
async function calendar(db, agencyId) {
  let rows = await db.$queryRawUnsafe('SELECT * FROM "AutomationDailyQuotaCalendar" WHERE "agencyId"=$1', agencyId);
  if (!rows[0]) {
    const now = await dbAuthorityNow({ db }), timezone = await configuredTimezone(db, agencyId), b = await boundaries(db, now, timezone);
    await db.$executeRawUnsafe(`INSERT INTO "AutomationDailyQuotaCalendar"
      ("agencyId","periodId",timezone,day,"periodStart","periodEnd","windowStart","seededAt","updatedAt")
      SELECT id,$2,$3,$4,($5::timestamptz AT TIME ZONE 'UTC'),($6::timestamptz AT TIME ZONE 'UTC'),($5::timestamptz AT TIME ZONE 'UTC'),($7::timestamptz AT TIME ZONE 'UTC'),($7::timestamptz AT TIME ZONE 'UTC') FROM "Agency" WHERE id=$1 ON CONFLICT ("agencyId") DO NOTHING`,
    agencyId, `quota-period:${randomUUID()}`, timezone, b.day, date(b.start), date(b.end), now);
    rows = await db.$queryRawUnsafe('SELECT * FROM "AutomationDailyQuotaCalendar" WHERE "agencyId"=$1', agencyId);
    if (!rows[0]) throw failure("AUTOMATION_QUOTA_AGENCY_INVALID", undefined, 403);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = rows[0], now = await dbAuthorityNow({ db });
    if (date(row.periodEnd) > now) return { row, now };
    const timezone = row.pendingTimezone || row.timezone;
    const b = await boundaries(db, now, timezone);
    const bridge = row.pendingTimezone ? await boundaries(db, date(row.periodEnd), timezone) : null;
    const periodStart = bridge && now < date(bridge.end) ? date(row.periodEnd) : date(b.start);
    // The new zone's preceding midnight can be earlier than the old boundary.
    // Query that overlap too: changing zones never grants a second full budget.
    await db.$executeRawUnsafe(`UPDATE "AutomationDailyQuotaCalendar" SET
      "periodId"=$3,timezone=$4,day=$5,"periodStart"=($6::timestamptz AT TIME ZONE 'UTC'),"periodEnd"=($7::timestamptz AT TIME ZONE 'UTC'),"windowStart"=($8::timestamptz AT TIME ZONE 'UTC'),
      "pendingTimezone"=NULL,"pendingTimezoneEffectiveAt"=NULL,"updatedAt"=($9::timestamptz AT TIME ZONE 'UTC')
      WHERE "agencyId"=$1 AND "periodId"=$2`, agencyId,row.periodId,`quota-period:${randomUUID()}`,timezone,b.day,periodStart,date(b.end),date(b.start),now);
    rows = await db.$queryRawUnsafe('SELECT * FROM "AutomationDailyQuotaCalendar" WHERE "agencyId"=$1', agencyId);
  }
  throw failure("AUTOMATION_QUOTA_CLOCK_UNSTABLE");
}
// Admission, planning and UI share the accounting calendar. During a
// timezone switch, windowStart also includes the overlapping part of the day.
async function readAutomationDay({db, agencyId}) {
  if (!text(agencyId)) throw failure("AUTOMATION_QUOTA_SCOPE_REQUIRED", undefined, 400);
  // Non-SQL service adapters have no timezone storage. A real DB error must
  // propagate. In particular never silently substitute the host timezone.
  if (typeof db?.$queryRawUnsafe !== "function") {
    const now = await dbAuthorityNow({db, fallbackNow: new Date()});
    const start = new Date(now);
    start.setUTCHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + 1);
    const monthStart = new Date(start);
    monthStart.setUTCDate(1);
    return { now, start, end, monthStart, timezone: "UTC" };
  }
  const {row, now} = await calendar(db, agencyId);
  const [month] = await db.$queryRawUnsafe(
    `SELECT (date_trunc('month', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2) AT TIME ZONE 'UTC' AS start`,
    now, row.timezone);
  return { now, start: date(row.windowStart), end: date(row.periodEnd),
    monthStart: date(month.start), timezone: row.timezone };
}

function followDailyFilter({agencyId, creatorId, moduleKey, day, month = false}) {
  if (moduleKey !== "follow_back" && moduleKey !== "follow") throw failure("AUTOMATION_QUOTA_SPEC_INVALID");
  return { agencyId, creatorId, moduleKey, actionType: moduleKey === "follow_back" ? "FOLLOW_BACK" : "FOLLOW_FAN",
    status: "COMPLETED", finishedAt: { gte: month ? day.monthStart : day.start, lt: day.end } };
}

async function followBudgetWait({db, delivery, settings}) {
  // A compensating follow restores a prior state. A new-cycle quota may
  // never strand the second half of an already committed unfollow.
  if (delivery.actionType === "FOLLOW_FAN") return null;
  const day = await readAutomationDay({db, agencyId: delivery.agencyId});
  const completed = await db.automationDelivery.count({where: followDailyFilter({...delivery, day})});
  return completed < settings.dailyLimit ? null
    : { ok: false, terminal: false, code: "daily_limit", retryAt: day.end, serverNow: day.now };
}

async function projections(db, s, specs, current) {
  const { row, now } = current;
  const encoded = JSON.stringify(specs.map((spec,ordinal)=>({ordinal,kind:spec.quotaKind,key:spec.quotaKey,module:QUOTA_ACTIONS[spec.quotaKind][0],action:QUOTA_ACTIONS[spec.quotaKind][1]})));
  const params=[s.agencyId,s.creatorId,date(row.windowStart),date(row.periodEnd),encoded];
  const totals=await db.$queryRawUnsafe(`WITH specs AS (SELECT * FROM jsonb_to_recordset($5::jsonb) AS x(ordinal integer,kind text,key text,module text,action text))
    SELECT s.ordinal,COALESCE(sum(g.weight),0)::bigint AS used,COALESCE(bool_or(g.legacy),false) AS conservative
    FROM specs s LEFT JOIN "AutomationDailyQuotaGrant" g ON g."agencyId"=$1 AND g."creatorId"=$2 AND g."quotaKind"=s.kind
      AND (g."quotaKey"=s.key OR (s.kind='SFS_COMMENT_TEMPLATE' AND g."quotaKey"='*'))
      AND g."chargedAt">=($3::timestamptz AT TIME ZONE 'UTC') AND g."chargedAt"<($4::timestamptz AT TIME ZONE 'UTC') AND g."releasedAt" IS NULL GROUP BY s.ordinal`,...params);
  const pendingRows=await db.$queryRawUnsafe(`WITH specs AS (SELECT * FROM jsonb_to_recordset($5::jsonb) AS x(ordinal integer,kind text,key text,module text,action text))
    SELECT s.ordinal,count(d.id)::bigint AS pending FROM specs s LEFT JOIN "AutomationDelivery" d
      ON d."agencyId"=$1 AND d."creatorId"=$2 AND d."moduleKey"=s.module AND d."actionType"=s.action AND d.status=ANY($6::text[])
      AND (s.kind<>'SFS_COMMENT_TEMPLATE' OR d.payload->>'templateId'=s.key OR NULLIF(btrim(d.payload->>'templateId'),'') IS NULL)
      AND NOT EXISTS (SELECT 1 FROM "AutomationDailyQuotaGrant" g WHERE g."agencyId"=$1 AND g."creatorId"=$2
        AND g."deliveryId"=d.id AND g."quotaKind"=s.kind AND (g."quotaKey"=s.key OR (s.kind='SFS_COMMENT_TEMPLATE' AND g."quotaKey"='*'))
        AND g."chargedAt">=($3::timestamptz AT TIME ZONE 'UTC') AND g."chargedAt"<($4::timestamptz AT TIME ZONE 'UTC') AND g."releasedAt" IS NULL) GROUP BY s.ordinal`,...params,ACTIVE);
  const byTotal=new Map(totals.map(x=>[Number(x.ordinal),x])),byPending=new Map(pendingRows.map(x=>[Number(x.ordinal),x]));
  return specs.map((spec,index)=>{
    const used=Number(byTotal.get(index)?.used||0),pending=Number(byPending.get(index)?.pending||0);
    if(!Number.isSafeInteger(used)||!Number.isSafeInteger(pending)) throw failure("AUTOMATION_QUOTA_COUNT_OVERFLOW");
    return {
      kind:spec.quotaKind,key:spec.quotaKey,timezone:row.timezone,day:row.day,
      periodStart:iso(row.periodStart),periodEnd:iso(row.periodEnd),windowStart:iso(row.windowStart),serverNow:now.toISOString(),
      limit:spec.limit,used,pending,remaining:spec.unlimited?null:Math.max(0,spec.limit-used),
      planningRemaining:spec.unlimited?null:Math.max(0,spec.limit-used-pending),nextResetAt:iso(row.periodEnd),
      unlimited:spec.unlimited,pendingTimezone:row.pendingTimezone||null,pendingTimezoneEffectiveAt:iso(row.pendingTimezoneEffectiveAt),
      legacyConservative:byTotal.get(index)?.conservative===true,
    };
  });
}
async function projection(db,s,spec,current) { return (await projections(db,s,[spec],current))[0]; }
async function readDailyQuotaBatch(input) {
  if(!Array.isArray(input.specs)||input.specs.length<1||input.specs.length>202) throw failure("AUTOMATION_QUOTA_BATCH_INVALID",undefined,400);
  const specs=input.specs.map(quotaSpec);
  return withScope(input,async(db,s)=>projections(db,s,specs,await calendar(db,s.agencyId)));
}
async function readDailyQuota(input) {
  const spec = quotaSpec(input);
  return withScope(input, async (db,s) => projection(db,s,spec,await calendar(db,s.agencyId)));
}
function publicGrant(row) {
  return { id:row.id,deliveryId:row.deliveryId,writeCommitRevision:Number(row.writeCommitRevision),gatePermitId:row.gatePermitId,
    periodId:row.periodId,day:row.day,timezone:row.timezone,issuedAt:iso(row.chargedAt),validUntil:iso(row.validUntil) };
}
async function reserveDailyQuota(input) {
  const spec = quotaSpec(input), revision = Number(input.writeCommitRevision);
  const deliveryId=text(input.deliveryId),gatePermitId=text(input.gatePermitId),userId=text(input.userId),deviceId=text(input.deviceId);
  if (!deliveryId || !gatePermitId || !userId || !deviceId || !Number.isSafeInteger(revision) || revision<1) throw failure("AUTOMATION_QUOTA_GRANT_BINDING_REQUIRED",undefined,400);
  return withScope(input,async (db,s) => {
    // Lock order: provider permit BEFORE quota grant. Cancellation owns the same
    // permit and its trigger then copies proof into the grant; never reverse it.
    const permitRows=await db.$queryRawUnsafe('SELECT * FROM "OfProviderRequestGatePermit" WHERE "permitId"=$1 FOR SHARE',gatePermitId);
    const permit=permitRows[0];
    if(!permit || permit.agencyId!==s.agencyId || permit.creatorId!==s.creatorId || permit.userId!==userId || permit.deviceId!==deviceId || permit.capability!=="write") throw failure("AUTOMATION_QUOTA_GATE_SCOPE_INVALID",undefined,403);
    const deliveries=await db.$queryRawUnsafe(`SELECT d.*,CASE WHEN d."moduleKey"='bumps' AND d.payload->>'source'='online'
      THEN NULLIF(d.result->>'onlineExpiresAt','')::timestamp ELSE NULL END AS "onlineExpiresAt"
      FROM "AutomationDelivery" d WHERE id=$1 AND "agencyId"=$2 AND "creatorId"=$3 FOR UPDATE`,deliveryId,s.agencyId,s.creatorId);
    const delivery=deliveries[0],action=QUOTA_ACTIONS[spec.quotaKind];
    if(!delivery || delivery.moduleKey!==action[0] || delivery.actionType!==action[1] || delivery.status!=="COMMITTING"
      || Number(delivery.writeCommitRevision)!==revision || delivery.claimedByDeviceId!==deviceId || !delivery.writeCommitAt
      || (spec.quotaKind==='SFS_COMMENT_TEMPLATE' && text(delivery.payload?.templateId)!==spec.quotaKey)) throw failure("AUTOMATION_QUOTA_DELIVERY_STALE");
    const existing=(await db.$queryRawUnsafe(`SELECT * FROM "AutomationDailyQuotaGrant" WHERE "agencyId"=$1 AND "creatorId"=$2
      AND "deliveryId"=$3 AND "writeCommitRevision"=$4 AND "quotaKind"=$5 AND "quotaKey"=$6`,s.agencyId,s.creatorId,deliveryId,revision,spec.quotaKind,spec.quotaKey))[0];
    if(existing) {
      if(existing.legacy || existing.releasedAt || existing.gatePermitId!==gatePermitId || existing.userId!==userId || existing.deviceId!==deviceId) throw failure("AUTOMATION_QUOTA_GRANT_CONFLICT");
      return {ok:true,protocol:AUTOMATION_DAILY_QUOTA_PROTOCOL,decision:"GRANTED",duplicate:true,grant:publicGrant(existing),quota:await projection(db,s,spec,await calendar(db,s.agencyId))};
    }
    if((await db.$queryRawUnsafe('SELECT id FROM "AutomationDailyQuotaGrant" WHERE "gatePermitId"=$1 LIMIT 1',gatePermitId))[0]) throw failure("AUTOMATION_QUOTA_GATE_ALREADY_RESERVED");
    if(permit.startedAt || permit.canceledAt) throw failure("AUTOMATION_QUOTA_GATE_ALREADY_USED");
    for(let attempt=0;attempt<4;attempt++) {
      const current=await calendar(db,s.agencyId),now=await dbAuthorityNow({db});
      if(date(current.row.periodEnd)<=now) continue;
      current.now=now;
      const quota=await projection(db,s,spec,current);
      if(date(permit.expiresAt)<=now) throw failure("OF_GATE_PERMIT_EXPIRED");
      if(!delivery.claimUntil || date(delivery.claimUntil)<=now) throw failure("DELIVERY_LEASE_STALE");
      if(delivery.moduleKey==='bumps' && delivery.payload?.source==='online' && (!delivery.onlineExpiresAt || date(delivery.onlineExpiresAt)<=now)) return {ok:false,protocol:AUTOMATION_DAILY_QUOTA_PROTOCOL,decision:"SKIPPED",terminal:true,code:"stale_candidate",quota};
      if(!spec.unlimited && quota.used>=spec.limit) return {ok:false,protocol:AUTOMATION_DAILY_QUOTA_PROTOCOL,decision:"WAITING",waiting:true,code:"daily_limit",retryAt:quota.nextResetAt,quota};
      const validUntil=new Date(Math.min(date(current.row.periodEnd).getTime(),date(permit.expiresAt).getTime(),date(delivery.claimUntil).getTime(),delivery.onlineExpiresAt?date(delivery.onlineExpiresAt).getTime():Infinity));
      // The final statement samples its own clock. Crossing any validity bound
      // between the count and INSERT cannot mint an already-expired permission.
      const rows=await db.$queryRawUnsafe(`WITH instant AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS at)
        INSERT INTO "AutomationDailyQuotaGrant"
        (id,"agencyId","creatorId","deliveryId","writeCommitRevision","quotaKind","quotaKey","periodId",day,timezone,"chargedAt","validUntil",weight,legacy,"userId","deviceId","gatePermitId")
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,i.at,($11::timestamptz AT TIME ZONE 'UTC'),1,FALSE,$12,$13,$14 FROM instant i WHERE i.at<($11::timestamptz AT TIME ZONE 'UTC')
        RETURNING *`, `quota-grant:${randomUUID()}`,s.agencyId,s.creatorId,deliveryId,revision,spec.quotaKind,spec.quotaKey,current.row.periodId,current.row.day,current.row.timezone,validUntil,userId,deviceId,gatePermitId);
      if(!rows[0]) continue;
      const post={row:current.row,now:date(rows[0].chargedAt)};
      return {ok:true,protocol:AUTOMATION_DAILY_QUOTA_PROTOCOL,decision:"GRANTED",duplicate:false,grant:publicGrant(rows[0]),quota:await projection(db,s,spec,post)};
    }
    throw failure("AUTOMATION_QUOTA_GRANT_EXPIRED");
  });
}
async function queueDailyQuotaTimezoneChange(input) {
  dbRequired(input.db);const agencyId=text(input.agencyId);
  if(!agencyId) throw failure("AUTOMATION_QUOTA_SCOPE_REQUIRED",undefined,400);
  return runDbTransaction(input.db,async db=>{
    await lockAutomationWriteCommitFence({db,agencyId});
    const timezone=await timezoneName(db,input.timezone),current=await calendar(db,agencyId);
    const pending=timezone===current.row.timezone?null:timezone;
    await db.$executeRawUnsafe(`UPDATE "AutomationDailyQuotaCalendar" SET "pendingTimezone"=$2,
      "pendingTimezoneEffectiveAt"=CASE WHEN $2::text IS NULL THEN NULL ELSE "periodEnd" END,"updatedAt"=($3::timestamptz AT TIME ZONE 'UTC') WHERE "agencyId"=$1`,agencyId,pending,current.now);
    return {ok:true,timezone:current.row.timezone,pendingTimezone:pending,pendingTimezoneEffectiveAt:pending?iso(current.row.periodEnd):null};
  },{timeout:30_000});
}
async function releaseProjection(db, agencyId) {
  // Release needs the agency's current calendar even if its former template
  // or module no longer exists. Do not invent a current limit or remaining count.
  const { row, now } = await calendar(db, agencyId);
  return { timezone: row.timezone, day: row.day,
    periodStart: iso(row.periodStart), periodEnd: iso(row.periodEnd), windowStart: iso(row.windowStart),
    serverNow: now.toISOString(), nextResetAt: iso(row.periodEnd),
    pendingTimezone: row.pendingTimezone || null,
    pendingTimezoneEffectiveAt: iso(row.pendingTimezoneEffectiveAt) };
}
async function releaseUnusedDailyQuota(input) {
  const grantId=text(input.grantId),deliveryId=text(input.deliveryId),gatePermitId=text(input.gatePermitId),userId=text(input.userId),deviceId=text(input.deviceId),revision=Number(input.writeCommitRevision);
  if(!grantId||!deliveryId||!gatePermitId||!userId||!deviceId||!Number.isSafeInteger(revision)||revision<1) throw failure("AUTOMATION_QUOTA_RELEASE_BINDING_REQUIRED",undefined,400);
  return withScope(input,async(db,s)=>{
    // No permit-row lock here: cancellation locks permit -> grant, while this
    // path reads only the durable proof already copied into the grant.
    const rows=await db.$queryRawUnsafe('SELECT * FROM "AutomationDailyQuotaGrant" WHERE id=$1 FOR UPDATE',grantId),grant=rows[0];
    if(!grant||grant.agencyId!==s.agencyId||grant.creatorId!==s.creatorId||grant.deliveryId!==deliveryId||Number(grant.writeCommitRevision)!==revision||grant.gatePermitId!==gatePermitId||grant.userId!==userId||grant.deviceId!==deviceId||grant.legacy) throw failure("AUTOMATION_QUOTA_RELEASE_SCOPE_INVALID",undefined,403);
    if(!grant.unusedGateCanceledAt) throw failure("AUTOMATION_QUOTA_NO_START_UNPROVEN");
    if(grant.releasedAt) return {ok:true,duplicate:true,grantId,releasedAt:iso(grant.releasedAt),retryAt:iso(grant.releasedAt),quota:await releaseProjection(db,s.agencyId)};
    const delivery=(await db.$queryRawUnsafe('SELECT status,"writeCommitRevision","writeCommitAt" FROM "AutomationDelivery" WHERE id=$1 AND "agencyId"=$2 AND "creatorId"=$3 FOR UPDATE',deliveryId,s.agencyId,s.creatorId))[0];
    if(!delivery||Number(delivery.writeCommitRevision)!==revision||!delivery.writeCommitAt) throw failure("AUTOMATION_QUOTA_DELIVERY_STALE");
    if(delivery.status==="COMPLETED") throw failure("DAILY_QUOTA_ALREADY_COMPLETED");
    const released=(await db.$queryRawUnsafe(`UPDATE "AutomationDailyQuotaGrant" SET "releasedAt"=clock_timestamp() AT TIME ZONE 'UTC'
      WHERE id=$1 AND "releasedAt" IS NULL RETURNING "releasedAt"`,grantId))[0];
    return {ok:true,duplicate:false,grantId,releasedAt:iso(released.releasedAt),retryAt:iso(released.releasedAt),quota:await releaseProjection(db,s.agencyId)};
  });
}
async function findProvablyUnusedDailyQuotaGrants(input) {
  dbRequired(input.db);
  const limit=Number(input.limit??100),agencyId=text(input.agencyId)||null;
  const creatorIds=input.creatorIds==null?null:input.creatorIds;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||(creatorIds!==null&&(!Array.isArray(creatorIds)||creatorIds.length>500||creatorIds.some(x=>!text(x))))) throw failure("AUTOMATION_QUOTA_SWEEP_BOUND_INVALID",undefined,400);
  return input.db.$queryRawUnsafe(`SELECT g.id AS "grantId",g."agencyId",g."creatorId",g."deliveryId",g."writeCommitRevision",g."gatePermitId",g."userId",g."deviceId",g."unusedGateCanceledAt"
    FROM "AutomationDailyQuotaGrant" g JOIN "AutomationDelivery" d ON d.id=g."deliveryId" AND d."agencyId"=g."agencyId" AND d."creatorId"=g."creatorId" AND d."writeCommitRevision"=g."writeCommitRevision"
    WHERE g."releasedAt" IS NULL AND g."unusedGateCanceledAt" IS NOT NULL AND NOT g.legacy AND d."writeCommitAt" IS NOT NULL AND d.status<>'COMPLETED'
      AND ($1::text IS NULL OR g."agencyId"=$1) AND ($2::text[] IS NULL OR g."creatorId"=ANY($2::text[]))
    ORDER BY g."unusedGateCanceledAt",g.id LIMIT $3`,agencyId,creatorIds,limit);
}
module.exports={readAutomationReportClock,readAutomationDay,followDailyFilter,followBudgetWait,DAILY_QUOTA_PROTOCOL:AUTOMATION_DAILY_QUOTA_PROTOCOL,AUTOMATION_DAILY_QUOTA_PROTOCOL,QUOTA_ACTIONS,readDailyQuota,readDailyQuotaBatch,reserveDailyQuota,queueDailyQuotaTimezoneChange,releaseUnusedDailyQuota,findProvablyUnusedDailyQuotaGrants};
