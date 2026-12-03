"use strict";
const { runRootCommit } = require("./db-commit-kernel");
const { normalizeRetentionSettings } = require("./retention-policy-definition");
const { findProtectedBumpSendIds } = require("./automation-delivery-hard-delete-guard");
const logger = require("../utils/logger");
// Rebuildable rolling observation, not a transaction-wide historical snapshot.
// Each durable step reads <=500 rows and <=2 indexed duplicate candidates per row.
const KEY = "admin.diagnostics.v1", BATCH = 500, STEP_MS = 5000, CYCLE_MS = 60000;
const GENERATION = "admin_diagnostics_current_v3";
const RETENTION_KEY = "retention.policy.v1", WARNING_AFTER_DAYS = 30, DAY_MS = 86400000;
const LANES = ["AutomationDelivery", "AutomationBumpFanState"];
const SPECS = [
  ["delivery_clones", "Message sends sharing a provider message ID", "warn"],
  ["stuck_bumps", "Bumps overdue for cleanup (>3d)", "warn"],
  ["deliveries_no_messageid", "Completed message sends without a provider ID", "warn"],
  ["reconcile_required", "Writes awaiting reconciliation", "warn"],
];
const DELIVERY_PAGE_SQL = `WITH page AS MATERIALIZED (
  SELECT "id","agencyId","creatorId","actionType","messageId","status","moduleKey","originKind","fanId",
    "finishedAt","failureCode","remoteLifecycleState"
  FROM "AutomationDelivery" WHERE "id">$1 AND "id"<=$2 ORDER BY "id" LIMIT $3
) SELECT p.*, CASE WHEN p."actionType"<>'SEND_MESSAGE' OR NULLIF(p."messageId",'') IS NULL THEN false ELSE
  (SELECT count(*)>1 FROM (SELECT 1 FROM "AutomationDelivery" d
    WHERE d."creatorId"=p."creatorId" AND d."messageId"=p."messageId"
      AND d."agencyId"=p."agencyId" AND d."actionType"='SEND_MESSAGE' LIMIT 2) candidates)
  END AS duplicate FROM page p ORDER BY p."id"`;
const BUMP_PAGE_SQL = `SELECT "id","pendingMessageId","pendingCancelAt" FROM "AutomationBumpFanState"
  WHERE "id">$1 AND "id"<=$2 ORDER BY "id" LIMIT $3`;
function newRun(now, retentionDays) {
  return { startedAt: now.toISOString(), lane: 0, cursor: "", upper: null, scanned: 0,
    counts: Object.fromEntries(SPECS.map(([key]) => [key, 0])), sample: [], retentionDays, heldBumpModels: {} };
}
function validDate(value) { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function validRun(run, completed = false) {
  return !!run && typeof run === "object" && validDate(run.startedAt)
    && Number.isSafeInteger(run.lane) && (completed ? run.lane === LANES.length : run.lane >= 0 && run.lane < LANES.length)
    && typeof run.cursor === "string" && (run.upper === null || typeof run.upper === "string")
    && Number.isSafeInteger(run.scanned) && run.scanned >= 0
    && Number.isSafeInteger(run.retentionDays) && run.retentionDays >= 7 && run.retentionDays <= 3650
    && run.heldBumpModels && typeof run.heldBumpModels === "object" && !Array.isArray(run.heldBumpModels)
    && Object.values(run.heldBumpModels).every(row => row && typeof row.agencyId === "string" && typeof row.creatorId === "string"
      && Number.isSafeInteger(row.heldCount) && row.heldCount > 0 && Number.isSafeInteger(row.overdueCount)
      && row.overdueCount >= 0 && row.overdueCount <= row.heldCount && validDate(row.oldestFinishedAt))
    && SPECS.every(([key]) => Number.isSafeInteger(run.counts?.[key]) && run.counts[key] >= 0)
    && Array.isArray(run.sample) && run.sample.length <= 10
    && run.sample.every(row => row && ["id", "agencyId", "creatorId", "messageId"].every(key => typeof row[key] === "string"))
    && (!completed || (validDate(run.completedAt) && Date.parse(run.completedAt) >= Date.parse(run.startedAt)));
}
function currentState(value) {
  // The observation is a rebuildable cache, not business data. Never resume a
  // cursor or publish counts from retired lanes, old status rules or bad state.
  if (value?.generation !== GENERATION) return {};
  const completed = validRun(value.completed, true) ? value.completed : null;
  if (!completed && !value.run) return {};
  if (value.run && !validRun(value.run)) return { completed };
  return { completed, run: value.run || null, nextAt: validDate(value.nextAt) ? value.nextAt : null };
}
function bumpSendRetention(run) {
  const models = run ? Object.values(run.heldBumpModels).sort((a,b) => a.agencyId.localeCompare(b.agencyId) || a.creatorId.localeCompare(b.creatorId))
    .map(row => ({ ...row, warning: row.overdueCount > 0 })) : [];
  const heldCount = run ? models.reduce((sum,row) => sum+row.heldCount,0) : null;
  const overdueCount = run ? models.reduce((sum,row) => sum+row.overdueCount,0) : null;
  return { asOf: run?.startedAt || null, retentionDays: run?.retentionDays ?? null, warningAfterDays: WARNING_AFTER_DAYS,
    heldCount, overdueCount, warning: run ? overdueCount > 0 : null, models };
}
async function diagnosticsStep({ db, log = logger }) {
  const result = await runRootCommit(db, async ({ tx }) => {
    // Skewed creator/message statistics can make PostgreSQL
    // choose a whole-table scan for a LIMIT 1/2 probe. These maintenance lanes
    // deliberately use their existing PK/identity indexes even under that skew.
    await tx.$executeRawUnsafe("SET LOCAL enable_seqscan=off");
    await tx.$executeRawUnsafe(`INSERT INTO "SystemSetting" ("id","key","value","updatedAt")
      VALUES ($1,$1,'{}'::jsonb,now()) ON CONFLICT ("key") DO NOTHING`, KEY);
    const rows = await tx.$queryRawUnsafe(`SELECT "value",clock_timestamp() AT TIME ZONE 'UTC' AS now
      FROM "SystemSetting" WHERE "key"=$1 FOR UPDATE SKIP LOCKED`, KEY);
    if (!rows.length) return { skipped: "busy" };
    const now = rows[0].now, state = currentState(rows[0].value);
    if (state.nextAt && new Date(state.nextAt)>now) return { skipped: "not_due" };
    let run = state.run;
    if (!run) {
      const policy = await tx.$queryRawUnsafe(`SELECT "value" FROM "SystemSetting" WHERE "key"=$1`, RETENTION_KEY);
      run = newRun(now, normalizeRetentionSettings(policy[0]?.value).automationDeliveryDetailedDays);
    }
    const table = LANES[run.lane];
    if (!table) throw Error("ADMIN_DIAGNOSTICS_INVALID_LANE");
    if (run.upper === null) {
      const last = await tx.$queryRawUnsafe(`SELECT "id" FROM "${table}" ORDER BY "id" DESC LIMIT 1`);
      run.upper = last[0]?.id || "";
    }
    const page = await tx.$queryRawUnsafe(run.lane === 0 ? DELIVERY_PAGE_SQL : BUMP_PAGE_SQL, run.cursor, run.upper, BATCH);
    const cutoff = new Date(run.startedAt).getTime()-3*86400000;
    if (run.lane === 0) {
      // Count only SENDs that ordinary retention would otherwise remove. The
      // shared guard checks the same live consumers as the actual archive.
      const retentionCutoff = Date.parse(run.startedAt)-run.retentionDays*DAY_MS;
      const candidates = page.filter(row => row.moduleKey === "bumps" && row.actionType === "SEND_MESSAGE" && row.originKind === "AUTOMATION"
        && ["COMPLETED","FAILED","SKIPPED","CANCELED"].includes(row.status) && row.finishedAt
        && new Date(row.finishedAt).getTime() < retentionCutoff && row.failureCode !== "outcome_unresolved_do_not_retry"
        && (row.remoteLifecycleState === null || row.remoteLifecycleState === "SETTLED"));
      const protectedIds = candidates.length ? await findProtectedBumpSendIds({ db: tx, rows: candidates }) : new Set();
      for (const row of candidates) {
        if (!protectedIds.has(row.id)) continue;
        const key = JSON.stringify([row.agencyId,row.creatorId]), finishedAt = new Date(row.finishedAt).toISOString();
        const model = run.heldBumpModels[key] ||= { agencyId: row.agencyId, creatorId: row.creatorId, heldCount: 0, overdueCount: 0, oldestFinishedAt: finishedAt };
        model.heldCount++;
        if (Date.parse(finishedAt) < retentionCutoff-WARNING_AFTER_DAYS*DAY_MS) model.overdueCount++;
        if (finishedAt < model.oldestFinishedAt) model.oldestFinishedAt = finishedAt;
      }
    }
    for (const row of page) {
      if (run.lane === 0) {
        if (row.duplicate) {
          run.counts.delivery_clones++;
          if (run.sample.length<10) run.sample.push({ id:row.id, agencyId:row.agencyId, creatorId:row.creatorId, messageId:row.messageId });
        }
        if (!row.messageId && row.actionType === "SEND_MESSAGE" && row.status === "COMPLETED") run.counts.deliveries_no_messageid++;
        if (row.status === "RECONCILE_REQUIRED") run.counts.reconcile_required++;
      } else if (row.pendingMessageId && row.pendingCancelAt && new Date(row.pendingCancelAt).getTime()<cutoff) run.counts.stuck_bumps++;
    }
    run.scanned += page.length;
    if (page.length) run.cursor = page[page.length-1].id;
    if (page.length < BATCH || run.cursor === run.upper) { run.lane++; run.cursor=""; run.upper=null; }
    const complete = run.lane === LANES.length;
    const next = { ...state, generation: GENERATION, run: complete ? null : run, nextAt: new Date(now.getTime()+(complete?CYCLE_MS:STEP_MS)).toISOString(),
      ...(complete ? { completed: { ...run, completedAt:now.toISOString() } } : {}) };
    await tx.$executeRawUnsafe(`UPDATE "SystemSetting" SET "value"=$2::jsonb,"updatedAt"=clock_timestamp() WHERE "key"=$1`, KEY, JSON.stringify(next));
    return { processed:page.length, complete, lane:table, ...(complete ? { bumpSendRetention: bumpSendRetention(run) } : {}) };
  }, { profile: "ADMIN_DIAGNOSTICS", authority: { kind: "ADMIN_DIAGNOSTICS" } });
  // Publish warnings after the observation checkpoint commits. A broken log
  // sink must not make a committed page look failed or cause replay.
  for (const model of result.bumpSendRetention?.models || []) {
    if (!model.warning) continue;
    try { log.warn("Bump SEND evidence retained beyond retention warning threshold", {
      ...model, retentionDays: result.bumpSendRetention.retentionDays, warningAfterDays: WARNING_AFTER_DAYS, asOf: result.bumpSendRetention.asOf,
    }); } catch { /* Diagnostic output never changes retention or its checkpoint. */ }
  }
  const { bumpSendRetention: _completedRetention, ...step } = result;
  return step;
}
async function readDiagnostics({ db }) {
  const rows=await db.$queryRawUnsafe(`SELECT "value",clock_timestamp() AT TIME ZONE 'UTC' AS now FROM "SystemSetting" WHERE "key"=$1`,KEY);
  const state=currentState(rows[0]?.value), done=state.completed, progress=state.run;
  const age=done ? Math.max(0,rows[0].now.getTime()-Date.parse(done.completedAt)) : null;
  return { ok:true, checkedAt:done?.completedAt || null,
    bumpSendRetention: bumpSendRetention(done),
    coverage: { status:!done?"BUILDING":age>300000?"STALE":"AVAILABLE", mode:"ROLLING_OBSERVATION",
      observationFrom:done?.startedAt || null, observationTo:done?.completedAt || null,
      scannedRows:done?.scanned || 0, rebuilding:!!progress, progressRows:progress?.scanned || 0, ageMs:age,
      sources:LANES, excluded:[{ source:"CRM", reason:"CRM profiles and tags are currently stored on Desktop; server diagnostics do not inspect them." }] },
    anomalies:SPECS.map(([key,title,level])=>({key,title,level:done?(done.counts[key]>0?level:"ok"):"info",
      count:done?done.counts[key]:null, detail:done?`${done.counts[key]} rows observed during the completed pass`:"Initial check is in progress; no complete result yet",
      ...(key==="delivery_clones"?{sample:done?.sample || []}:{})})) };
}
function startAdminDiagnostics({ db, log }) {
  let flight=null, stopped=false;
  const tick=()=>{
    if(stopped || flight)return flight;
    flight=diagnosticsStep({db,log}).catch(err=>{log.warn("admin diagnostics step failed",{error:String(err?.message || err)});}).finally(()=>{flight=null;});
    return flight;
  };
  const timer=setInterval(tick,STEP_MS);timer.unref?.();void tick();
  return ()=>{stopped=true;clearInterval(timer);return flight || Promise.resolve();};
}
module.exports={KEY,GENERATION,BATCH,DELIVERY_PAGE_SQL,BUMP_PAGE_SQL,diagnosticsStep,readDiagnostics,startAdminDiagnostics};
