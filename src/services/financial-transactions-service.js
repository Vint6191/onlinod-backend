"use strict";
const { decimalUsdCents } = require("./currency-contract");
const { runDbTransaction } = require("./db-transaction-service");


const prisma = require("../prisma");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { dispatchTeamMoneyReconciliationForCanonicalFact } = require("./team-money-reconciliation-service");
const { exactFanId, validFanText } = require("./fan-data-input");
const { projectEventFanIdentities } = require("./fan-data-authority-service");
const { lockCreatorFacts } = require("./creator-fact-write-authority");
const { normalizeUsdCurrency, requireUsdCurrency } = require("./usd-money-contract");
const {
  COLLECTOR_TYPES, collectionCommand, acceptFinancialGeneration, completeFinancialCollection, recordFinancialCollectionFailure,
} = require("./analytics-collector-control-service");

const receipts = require("./financial-receipt-authority");
const { observationStartForJob } = require("./analytics-observation-time");
const JOB_KEY = "financial_transactions_scan";
const COLLECTOR_VERSION = receipts.COLLECTOR;
const SCHEMA_VERSION = 1;
const { classifyTransactionType: classification } = require("./financial-transaction-category");

const REFUND_TRANSACTION_STATUSES = new Set(["undo"]);
const PAYOUT_PENDING_TRANSACTION_STATUSES = new Set(["loading"]);

function normalizedStatus(value) {
  return String(value || "").trim().toLowerCase();
}
function summarizeStatusGroups(groups = []) {
  const statusSummary = [];
  let refundTransactionsCount = 0, refundGrossCents = 0, refundNetCents = 0, refundFeeCents = 0;
  let pendingTransactionsCount = 0, pendingGrossCents = 0, pendingNetCents = 0, pendingFeeCents = 0;
  let settledTransactionsCount = 0, settledGrossCents = 0, settledNetCents = 0, settledFeeCents = 0;
  for (const group of groups || []) {
    const status = normalizedStatus(group.transactionStatus);
    const count = Number(group?._count?._all || 0);
    const grossCents = (group.grossKnown ?? count) === count ? Number(group?._sum?.amountCents || 0) : null;
    const netCents = Number(group?._sum?.netCents || 0);
    const feeCents = Number(group?._sum?.feeCents || 0);
    statusSummary.push({ status: status || null, count, grossCents, netCents, feeCents });
    if (status === "done") {
      settledTransactionsCount += count; settledGrossCents = settledGrossCents === null || grossCents === null ? null : settledGrossCents + grossCents; settledNetCents += netCents; settledFeeCents += feeCents;
    }
    if (PAYOUT_PENDING_TRANSACTION_STATUSES.has(status)) {
      pendingTransactionsCount += count; pendingGrossCents = pendingGrossCents === null || grossCents === null ? null : pendingGrossCents + grossCents; pendingNetCents += netCents; pendingFeeCents += feeCents;
    }
    if (REFUND_TRANSACTION_STATUSES.has(status)) {
      refundTransactionsCount += count; refundGrossCents = refundGrossCents === null || grossCents === null ? null : refundGrossCents + grossCents; refundNetCents += netCents; refundFeeCents += feeCents;
    }
  }
  return {
    statusSummary: statusSummary.sort((a, b) => b.count - a.count || String(a.status || "").localeCompare(String(b.status || ""))),
    settledTransactionsCount, settledGrossCents, settledNetCents, settledFeeCents,
    pendingTransactionsCount, pendingGrossCents, pendingNetCents, pendingFeeCents,
    refundTransactionsCount, refundGrossCents, refundNetCents, refundFeeCents,
  };
}
const CHART_CATEGORY_MAP = Object.freeze({
  total: "TOTAL",
  subscribes: "SUBSCRIPTIONS",
  messages: "MESSAGES",
  tips: "TIPS",
  post: "POSTS",
  stream: "STREAMS",
});

function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function financialMode(job) { return (object(job?.params).collectionMode || object(job?.params).financialMode) === "catchup" ? "catchup" : "full"; }
function clean(value, max = 220) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
}
function participantText(value, max) {
  if (!validFanText(value)) return null;
  const text = value.trim();
  return text && text.length <= max ? text : null;
}
function strictDate(value) {
  return receipts.date(value);
}
function moneyCents(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return null;
  const cents = decimalUsdCents(value);
  return cents !== null && Math.abs(cents) <= 2_147_483_647 ? cents : null;
}
function sourceCents(value, raw) {
  if (value === undefined) return moneyCents(raw);
  if (value === null) return null;
  return typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 2_147_483_647 ? value : null;
}
function integer(value, fallback = 0, max = 100_000_000) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return Math.min(max, parsed);
}
function normalizeTransaction(row, index, page) {
  const source = object(row);
  const details = object(source.descriptionDetails || source.description_details);
  const user = object(source.user);
  const externalTransactionId = clean(source.externalTransactionId ?? source.id ?? source.transactionId ?? source.transaction_id, 220);
  const transactionType = clean(source.transactionType ?? details.type ?? source.type, 120);
  const occurredAt = strictDate(source.occurredAt ?? source.createdAt ?? source.created_at ?? source.date);
  const gross = sourceCents(source.amountCents, source.amount);
  const amountCents = gross !== null && gross >= 0 ? gross : null;
  const netCents = sourceCents(source.netCents, source.net);
  // OnlyFans transaction amounts are USD when the provider omits the code.
  // An explicit unsupported or malformed code is never a request to relabel.
  const currency = normalizeUsdCurrency(source.currency, { allowMissing: true });
  if (!externalTransactionId) return { rejected: true, reasonCode: "transaction_id_missing", page, ordinal: index };
  if (!transactionType) return { rejected: true, reasonCode: "transaction_type_missing", page, ordinal: index, externalTransactionId };
  if (!occurredAt) return { rejected: true, reasonCode: "occurred_at_invalid", page, ordinal: index, externalTransactionId, transactionType };
  if (netCents === null || netCents < 0) return { rejected: true, reasonCode: "net_invalid", page, ordinal: index, externalTransactionId, transactionType, occurredAt: occurredAt.toISOString() };
  if (!currency) return { rejected: true, reasonCode: typeof source.currency === "string" && /^[A-Z]{3}$/.test(source.currency.trim().toUpperCase()) ? "UNSUPPORTED_CURRENCY" : "currency_invalid", page, ordinal: index, externalTransactionId, transactionType, occurredAt: occurredAt.toISOString(), amountCents, currency: source.currency };
  const mapped = classification(transactionType);
  if (mapped.projectionStatus === "PROJECTED" && Math.max(amountCents ?? 0, netCents) <= 0) {
    mapped.projectionStatus = "STORED_ONLY";
    mapped.reasonCode = "nonpositive_transaction_not_projected";
  }
  const fanOnlyFansUserId = exactFanId(source.fanOnlyFansUserId ?? user.id ?? source.userId ?? source.user_id);
  return {
    rejected: false,
    page,
    ordinal: index,
    externalTransactionId,
    transactionType: transactionType.toLowerCase(),
    factType: mapped.factType,
    projectionStatus: mapped.projectionStatus,
    saleType: mapped.saleType,
    reasonCode: amountCents === null ? "GROSS_UNAVAILABLE" : mapped.reasonCode,
    fanOnlyFansUserId,
    fanUsername: participantText(source.fanUsername ?? user.username, 180),
    fanDisplayName: participantText(source.fanDisplayName ?? user.name ?? user.displayName, 255),
    fanAvatarUrl: participantText(source.fanAvatarUrl ?? user.avatar ?? user.avatarUrl ?? user.avatarThumbs?.c144 ?? user.avatarThumbs?.c50, 1200),
    amountCents,
    feeCents: sourceCents(source.feeCents, source.fee),
    netCents,
    taxCents: sourceCents(source.taxCents, source.taxAmount ?? source.tax_amount),
    vatCents: sourceCents(source.vatCents, source.vatAmount ?? source.vat_amount),
    mediaTaxCents: sourceCents(source.mediaTaxCents, source.mediaTaxAmount ?? source.media_tax_amount),
    currency,
    occurredAt,
    transactionStatus: clean(source.transactionStatus ?? source.status, 80),
  };
}

async function resolveFans(tx, job, rows, now) {
  // Verified history has an immutable server-issued observation window.
  // Live and legacy recovery publications cannot borrow their commit time.
  const started = job.sourceJobId === null ? null : observationStartForJob(job);
  return projectEventFanIdentities(tx, rows.filter(row => row.fanOnlyFansUserId).map(row => ({
    agencyId: job.agencyId,
    creatorId: job.creatorId,
    onlyFansUserId: row.fanOnlyFansUserId,
    username: row.fanUsername,
    platformDisplayName: row.fanDisplayName,
    avatarUrl: row.fanAvatarUrl,
    activityObservedAt: row.occurredAt,
    source: "FINANCIAL_TRANSACTION",
  })), started || now, { hintOnly: !started });
}

async function runInTransaction(db, callback) {
  return runDbTransaction(db, callback);
}

async function ingestFinancialTransactionsChunk({ db = prisma, job, deviceId, chunk }) {
  if (!job?.creatorId || !job?.agencyId || !job?.id) throw new Error("Financial transaction ingest requires creator job scope");
  const command = collectionCommand(job, COLLECTOR_TYPES.FINANCIAL);
  const scanRunId = clean(chunk?.scanRunId, 120);
  if (!scanRunId || scanRunId !== command.generation) throw new Error("Financial transaction chunk is missing server generation metadata");
  const page = integer(chunk?.pageNumber, 0, 1_000_000);
  if (page < 1) throw new Error("Financial transaction chunk has invalid pageNumber");
  const rawRows = Array.isArray(chunk?.transactions) ? chunk.transactions : [];
  if (rawRows.length > 100) throw new Error("Financial transaction page exceeds 100 rows");
  const normalized = rawRows.map((row, index) => {
    const normalizedRow = normalizeTransaction(row, index, page);
    if (!normalizedRow.rejected && (receipts.currentTraversal(job) || job.params.earningsLedgerVersion===1 || job.params.syncPolicyVersion===2 || job.params.moneyResolutionVersion===1)
      && (normalizedRow.netCents===null || normalizedRow.currency!=="USD" || !["done","loading","undo"].includes(normalizedRow.transactionStatus)))
      return {...normalizedRow,rejected:true,reasonCode:"EXACT_FINANCIAL_MONEY_REQUIRED"};
    if (!normalizedRow.rejected && receipts.enabled(job) && !receipts.withinWindow(job, chunk, normalizedRow))
      return { ...normalizedRow, rejected: true, reasonCode: "OUTSIDE_REQUESTED_FINANCIAL_WINDOW" };
    return normalizedRow;
  });
  const rejected = normalized.filter((row) => row.rejected);
  // A source page should not normally repeat a transaction id, but replayed or
  // corrected rows must never explode the creator-scoped unique key. Keep the
  // last source occurrence deterministically; the durable identity is the OF
  // transaction id, not the page ordinal.
  const acceptedByTransactionId = new Map();
  for (const row of normalized) {
    if (!row.rejected) acceptedByTransactionId.set(row.externalTransactionId, row);
  }
  const accepted = [...acceptedByTransactionId.values()];
  const processReceivedAt = new Date();
  let inserted = 0; let updated = 0; let unchanged = 0; let projected = 0; let storedOnly = 0;

  const transactionOutcome = await runInTransaction(db, async (tx) => {
    const generation = await acceptFinancialGeneration({ db: tx, job, deviceId });
    if (!generation.accepted && receipts.enabled(job)) throw Object.assign(new Error("FINANCIAL_GENERATION_SUPERSEDED"), { code: "FINANCIAL_GENERATION_SUPERSEDED", status: 409 });
    if (!generation.accepted) return { superseded: true, generation: generation.command.generation };
    const now = await dbAuthorityNow({ db: tx, fallbackNow: processReceivedAt });
    const receipt = receipts.enabled(job) ? await receipts.beforePage(tx, job, chunk) : null;
    if (receipt?.replay) return { receiptReplay: true, financialContinuation: receipt.financialContinuation };
    // Immutable receipts retain source observations, including a failed pass.
    // Canonical financial identities and business projections advance together
    // only from a verified publication page or an exact live observation.
    if (!receipt) throw new receipts.FinancialReceiptError("FINANCIAL_RECEIPT_PROTOCOL_REQUIRED");
    storedOnly += accepted.length;
    const financialContinuation = receipt ? await receipts.commitPage(tx, job, chunk, receipt, accepted, rejected.length, rejected) : null;
    return { superseded: false, authorityNow: now, financialContinuation, identityHintConflicts: 0 };
  });

  if (transactionOutcome?.receiptReplay) return { type: "financial_transactions_page", replay: true, financialContinuation: transactionOutcome.financialContinuation };
  if (transactionOutcome?.superseded) {
    return { type: "financial_transactions_page", scanRunId, page, superseded: true, received: rawRows.length, accepted: 0, rejected: 0, inserted: 0, updated: 0, unchanged: rawRows.length, projected: 0, storedOnly: 0, rejectedRows: [] };
  }


  return {
    type: "financial_transactions_page",
    ...(transactionOutcome.financialContinuation ? { financialContinuation: transactionOutcome.financialContinuation } : {}),
    scanRunId, page,
    received: rawRows.length,
    accepted: accepted.length,
    rejected: rejected.length,
    inserted, updated, unchanged, projected, storedOnly,
    identityHintConflicts: transactionOutcome.identityHintConflicts,
    rejectedRows: rejected.slice(0, 20).map((row) => ({ ordinal: row.ordinal, reasonCode: row.reasonCode, externalTransactionId: row.externalTransactionId || null, transactionType: row.transactionType || null })),
  };
}

async function ingestFinancialChartChunk({ db = prisma, job, deviceId, chunk }) {
  requireUsdCurrency(chunk?.currency, { allowMissing: true });
  const command = collectionCommand(job, COLLECTOR_TYPES.FINANCIAL);
  const category = CHART_CATEGORY_MAP[String(chunk?.category || "").trim().toLowerCase()];
  if (!category) throw new Error("Unsupported financial chart category");
  if (!receipts.enabled(job)) return { type: "financial_chart_total", category, superseded: true, protocolCurrent: false };
  if (chunk.scanRunId !== command.generation) throw new receipts.FinancialReceiptError("FINANCIAL_CHART_GENERATION_INVALID");
  const generation = await acceptFinancialGeneration({ db, job, deviceId });
  if (!generation.accepted) throw new receipts.FinancialReceiptError("FINANCIAL_GENERATION_SUPERSEDED");
  return { type: "financial_chart_total", category, ...await receipts.commitChart(db, job, chunk) };
}

function validateFinancialCompletion(job, result) {
  const payload = object(result);
  const command = collectionCommand(job, COLLECTOR_TYPES.FINANCIAL);
  const scanRunId = clean(payload.scanRunId, 120);
  if (!scanRunId || scanRunId !== command.generation) throw new Error("Financial transaction completion is missing server generation metadata");
  if (payload.scannerRejected !== undefined && (!Number.isSafeInteger(payload.scannerRejected) || payload.scannerRejected < 0 || payload.scannerRejected > 100_000_000)) throw new Error("Financial completion counters are invalid");
  return { payload, command, scanRunId };
}

async function completeFinancialTransactionsScan({ db = prisma, job, deviceId, result, publication = null }) {
  const { payload, command, scanRunId } = validateFinancialCompletion(job, result);
  const mode = command.mode;
  const receipt = await receipts.completionProof(db, job);
  if(require("./billing-financial-recovery-service").targeted(job)) {
    if(!receipt.complete)return {ok:false,complete:false,protocolCurrent:true,type:"billing_financial_recovery",
      traversalComplete:receipt.row?.cursor?.phase==="done",error:receipt.unavailableReason||"BILLING_FINANCIAL_PROOF_INCOMPLETE"};
    return require("./billing-financial-recovery-service").publish({db,job,receipt,now:await require("./db-time-authority-service").dbAuthorityNow({db})});
  }
  if (!receipt.protocolCurrent) return { ok: false, complete: false, protocolCurrent: false, type: "financial_transactions", error: "FINANCIAL_RECEIPT_PROTOCOL_REQUIRED" };
  const proof = receipt.row?.proof.windows[0];
  if (!proof) return { ok: false, complete: false, protocolCurrent: true, type: "financial_transactions", error: "FINANCIAL_RECEIPTS_MISSING" };
  const aggregate = { _sum: { amountCents: proof.grossCents, netCents: proof.netCents, feeCents: proof.feeCents } };
  const count = proof.count, statusGroups = Object.values(proof.statusGroups), storedOnly = proof.storedOnly;
  const chartTotal = proof.charts.total ? { ...proof.charts.total, sourceJobId: job.id, scanRunId } : null;
  const grossCents = (proof.grossKnown ?? proof.count) === proof.count ? Number(aggregate?._sum?.amountCents || 0) : null;
  const netCents = Number(aggregate?._sum?.netCents || 0);
  const feeCents = Number(aggregate?._sum?.feeCents || 0);
  const statusTotals = summarizeStatusGroups(statusGroups);
  const earningsTransactionsCount = Math.max(0, count - statusTotals.refundTransactionsCount);
  const earningsGrossCents = receipts.earningsTotals(proof).grossCents;
  const earningsNetCents = netCents - statusTotals.refundNetCents;
  const earningsFeeCents = feeCents - statusTotals.refundFeeCents;
  const sourceBoundaryReached = receipt.row.proof.windows.every(window => window.exhausted === true);
  const historyRead = receipts.historyRead(receipt.row);
  const traversalComplete = receipt.row.proof.traversalComplete ?? receipt.row.cursor.phase === "done";
  const scannerRejected = receipt.row.proof.windows.reduce((sum, window) => sum + window.rejected, 0);
  const chartReady = Boolean(chartTotal && chartTotal.sourceJobId === job.id && chartTotal.scanRunId === scanRunId);
  // Live OF evidence from multiple creators shows earnings/chart includes both
  // cleared (done) and payout-pending (loading) earnings, while status=undo is
  // a refunded/reversed transaction and is excluded from chart earnings.
  const comparison = receipts.earningsTotals(receipts.comparableTotals(proof));
  const countMatched = chartReady ? comparison.transactionsCount === Number(chartTotal.transactionsCount || 0) : false;
  const grossComparable = chartReady && comparison.grossCents !== null && chartTotal.grossCents !== null;
  const grossMatched = grossComparable ? comparison.grossCents === chartTotal.grossCents : null;
  const netMatched = chartReady ? comparison.netCents === Number(chartTotal.netCents || 0) : false;
  const frontierVerified = job.params.financialFrontierVersion === 2 && ["FRONTIER_PLUS_ONE", "FRONTIER_PLUS_TWO_AND_CHART"].includes(receipt.row.proof.kind);
  const legacyFrontier = frontierVerified && !receipts.currentTraversal(job);
  const complete = receipt.complete && traversalComplete && scannerRejected === 0 && (legacyFrontier || (chartReady && countMatched && grossMatched !== false && netMatched));
  const stateResult = await completeFinancialCollection({
    db, job, deviceId, complete, scanRunId,
    boundary: complete ? (frontierVerified ? receipt.row.proof.kind : "RECEIPT_VERIFIED_AVAILABLE_HISTORY") : null,
    rangeFrom: proof.oldestAt || receipt.row.windows[0].from,
    rangeTo: receipt.row.windows[0].to,
    receiptRun: receipt.row, historyRead, verification: receipt.row.proof.verification,
  });
  const authoritativeComplete = complete && stateResult?.applied !== false;
  if (authoritativeComplete) {
    const ledgerPublished = await require("./live-earnings-projection-service").publishScan(db,job,receipt.row);
    if (!ledgerPublished && (mode === "full" || frontierVerified || job.params?.moneyResolutionVersion === 1)) {
      // The collector state, recovery intent and publication share the caller's
      // root transaction. Incomplete publication must roll back all three.
      throw new receipts.FinancialReceiptError("EARNINGS_LEDGER_PUBLICATION_INCOMPLETE");
    }
    if (ledgerPublished) await require("./creator-entity-change-service").publishEntityChanges({ db, agencyId: job.agencyId, creatorId: job.creatorId,
      changes: ["HOME", "TEAM", "CAMPAIGN", "AUDIENCE", "TRAFFIC"].map(entityType => ({ entityType, entityId: job.creatorId,
        sourceIdentity: "FINANCIAL_PUBLICATION", sourceVersion: receipt.row.id, payload: { dataVersion: receipt.row.id, reason: "FINANCIAL_PUBLISHED" } })) });
  }
  const outcome = {
    // A completed traversal with a mismatch is a retained terminal outcome.
    // It must not re-enter the provider traversal through generic job retry.
    ok: authoritativeComplete,
    protocolCurrent: true,
    ...(receipt.unavailableReason ? { error: receipt.unavailableReason } : {}),
    windows: receipt.row.windows.map((window, index) => ({ ...window, ...receipt.row.proof.windows[index] })),
    type: "financial_transactions",
    mode,
    complete: authoritativeComplete,
    scanRunId,
    sourceBoundaryReached,
    historyRead,
    traversalComplete,
    verification: authoritativeComplete ? "VERIFIED" : receipt.unavailableReason ? "UNAVAILABLE" : receipt.row.proof.verification || "MISMATCH",
    published: authoritativeComplete,
    scannerRejected,
    transactionsCount: count,
    grossCents,
    netCents,
    feeCents,
    earningsTransactionsCount,
    earningsGrossCents,
    earningsNetCents,
    earningsFeeCents,
    settledTransactionsCount: statusTotals.settledTransactionsCount,
    settledGrossCents: statusTotals.settledGrossCents,
    settledNetCents: statusTotals.settledNetCents,
    settledFeeCents: statusTotals.settledFeeCents,
    pendingTransactionsCount: statusTotals.pendingTransactionsCount,
    pendingGrossCents: statusTotals.pendingGrossCents,
    pendingNetCents: statusTotals.pendingNetCents,
    pendingFeeCents: statusTotals.pendingFeeCents,
    refundTransactionsCount: statusTotals.refundTransactionsCount,
    refundGrossCents: statusTotals.refundGrossCents,
    refundNetCents: statusTotals.refundNetCents,
    refundFeeCents: statusTotals.refundFeeCents,
    statusSummary: statusTotals.statusSummary,
    storedOnly,
    reconciliation: {
      proofKind: frontierVerified ? receipt.row.proof.kind : "EXHAUSTED_WINDOW_AND_CHART",
      comparable: proof.comparable !== false, comparisonFrom: receipts.comparisonRange(receipt.row).from, comparisonTo: receipts.comparisonRange(receipt.row).to,
      observed: comparison,
      chartReady,
      countMatched,
      grossComparable, grossMatched,
      netMatched,
      chartCount: chartReady ? Number(chartTotal.transactionsCount || 0) : null,
      chartGrossCents: chartReady ? chartTotal.grossCents : null,
      chartNetCents: chartReady ? Number(chartTotal.netCents || 0) : null,
    },
    deviceId: deviceId || null,
    collectionStateId: stateResult?.state?.id || null,
    staleGeneration: stateResult?.stale === true,
  };
  if (receipt.currencySupported === false) {
    // A retained count is not monetary proof. Keep traversal diagnostics, but
    // do not expose historic foreign/compacted summaries as USD or as zero.
    const redactMoney = value => Array.isArray(value) ? value.map(redactMoney)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
        key.endsWith("Cents") ? null : redactMoney(child)])) : value;
    return { ...redactMoney(outcome), currency: null, monetaryUnavailableReason: receipt.unavailableReason,
      reconciliation: { ...redactMoney(outcome.reconciliation), comparable: false, chartReady: false,
        grossComparable: false, grossMatched: null, netMatched: null } };
  }
  return { ...outcome, currency: "USD", monetaryUnavailableReason: null };
}

async function ingestExactLiveTransaction({db,agencyId,creatorId,deviceId,money,observedAt,now}) {
  const row=normalizeTransaction({ ...money, externalTransactionId:money.transactionId, transactionStatus:money.status },0,1);
  if(row.rejected) throw Object.assign(new Error("LIVE_FINANCIAL_NORMALIZATION_FAILED"), { code: row.reasonCode, status: 422 });
  await lockCreatorFacts(db,agencyId,creatorId);
  const job={agencyId,creatorId,sourceJobId:null};
  const where={creatorId_externalTransactionId:{creatorId,externalTransactionId:row.externalTransactionId}};
  const previous=await db.creatorFinancialTransaction.findUnique({where});
  if(previous?.sourceUpdatedAt && +previous.sourceUpdatedAt>+observedAt)return;
  // Live and scan ingestion share the canonical fan authority. Resolve only
  // after the revision fence, so a delayed correction cannot refresh identity
  // observations that belong to an already superseded financial event.
  const participants=await resolveFans(db,job,[row],now);
  const changed=await require("./financial-canonical-publication-repository").publish({
    db,job,rows:[{...row,sourceUpdatedAt:observedAt}],existing:new Map(previous?[[row.externalTransactionId,previous]]:[]),
    participants,deviceId,observedAt,now,scanRunId:null,catchup:false,
  });
  for(const sourceType of ["SALE","TIP"])for(const sourceId of new Set(changed[sourceType]))
    await dispatchTeamMoneyReconciliationForCanonicalFact({db,agencyId,creatorId,sourceType:sourceType==="SALE"?"PPV":"TIP",sourceId,now});
  if(changed.SALE.length)await require("./creator-entity-change-service").publishCanonicalSales({db,agencyId,creatorId,saleIds:changed.SALE});
  if(changed.TIP.length)await require("./creator-entity-change-service").publishCanonicalFactInvalidations({db,agencyId,creatorId,model:"creatorTip",ids:changed.TIP});
}

// Called by the existing, bounded publication owner after the immutable run's
// verification succeeds. Each committed page is idempotent and newer live
// source revisions retain authority when an older history page is published.
async function publishVerifiedFinancialFactsPage({ db, job, facts, now }) {
  if (!facts.length) return;
  if (facts.some(fact => fact.value?.currency !== "USD")) throw Object.assign(new Error("UNSUPPORTED_CURRENCY"), { code: "UNSUPPORTED_CURRENCY", status: 422 });
  await lockCreatorFacts(db, job.agencyId, job.creatorId);
  const observedAt = observationStartForJob(job);
  const rows = facts.map((fact, index) => normalizeTransaction(fact.value, index, 1));
  if (rows.some(row => row.rejected)) throw new Error("FINANCIAL_PUBLICATION_FACT_INVALID");
  const existing = await db.creatorFinancialTransaction.findMany({ where: { creatorId: job.creatorId,
    externalTransactionId: { in: rows.map(row => row.externalTransactionId) } } });
  const byId = new Map(existing.map(row => [row.externalTransactionId, row]));
  const writable = rows.filter(row => !byId.get(row.externalTransactionId)?.sourceUpdatedAt
    || +byId.get(row.externalTransactionId).sourceUpdatedAt <= +observedAt);
  const participants = await resolveFans(db, job, writable, now);
  const deviceId = job.financialSourceDeviceId || job.claimedByDeviceId || null;
  const ids = await require("./financial-canonical-publication-repository").publish({ db, job, rows: writable, existing: byId,
    participants, deviceId, observedAt, now, scanRunId: collectionCommand(job, COLLECTOR_TYPES.FINANCIAL).generation,
    catchup: financialMode(job) === "catchup" });
  const saleIds = ids.SALE, tipIds = ids.TIP;
  if (saleIds.length) await require("./creator-entity-change-service").publishCanonicalSales({ db, agencyId: job.agencyId, creatorId: job.creatorId, saleIds });
  if (tipIds.length) await require("./creator-entity-change-service").publishCanonicalFactInvalidations({ db, agencyId: job.agencyId, creatorId: job.creatorId, model: "creatorTip", ids: tipIds });
}

async function withdrawVerifiedFinancialFactsPage({ db, job, transactionIds, observedAt, now }) {
  if (!transactionIds.length) return;
  if (transactionIds.length > 100) throw new Error("FINANCIAL_WITHDRAWAL_PAGE_TOO_LARGE");
  await lockCreatorFacts(db,job.agencyId,job.creatorId);
  // Retain receipt payloads and original canonical amounts for inspection.
  // Superseded is a membership withdrawal, not a fabricated refund.
  const rows=await db.$queryRawUnsafe(`UPDATE "CreatorFinancialTransaction" SET "transactionStatus"='superseded',
    "projectionStatus"='STORED_ONLY',"reasonCode"='VERIFIED_SNAPSHOT_ABSENT',"sourceUpdatedAt"=$4,"updatedAt"=$5
    WHERE "agencyId"=$1 AND "creatorId"=$2 AND "externalTransactionId"=ANY($3::text[])
      AND ("sourceUpdatedAt" IS NULL OR "sourceUpdatedAt"<=$4)
    RETURNING "externalTransactionId"`,job.agencyId,job.creatorId,transactionIds,observedAt,now);
  const ids=await require("./financial-canonical-publication-repository").supersede({db,job,observedAt,now,
    rows:rows.map(row=>({...row,factType:"OTHER",projectionStatus:"STORED_ONLY",sourceUpdatedAt:observedAt}))});
  if(ids.SALE.length)await require("./creator-entity-change-service").publishCanonicalSales({db,agencyId:job.agencyId,creatorId:job.creatorId,saleIds:ids.SALE});
  if(ids.TIP.length)await require("./creator-entity-change-service").publishCanonicalFactInvalidations({db,agencyId:job.agencyId,creatorId:job.creatorId,model:"creatorTip",ids:ids.TIP});
}

module.exports = {
  withdrawVerifiedFinancialFactsPage,
  publishVerifiedFinancialFactsPage,
  ingestExactLiveTransaction,
  resolveFans,
  normalizeTransaction,
  JOB_KEY,
  COLLECTOR_VERSION,
  SCHEMA_VERSION,
  ingestFinancialTransactionsChunk,
  ingestFinancialChartChunk,
  completeFinancialTransactionsScan,
  validateFinancialCompletion,
  recordFinancialCollectionFailure,
  summarizeStatusGroups,
  REFUND_TRANSACTION_STATUSES,
  PAYOUT_PENDING_TRANSACTION_STATUSES,
};
