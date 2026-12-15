"use strict";

const { runRootCommit } = require("./db-commit-kernel");
const { authorizeTrafficExecutor } = require("./traffic-projection-authority");

const SEED = "traffic-fields-v4";
const STAGES = ["TrafficSourceMember", "TrafficFanSignal", "TrafficFanProjection"];
const IDLE = Object.freeze({ complete: true, scanned: 0, dirty: 0 });

// Page by primary key BEFORE testing debt. The statement may publish at most
// one fan intent per distinct target. Never supersede a worker's cursor with
// another repair intent while the same fan is already outstanding.
function repairPageSql(table) {
  const member = table === "TrafficSourceMember";
  const date = 'r."lastRevenueAt" IS DISTINCT FROM onlinod_traffic_revenue_at_v4(r."agencyId",r."creatorId",r."fanId")';
  const stale = member ? `r."projectionMetrics"->>'valueVerifiedMembers' IS DISTINCT FROM '1'`
    : table === "TrafficFanProjection"
      ? `(r.metrics <> '{}'::jsonb AND r.metrics->>'valueVerifiedMembers' IS DISTINCT FROM '1') OR ${date}` : date;
  return `WITH page AS MATERIALIZED (
    SELECT * FROM "${table}" WHERE id>$1 ORDER BY id LIMIT $2
  ), debt AS MATERIALIZED (
    SELECT DISTINCT r."agencyId",r."creatorId",r."fanId" FROM page r
    JOIN "CreatorAccount" c ON c.id=r."creatorId" AND c."agencyId"=r."agencyId" AND c."deletedAt" IS NULL
    JOIN "Agency" a ON a.id=r."agencyId" AND a."deletedAt" IS NULL
    WHERE (${stale})
  ), targets AS MATERIALIZED (
    SELECT d.* FROM debt d WHERE NOT EXISTS (
      SELECT 1 FROM "DomainWorkItem" w WHERE w."agencyId"=d."agencyId" AND w."workClass"='TRAFFIC_FAN'
        AND w."objectType"='TrafficFanProjection' AND w."objectId"=md5(jsonb_build_array(d."creatorId",d."fanId")::text)
        AND w."isOutstanding"
    ) ORDER BY 1,2,3
  ), sent AS MATERIALIZED (
    SELECT onlinod_traffic_dirty_fan_v2("agencyId","creatorId","fanId") FROM targets
  )
  SELECT (SELECT count(*)::int FROM sent) AS queued, (SELECT count(*)::int FROM debt) AS dirty,
    count(*)::int AS scanned, max(id) AS cursor FROM page`;
}

async function repairTrafficFields({ db, pageSize = 100, restart = false, timeoutMs = 400 }) {
  const size = Math.min(100, Math.max(1, Math.floor(Number(pageSize)) || 100));
  if (!restart) {
    const done = await db.trafficProjectionSeed.findUnique({ where: { id: SEED }, select: { complete: true } });
    if (done?.complete) return IDLE;
  }
  return runRootCommit(db, async ({ tx }) => {
    await authorizeTrafficExecutor(tx);
    const [seed] = await tx.$queryRawUnsafe('SELECT * FROM "TrafficProjectionSeed" WHERE id=$1 FOR UPDATE SKIP LOCKED', SEED);
    if (!seed) return { complete: false, busy: true, scanned: 0, dirty: 0 };
    if (seed.complete && !restart) return IDLE;
    const { stage = 0, after = "", changes = 0, pass = 1 } = !restart && seed.cursor ? JSON.parse(seed.cursor) : {};
    const table = STAGES[stage];
    if (!table) throw new Error("TRAFFIC_FIELD_REPAIR_CURSOR_INVALID");
    await tx.$queryRawUnsafe("SELECT set_config('statement_timeout',$1,true)", String(Math.max(1, Math.floor(timeoutMs))));
    const [page] = await tx.$queryRawUnsafe(repairPageSql(table), after, size);
    const next = page.scanned === size ? stage : stage + 1;
    const total = changes + page.dirty;
    const end = next === STAGES.length;
    const complete = end && total === 0;
    const cursor = end ? { stage: 0, pass: complete ? pass : pass + 1, changes: 0 }
      : { stage: next, pass, after: stage === next ? page.cursor : "", changes: total };
    await tx.$executeRawUnsafe('UPDATE "TrafficProjectionSeed" SET cursor=$2,complete=$3 WHERE id=$1',
      SEED, JSON.stringify(cursor), complete);
    return { complete, table, pass, scanned: page.scanned, queued: page.queued, dirty: page.dirty };
  }, { profile: "JOB_CHUNK", authority: { kind: "TRAFFIC_FIELD_REPAIR" } });
}

module.exports = { repairTrafficFields };
