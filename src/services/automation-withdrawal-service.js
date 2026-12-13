"use strict";

// A source/template switch withdraws intents, unlike reversible workspace,
// creator and module pauses. Its epoch is independent of the fan episode and
// of both the lease and write-commit revisions. Missing pre-upgrade epochs = 0.
const BUMP_SOURCES = Object.freeze({
  online: "onlineEnabled",
  hidden_online: "hiddenOnlineEnabled",
  paid_subscriber: "paidSubscribersEnabled",
  free_subscriber: "freeSubscribersEnabled",
  subscription_event: "subscriptionEventsEnabled",
});
const SFS_SOURCES = Object.freeze({
  comments: "commentsEnabled",
  comment_likes: "commentLikesEnabled",
});
const SFS_ACTIONS = Object.freeze({ SFS_COMMENT_POST: "comments", SFS_LIKE_COMMENT: "comment_likes" });
const reason = source => source === "comments" ? "sfs_comments_disabled"
  : source === "comment_likes" ? "sfs_comment_likes_disabled" : "source_disabled";
const stopped = code => ({ ok: false, terminal: true, status: "SKIPPED", code });
const revision = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const templateRevision = row => revision(row?.metadata?._templateRevision);
function sourceRevision(module, source) {
  return revision(module?.sourceRevisions?.[source]);
}
function bumpSourceEnabled(settings, source) {
  return !Object.hasOwn(BUMP_SOURCES, source) || settings?.[BUMP_SOURCES[source]] === true;
}

// The caller holds the creator write-commit fence. A single SQL statement
// closes only pre-permit rows and invalidates their exact previous leases.
// No read/modify/write loop, no unbounded array of ids in a command receipt.
// Candidate ownership and generation are checked again on projection.
async function withdraw(db, { agencyId, creatorId, moduleKey, sources, template, code }) {
  if (!sources?.length && !template) return { count: 0, reasons: [] };
  const isBump = moduleKey === "bumps";
  const source = isBump
    ? `coalesce(nullif(d.payload->>'source',''),d.trigger)`
    : `CASE d."actionType" WHEN 'SFS_COMMENT_POST' THEN 'comments' WHEN 'SFS_LIKE_COMMENT' THEN 'comment_likes' END`;
  const match = template
    ? isBump
      ? `d."actionType"='SEND_MESSAGE' AND CASE
           WHEN nullif(d.payload#>>'{template,serverTaskId}','') IS NOT NULL
           THEN d.payload#>>'{template,serverTaskId}'=$4
           ELSE coalesce(d.payload#>>'{template,id}',d."contentCollectionId") IN ($4,$5) END`
      : `d."actionType"='SFS_COMMENT_POST' AND d.payload->>'templateId'=$4`
    : `${isBump ? 'd."actionType"=\'SEND_MESSAGE\' AND' : ''} (${source}) IN (SELECT jsonb_array_elements_text($4::jsonb))`;
  const args = template ? [template.id, ...(isBump ? [template.clientId || template.id] : [])] : [JSON.stringify(sources)];
  if (template) args.push(code);
  const failure = template ? `$${args.length + 3}::text`
    : isBump ? "'source_disabled'" : `CASE d."actionType" WHEN 'SFS_COMMENT_POST' THEN 'sfs_comments_disabled' ELSE 'sfs_comment_likes_disabled' END`;
  const project = isBump
    ? `UPDATE "AutomationBumpFanState" b SET "lastStatus"='SKIPPED',"pendingDeliveryId"=NULL,
        metadata=coalesce(b.metadata,'{}'::jsonb)||jsonb_build_object('terminalCode',c."failureCode",'terminalDeliveryId',c.id),
        "updatedAt"=c."updatedAt"
      FROM changed c WHERE b."agencyId"=$1 AND b."creatorId"=$2 AND b."fanId"=c."fanId"
        AND b."sendGeneration"=c.generation AND b."pendingDeliveryId"=c.id AND b."pendingMessageId" IS NULL`
    : `UPDATE "SfsTargetCandidate" s SET "latestStatus"='SKIPPED',"latestError"=c."failureCode","updatedAt"=c."updatedAt"
      FROM changed c WHERE s."agencyId"=$1 AND s."creatorId"=$2 AND s.id=c."candidateId"
        AND s."latestDeliveryId"=c.id AND s.generation=c.generation
        AND s."completedAt" IS NULL AND s.state<>'COMPLETED' AND s.phase NOT IN ('UNFOLLOW','DONE')`;
  const reasons = await db.$queryRawUnsafe(`WITH changed AS (
      UPDATE "AutomationDelivery" d SET status='SKIPPED',"failureCode"=${failure},"lastError"=${failure},
        "controlPausedFrom"=NULL,"finishedAt"=statement_timestamp() AT TIME ZONE 'UTC',
        "lastCheckedAt"=statement_timestamp() AT TIME ZONE 'UTC',"updatedAt"=statement_timestamp() AT TIME ZONE 'UTC',
        "claimedByDeviceId"=NULL,"claimedAt"=NULL,"claimUntil"=NULL,"leaseTokenHash"=NULL,
        "leaseMemberId"=NULL,"leaseAccessEpoch"=NULL,"leaseRevision"=d."leaseRevision"+1
      WHERE d."agencyId"=$1 AND d."creatorId"=$2 AND d."moduleKey"=$3 AND d."originKind"='AUTOMATION'
        AND d.status IN ('QUEUED','RETRY_SCHEDULED','PAUSED','CLAIMED','RUNNING')
        AND coalesce(d."failureCategory",'')<>'OUTCOME_UNKNOWN_RECONCILE'
        AND upper(coalesce(d.result->>'outcomeState',''))<>'RECONCILE_REQUIRED' AND ${match}
      RETURNING d.id,d."fanId",d.generation,d."leaseRevision",d."failureCode",d."updatedAt",
        d.payload->>'candidateId' AS "candidateId",${template ? "'template'::text" : source} AS source
    ), leases AS (
      DELETE FROM "FanObservationReadLease" l USING changed c
      WHERE l."deliveryId"=c.id AND l."leaseRevision"=c."leaseRevision"-1
    ), projected AS (${project})
    SELECT "failureCode" AS code,source,count(*)::int AS count FROM changed
    GROUP BY "failureCode",source ORDER BY source`, agencyId, creatorId, moduleKey, ...args);
  return { count: reasons.reduce((n, item) => n + item.count, 0), reasons };
}

async function withdrawSettings(db, { agencyId, creatorId, moduleKey, previous, next, stored }) {
  const map = moduleKey === "bumps" ? BUMP_SOURCES : moduleKey === "sfs" ? SFS_SOURCES : {};
  const revisions = {};
  const sources = [];
  for (const [source, key] of Object.entries(map)) {
    const current = revision(stored?._sourceRevisions?.[source]);
    // A pre-upgrade disabled source may already have pending epoch-zero
    // intents. The first ON must retire those before starting fresh work.
    if ((previous[key] && !next[key]) || (!previous[key] && next[key] && !current)) {
      revisions[source] = current + 1;
      sources.push(source);
    } else if (current) revisions[source] = current;
  }
  delete next._sourceRevisions;
  if (Object.keys(revisions).length) next._sourceRevisions = revisions;
  return withdraw(db, { agencyId, creatorId, moduleKey, sources });
}

function templateState(task) {
  if (!task || task.status === "deleted" || task.deletedAt) return "template_unavailable";
  return !task.enabled || task.status !== "active" ? "template_disabled" : null;
}
async function withdrawTemplate(db, existing, data) {
  const previous = templateState(existing);
  const current = templateRevision(existing);
  const next = data ? templateState({ ...existing, ...data }) : "template_unavailable";
  const code = existing && (next && previous !== next ? next : (previous && !current ? previous : null));
  if (data) {
    const metadata = { ...(data.metadata ?? existing?.metadata) };
    delete metadata._templateRevision; // untrusted even on direct legacy save
    if (current || code) metadata._templateRevision = current + (code ? 1 : 0);
    data.metadata = metadata;
  }
  if (!code || !existing.creatorId || !["sfs_comment","bump_online"].includes(existing.type)) return { count: 0, reasons: [] };
  return withdraw(db, { agencyId: existing.agencyId, creatorId: existing.creatorId,
    moduleKey: existing.type === "bump_online" ? "bumps" : "sfs", template: existing, code });
}

async function validateWithdrawal({ delivery, control, db }) {
  const bump = delivery.moduleKey === "bumps" && delivery.actionType === "SEND_MESSAGE";
  const sfs = delivery.moduleKey === "sfs" && Object.hasOwn(SFS_ACTIONS, delivery.actionType);
  if (!bump && !sfs) return null;
  const payload = delivery.payload || {};
  const source = bump ? payload.source || delivery.trigger : SFS_ACTIONS[delivery.actionType];
  const module = control.modules[delivery.moduleKey];
  const enabled = bump ? bumpSourceEnabled(module.settings, source) : module.settings[SFS_SOURCES[source]] === true;
  if (!enabled || sourceRevision(module, source) !== (payload.sourceRevision ?? 0)) return stopped(reason(source));
  if (sfs && source !== "comments") return null;
  const id = bump ? payload.template?.serverTaskId : payload.templateId;
  const legacyId = bump && !id ? payload.template?.id || delivery.contentCollectionId : null;
  if (!id && !legacyId) return stopped(bump ? "no_template" : "template_unavailable");
  const scope = { agencyId: delivery.agencyId, creatorId: delivery.creatorId, type: bump ? "bump_online" : "sfs_comment" };
  const select = { id: true, enabled: true, status: true, deletedAt: true, metadata: true };
  const row = id
    ? await db.automationTask.findFirst({ where: { ...scope, id }, select })
    : await db.automationTask.findFirst({ where: { ...scope, clientId: legacyId }, select })
      || await db.automationTask.findFirst({ where: { ...scope, id: legacyId }, select });
  const code = templateState(row);
  if (code) return stopped(code);
  if (templateRevision(row) !== (payload.templateRevision ?? 0)) return stopped("template_disabled");
  return null;
}

module.exports = { withdrawSettings, withdrawTemplate, validateWithdrawal, templateRevision, sourceRevision, bumpSourceEnabled };
