"use strict";
const { deriveJobPhase } = require("./job-phase");
const { digest } = require("./team-command-contract");

const stamp = value => value == null ? null : new Date(value).toISOString();
const count = value => Number.isSafeInteger(value) && value >= 0;
const deadline = values => values.filter(Boolean).sort()[0] || null;
const code = value => /^[a-zA-Z_0-9]{1,80}$/.test(value || "") ? value : null;

// Historic SFS rows called their claimed state RUNNING. They carry the
// same lease, and cannot attest current execution solely by that marker.
function discoveryPhase(job, now) {
  return deriveJobPhase(job.status === "RUNNING" ? { ...job, status:"CLAIMED" } : job, now);
}

// The command has a set of distinct jobs. A fresh dispatch and a prior
// reservation for a subset of its targets never become one execution run.
function discoveryPart(job, now) {
  const phase = discoveryPhase(job, now);
  return {
    id: job.id, runId: job.params?.discoveryRunId || null,
    batchIndex: job.params?.batchIndex ?? 0, batchSize: job.params?.fans?.length ?? null,
    status: job.status, phase: phase.status, reason: phase.reason, retryAt: phase.retryAt,
    delayed: job.status === "SCHEDULED" && new Date(job.nextRunAt) > now,
  };
}

function dispatchSummary(jobs, existingJobs, deferredCount, retryAt) {
  const delayed = [...jobs, ...existingJobs].filter(item => item.delayed);
  return { created: jobs.length > 0, createdCount: jobs.length, existingCount: existingJobs.length,
    delayedJobCount: delayed.length, delayedUntil: deadline(delayed.map(item => item.retryAt)),
    expiredJobCount: existingJobs.filter(item => item.reason === "lease_expired").length,
    deferredCount, retryAt: stamp(retryAt) };
}

function confirmedDiscovery(job, sfs) {
  const raw = job.result?.coverage;
  // Historic SFS executors stored only profile counts. As in legacyExpiry,
  // these can prove a complete old directory; a bare DONE cannot.
  const profiles = job.result?.discovered;
  if (!raw && sfs && job.status === "DONE" && job.completedAt && !job.params?.sfsDirectoryId &&
      Number.isFinite(job.params?.wallScanPosts) && count(profiles) && profiles <= 500 &&
      job.result?.resolved === profiles) {
    return { total:profiles, confirmed:profiles, partial:0, failed:0, retryAt:null, reason:null };
  }
  if (!raw || !["PARTIAL", "DONE", "FAILED"].includes(job.status) ||
      ![raw.total, raw.confirmed, raw.partial, raw.failed].every(count) ||
      raw.total !== raw.confirmed + raw.partial + raw.failed) return null;
  return {
    total: raw.total, confirmed: raw.confirmed, partial: raw.partial, failed: raw.failed,
    retryAt: raw.retryAt && Number.isFinite(Date.parse(raw.retryAt)) ? stamp(raw.retryAt) : null,
    reason: code(raw.reason),
  };
}

const activeOrder = ["RUNNING","PUBLISHING","WAITING","QUEUED","PAUSED"];
function runView(latest, rows, sfs, now) {
  const { discoveryRunId: runId, snapshotRunId, batchCount } = latest.params || {};
  // One SFS resumption is a new dispatch. sfsDirectoryId alone spans several
  // dispatches. Historic rows with no run identifier cannot prove a full batch.
  const declared = sfs ? 1 : batchCount ?? 1;
  const total = count(declared) && declared <= 500 ? declared : 0;
  const ordinals = new Set();
  const parts = { total, done:0, missing:0, failed:0, cancelled:0, partial:0, pending:0, unknown:0,
    expired:0, running:0, queued:0, waiting:0, paused:0, publishing:0 };
  const sameRun = rows.filter(job => job.id === latest.id || (runId &&
    job.params?.discoveryRunId === runId && job.params?.snapshotRunId === snapshotRunId));
  const legacyParts = !sfs && total > 1 && sameRun.every(j => j.params?.batchIndex == null);
  let invalid = !total || !sameRun.some(j => j.id === latest.id);
  let duplicate = false;
  const members = sameRun.map(job => {
    const idx = sfs ? 0 : job.params?.batchIndex ?? (total === 1 ? 0 : null);
    const seen = ordinals.has(idx);
    if (seen) duplicate = true;
    if ((!sfs && (job.params?.batchCount ?? 1) !== total) || !Number.isSafeInteger(idx) ||
        idx < 0 || idx >= total || seen) invalid = true;
    else ordinals.add(idx);
    const phase = discoveryPhase(job, now);
    const coverage = confirmedDiscovery(job, sfs);
    const state = phase.status !== "DONE" ? phase.status : !coverage ? "UNKNOWN"
      : coverage.confirmed !== coverage.total ? "PARTIAL" : "DONE";
    if (state === "DONE") parts.done++;
    else if (state === "CANCELLED") parts.cancelled++;
    else if (state === "FAILED") parts.failed++;
    else if (state === "PARTIAL") parts.partial++;
    else if (activeOrder.includes(state)) {
      parts.pending++;
      parts[state.toLowerCase()]++;
      if (phase.leaseExpired) parts.expired++;
    } else parts.unknown++;
    return { id:job.id, batchIndex:idx, batchCount:job.params?.batchCount ?? null,
      raw:job.status, state, reason:phase.reason, retryAt:phase.retryAt, coverage,
      updatedAt:stamp(job.updatedAt), nextRunAt:stamp(job.nextRunAt),
      leaseUntil:stamp(job.leaseUntil), leaseRevision:job.leaseRevision ?? null,
      completedAt:stamp(job.completedAt) };
  }).sort((a,b) => a.id.localeCompare(b.id));
  parts.missing = Math.max(0, total - ordinals.size);
  const confirmed = duplicate ? [] : members.map(row => row.coverage).filter(Boolean);
  const sum = key => confirmed.reduce((n,row) => n + row[key], 0);
  const coverage = confirmed.length ? {
    confirmed:sum("confirmed"), total:sum("total"), failed:sum("failed"), partial:sum("partial"),
    reason:confirmed.find(row => row.reason)?.reason || null, retryAt:deadline(confirmed.map(row => row.retryAt)),
  } : null;
  const active = activeOrder.map(key => members.find(m => m.state === key)).find(Boolean);
  let phase, reason;
  if (invalid || parts.missing) {
    phase = "UNKNOWN"; reason = "discovery_missing_parts";
  } else if (active) {
    phase = active.state; reason = active.reason;
  } else if (parts.unknown) {
    phase = "UNKNOWN"; reason = "discovery_unknown";
  } else if (parts.done === total) {
    phase = "DONE"; reason = null;
  } else if (parts.partial || parts.done || coverage?.confirmed || coverage?.partial) {
    phase = "PARTIAL"; reason = "discovery_partial";
  } else if (parts.cancelled === total) {
    phase = "CANCELLED"; reason = "cancelled";
  } else {
    phase = "FAILED"; reason = coverage?.reason || members.find(m => m.reason)?.reason || "discovery_read_failed";
  }
  const selected = members.find(member => member.id === latest.id);
  const finished = members.map(m => m.completedAt).filter(Boolean).sort();
  const updatedAt = members.map(m => m.updatedAt).filter(Boolean).sort().at(-1) || stamp(latest.updatedAt);
  return { id:latest.id, jobKey:latest.jobKey, runId:runId || null, createdAt:latest.createdAt,
    updatedAt, completedAt: !parts.pending && !invalid && !parts.missing && finished.length === total ? finished.at(-1) : null,
    // Old clients read an individual nonterminal status if an older dispatch
    // has no part ordinals. The group phase cannot assert a completed search.
    status:legacyParts && activeOrder.includes(selected?.state) ? latest.status : phase,
    selectedPart:phase === "UNKNOWN" && selected ?
      { phase:selected.state, reason:selected.reason, retryAt:selected.retryAt } : null,
    phase, reason, retryAt:active?.retryAt || coverage?.retryAt || null,
    progress:null, lastError:null, parts, coverage,
    runRevision:digest([runId || null, snapshotRunId || null, total, members]) };
}
module.exports = { discoveryPart, dispatchSummary, runView };
