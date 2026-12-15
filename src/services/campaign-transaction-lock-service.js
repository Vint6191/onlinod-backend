"use strict";

const { runDbTransaction } = require("./db-transaction-service");

const CAMPAIGN_TRANSACTION_LOCK_NAMESPACE = "analytics-collector:campaigns";

function campaignTransactionLockKey(creatorId) {
  const scoped = String(creatorId || "").trim();
  if (!scoped) {
    const error = new Error("Campaign transaction lock requires creatorId");
    error.code = "CAMPAIGN_TRANSACTION_LOCK_CREATOR_REQUIRED";
    throw error;
  }
  return `${CAMPAIGN_TRANSACTION_LOCK_NAMESPACE}:${scoped}`;
}

async function acquireCampaignTransactionLock(db, creatorId) {
  if (typeof db?.$executeRawUnsafe !== "function") return { key: campaignTransactionLockKey(creatorId), adapterFallback: true };
  const key = campaignTransactionLockKey(creatorId);
  // The locking subquery supplies the row before the outer volatile functions
  // run. Retirement takes FOR UPDATE on this very row. Include retired rows
  // here: the cleanup worker must use the same prefix and never recreate a
  // repair counter on HARD delete. Eligibility stays with the caller.
  await db.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1)),
    set_config('onlinod.campaign_refresh_work_version','2',true),
    set_config('onlinod.campaign_refresh_creator',$2,true)
    FROM (SELECT id FROM "CreatorAccount" WHERE id=$2 FOR KEY SHARE) AS lifecycle`, key, String(creatorId).trim());
  return { key, adapterFallback: false };
}

// Expiry is also called by ordinary claims. A busy creator must yield to
// unrelated candidates, just as a busy JobInstance does with SKIP LOCKED.
async function tryCampaignTransactionLock(db, creatorId) {
  if (typeof db?.$queryRawUnsafe !== "function") return true;
  const key = campaignTransactionLockKey(creatorId);
  const [lock] = await db.$queryRawUnsafe(`SELECT pg_try_advisory_xact_lock(hashtext($1)) AS held,
    set_config('onlinod.campaign_refresh_work_version','2',true),
    set_config('onlinod.campaign_refresh_creator',$2,true)
    FROM (SELECT id FROM "CreatorAccount" WHERE id=$2 FOR KEY SHARE SKIP LOCKED) AS lifecycle`,
    key, String(creatorId).trim());
  return lock?.held === true;
}

async function withCampaignTransactionLock({ db, creatorId, work, options = undefined } = {}) {
  if (typeof work !== "function") throw new TypeError("Campaign transaction lock requires work callback");
  if (typeof db?.$executeRawUnsafe !== "function" && typeof db?.$transaction !== "function") return work(db);
  return runDbTransaction(db, async (tx) => {
    await acquireCampaignTransactionLock(tx, creatorId);
    return work(tx);
  }, options);
}

module.exports = {
  CAMPAIGN_TRANSACTION_LOCK_NAMESPACE,
  campaignTransactionLockKey,
  acquireCampaignTransactionLock,
  tryCampaignTransactionLock,
  withCampaignTransactionLock,
};
