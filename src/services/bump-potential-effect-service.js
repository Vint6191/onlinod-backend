"use strict";
const { dbAuthorityNow } = require("./db-time-authority-service");
const { templateTiming } = require("./bump-rules");
const { normalizeBumpSettings } = require("./automation-control-service");
const { runWithAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { RETENTION_DAYS, cleanupBumpPotentialEffects } = require("./bump-potential-effect-retention");
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const date = value => value && Number.isFinite(+new Date(value)) ? new Date(value) : null;
function isUnknownBump(delivery) {
  return delivery?.moduleKey === "bumps" && delivery.actionType === "SEND_MESSAGE"
    && Number(delivery.writeCommitRevision) > 0 && delivery.writeCommitAt
    && (["COMMITTING", "RECONCILE_REQUIRED"].includes(delivery.status)
      || ["RECONCILE_REQUIRED", "UNRESOLVED_DO_NOT_RETRY"].includes(object(delivery.result).outcomeState));
}
function projection(row) {
  return { deliveryId: row.deliveryId, writeCommitRevision: row.writeCommitRevision,
    state: row.resolution || "UNKNOWN", anchorAt: date(row.anchorAt).toISOString(), anchorSource: row.anchorSource,
    holdUntil: date(row.holdUntil).toISOString(), templateHoldUntil: date(row.templateHoldUntil).toISOString(),
    templateId: row.templateId, resolvedAt: date(row.resolvedAt)?.toISOString() || null };
}
async function storeProjection(db, row) {
  const snapshot = projection(row);
  // Never replace a newer revision's latest projection. The table is the attempt
  // history; the JSON copy also prevents a cleaned legacy row being re-anchored.
  await db.$executeRawUnsafe(`UPDATE "AutomationDelivery" SET "result" = jsonb_set(COALESCE("result",'{}'::jsonb),'{bumpPotentialEffect}',$3::jsonb,true)
    WHERE id=$1 AND "writeCommitRevision"=$2`, row.deliveryId, row.writeCommitRevision, JSON.stringify(snapshot));
  return snapshot;
}
function preserveBumpPotentialEffect(delivery, result) {
  if (delivery?.moduleKey !== "bumps" || delivery.actionType !== "SEND_MESSAGE") return result;
  const { bumpPotentialEffect: _untrusted, bumpPotentialEffectHistory: _history, ...rest } = object(result);
  const saved = object(delivery.result).bumpPotentialEffect;
  return { ...rest, ...(saved ? { bumpPotentialEffect: saved } : {}) };
}
async function settingsFor(db, delivery) {
  const control = await db.automationControlState.findFirst({ where: { agencyId: delivery.agencyId,
    scopeKey: `creator:${delivery.creatorId}:module:bumps` } });
  return normalizeBumpSettings(control?.settings);
}
async function ensureBumpPotentialEffect({ db, delivery, settings = null }) {
  if (!isUnknownBump(delivery)) return null;
  settings ||= await settingsFor(db, delivery);
  const payload = object(delivery.payload), template = object(payload.template), savedTiming = object(payload.timing);
  const timing = templateTiming(template, settings, payload.source);
  const sendMs = Math.max(timing.afterSendCooldownMs, Number(savedTiming.afterSendCooldownMs) || 0);
  const templateMs = Math.max(timing.sameTemplateCooldownMs, Number(savedTiming.sameTemplateCooldownMs) || 0);
  const rows = await db.$queryRawUnsafe(`SELECT * FROM "AutomationBumpPotentialEffect" WHERE "deliveryId"=$1 AND "writeCommitRevision"=$2`, delivery.id, delivery.writeCommitRevision);
  let row = rows[0];
  if (!row) {
    const saved = object(object(delivery.result).bumpPotentialEffect);
    const remembered = saved.deliveryId === delivery.id && saved.writeCommitRevision === delivery.writeCommitRevision
      && ["UNKNOWN","PROVEN_SUCCESS","PROVEN_NO_EFFECT"].includes(saved.state)
      && ["GRANT_VALID_UNTIL","LEGACY_FIRST_UNKNOWN"].includes(saved.anchorSource)
      && date(saved.anchorAt) && date(saved.holdUntil) && date(saved.templateHoldUntil);
    const grants = remembered ? [] : await db.$queryRawUnsafe(`SELECT "validUntil" FROM "AutomationDailyQuotaGrant" WHERE "deliveryId"=$1 AND "writeCommitRevision"=$2 AND "releasedAt" IS NULL`, delivery.id, delivery.writeCommitRevision);
    const anchorAt = remembered ? date(saved.anchorAt) : date(grants[0]?.validUntil) || await dbAuthorityNow({ db });
    const anchorSource = remembered ? saved.anchorSource : grants.length ? "GRANT_VALID_UNTIL" : "LEGACY_FIRST_UNKNOWN";
    const holdUntil = new Date(Math.max(+anchorAt + sendMs, +date(saved.holdUntil) || 0));
    const templateHoldUntil = new Date(Math.max(+anchorAt + templateMs, +date(saved.templateHoldUntil) || 0));
    // A retained JSON marker is sufficient for an already expired/resolved
    // attempt. Do not resurrect cleaned table rows on every historical read.
    if (remembered && (saved.state !== "UNKNOWN" || Math.max(+holdUntil,+templateHoldUntil) <= +await dbAuthorityNow({ db }))) return saved;
    [row] = await db.$queryRawUnsafe(`INSERT INTO "AutomationBumpPotentialEffect"
      ("deliveryId","writeCommitRevision","agencyId","creatorId","fanId","templateId","anchorAt","anchorSource","holdUntil","templateHoldUntil")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT ("deliveryId","writeCommitRevision") DO UPDATE
      SET "holdUntil"=GREATEST("AutomationBumpPotentialEffect"."holdUntil",EXCLUDED."holdUntil"),
          "templateHoldUntil"=GREATEST("AutomationBumpPotentialEffect"."templateHoldUntil",EXCLUDED."templateHoldUntil") RETURNING *`,
      delivery.id, delivery.writeCommitRevision, delivery.agencyId, delivery.creatorId, delivery.fanId,
      template.id || delivery.contentCollectionId || null, anchorAt, anchorSource, holdUntil, templateHoldUntil);
  } else if (!row.resolution) {
    [row] = await db.$queryRawUnsafe(`UPDATE "AutomationBumpPotentialEffect" SET
      "holdUntil"=GREATEST("holdUntil",$3),"templateHoldUntil"=GREATEST("templateHoldUntil",$4)
      WHERE "deliveryId"=$1 AND "writeCommitRevision"=$2 RETURNING *`, delivery.id, delivery.writeCommitRevision,
      new Date(+date(row.anchorAt)+sendMs),new Date(+date(row.anchorAt)+templateMs));
  }
  return storeProjection(db, row);
}
async function resolveBumpPotentialEffect({ db, delivery, resolution }) {
  if (delivery?.moduleKey !== "bumps" || delivery.actionType !== "SEND_MESSAGE"
    || !object(delivery.result).bumpPotentialEffect) return null;
  if (!["PROVEN_SUCCESS","PROVEN_NO_EFFECT"].includes(resolution)) throw new Error("BUMP_POTENTIAL_EFFECT_RESOLUTION_INVALID");
  const rows = await db.$queryRawUnsafe(`UPDATE "AutomationBumpPotentialEffect" SET "resolution"=$3,"resolvedAt"=(clock_timestamp() AT TIME ZONE 'UTC')
    WHERE "deliveryId"=$1 AND "writeCommitRevision"=$2 AND "resolution" IS NULL RETURNING *`, delivery.id, delivery.writeCommitRevision, resolution);
  if (rows[0]) return storeProjection(db,rows[0]);
  return null;
}
async function bumpPotentialEffectDeadline({ db, agencyId, creatorId, fanId, templateId = null, settings }) {
  return runWithAutomationWriteCommitFence({ db, agencyId, creatorId, work: async tx => {
    // Legacy terminal UNKNOWNs remain eligible for discovery irrespective of age.
    // Their once-persisted marker prevents a repeated read from restarting time.
    const unknown = await tx.automationDelivery.findMany({ where: { agencyId,creatorId,fanId,moduleKey:"bumps",actionType:"SEND_MESSAGE",
      writeCommitRevision:{gt:0},writeCommitAt:{not:null},OR:[{status:{in:["COMMITTING","RECONCILE_REQUIRED"]}},
        {failureCode:"outcome_unresolved_do_not_retry"}] } });
    for (const delivery of unknown) await ensureBumpPotentialEffect({db:tx,delivery,settings});
    // A retained copy can outlive its delivery. The common minimum still
    // applies to that copy when policy changes, always from the same anchor.
    await tx.$executeRawUnsafe(`UPDATE "AutomationBumpPotentialEffect" SET
      "holdUntil"=GREATEST("holdUntil","anchorAt"+($4 * INTERVAL '1 millisecond'))
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "fanId"=$3 AND "resolution" IS NULL`,
      agencyId,creatorId,fanId,settings.afterSendCooldownMs);
    const rows = await tx.$queryRawUnsafe(`SELECT MAX(GREATEST("holdUntil",CASE WHEN "templateId"=$4 THEN "templateHoldUntil" ELSE "holdUntil" END)) AS deadline
      FROM "AutomationBumpPotentialEffect" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "fanId"=$3 AND "resolution" IS NULL`, agencyId,creatorId,fanId,templateId);
    return date(rows[0]?.deadline);
  } });
}
async function projectBumpPotentialEffects(db, items) {
  const ids=items.filter(row=>row.moduleKey==="bumps"&&row.actionType==="SEND_MESSAGE").map(row=>row.id);
  if (!ids.length) return items;
  const rows=await db.$queryRawUnsafe(`SELECT * FROM "AutomationBumpPotentialEffect" WHERE "deliveryId"=ANY($1::text[]) ORDER BY "writeCommitRevision"`,ids);
  const serverNow=(await dbAuthorityNow({db})).toISOString();
  for (const item of items) {
    const own=rows.filter(row=>row.deliveryId===item.id),current=own.find(row=>row.writeCommitRevision===item.writeCommitRevision);
    const { bumpPotentialEffect: saved, bumpPotentialEffectHistory: _previousHistory, ...rest }=object(item.result);
    if (!own.length && !saved) continue;
    const savedCurrent=saved?.deliveryId===item.id && saved?.writeCommitRevision===item.writeCommitRevision ? saved : null;
    const currentProjection=current ? projection(current) : savedCurrent;
    const history=own.filter(row=>row.writeCommitRevision!==item.writeCommitRevision).map(projection);
    if (saved && !savedCurrent && !history.some(row=>row.writeCommitRevision===saved.writeCommitRevision)) history.push(saved);
    item.result={...rest,...(currentProjection?{bumpPotentialEffect:{...currentProjection,serverNow}}:{}),
      bumpPotentialEffectHistory:history};
  }
  return items;
}

module.exports={preserveBumpPotentialEffect,ensureBumpPotentialEffect,resolveBumpPotentialEffect,bumpPotentialEffectDeadline,projectBumpPotentialEffects,cleanupBumpPotentialEffects,RETENTION_DAYS};
