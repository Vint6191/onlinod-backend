'use strict';

// Operator command only. No scheduling, server startup hook or provider calls.
const { parseArgs } = require('node:util');
const { inspectCustomPriceProjection, repairCustomPriceProjection } = require('../src/services/custom-price-projection-service');

async function runBackfill({ db, apply = false, batchSize = 50, agencyId = null }) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 250) throw Error('Expected --batch-size 1..250');
  if (agencyId !== null && !agencyId.trim()) throw Error('Empty --agency');
  const summary = { mode: apply ? 'apply' : 'dry-run', batches: 0, scanned: 0, mismatched: 0,
    eligible: 0, repaired: 0, updatedAssets: 0, skipped: {} };
  let after = null;
  for (;;) {
    // One approved submission per order (partial unique index). A stable ID keyset
    // is independent of the prices changed by earlier batches. Only read snapshots
    // here, never hold locks over an entire page.
    const page = await db.customContentSubmission.findMany({
      where: {
        ...(after !== null ? { id: { gt: after } } : {}), ...(agencyId !== null ? { agencyId } : {}),
        pipelineDisposition: 'ACTIVE', reviewStatus: 'APPROVED', reviewedAt: { not: null },
        customOrder: { is: { type: 'CONTENT', status: 'PENDING', fanDeliveredAt: null } },
      },
      select: { id: true, agencyId: true, customOrder: { select: { priceCents: true } },
        contentLibraryAssets: { where: { source: 'CUSTOM' }, select: { customFullPriceCents: true } } },
      orderBy: { id: 'asc' }, take: batchSize,
    });
    if (!page.length) break;
    summary.batches++;
    summary.scanned += page.length;
    for (const row of page) {
      if (!row.customOrder || !row.contentLibraryAssets.some(asset => asset.customFullPriceCents !== row.customOrder.priceCents)) continue;
      summary.mismatched++;
      const args = { db, agencyId: row.agencyId, submissionId: row.id };
      // Apply rechecks ownership, current price, send state and Vault proof under
      // the live locks. A previous dry run never confers permission to update.
      const result = apply ? await repairCustomPriceProjection(args) : await inspectCustomPriceProjection(args);
      if (result.eligible) summary.eligible++;
      else summary.skipped[result.reason] = (summary.skipped[result.reason] || 0) + 1;
      if (result.changed > 0) {
        summary.repaired++;
        summary.updatedAssets += result.changed;
      }
    }
    after = page[page.length - 1].id;
    if (page.length < batchSize) break;
  }
  return summary;
}

async function main() {
  const { values } = parseArgs({ options: {
    'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, agency: { type: 'string' }, 'batch-size': { type: 'string' },
  } });
  if (values.apply && values['dry-run']) throw Error('Specify only one of --dry-run and --apply');
  const db = require('../src/prisma');
  try {
    const result = await runBackfill({ db, apply: values.apply === true, agencyId: values.agency?.trim() ?? null,
      batchSize: Number(values['batch-size'] ?? 50) });
    console.log(JSON.stringify(result));
  } finally { await db.$disconnect(); }
}

if (require.main === module) main().catch(error => {
  console.error('Custom price repair stopped.', error.code || error.name, 'Check database availability and arguments, then rerun.');
  process.exitCode = 1;
});
module.exports = { runBackfill };
