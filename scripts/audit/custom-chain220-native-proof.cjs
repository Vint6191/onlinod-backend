"use strict";

// Run with Node 22 and ONLINOD_SQL_PROOF_RUNTIME pointing at a separate npm
// installation containing @embedded-postgres/<platform>-<arch>. The disposable
// PostgreSQL instance, current production installer and proofs share a process
// tree. No application database URL is used.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createNativeCustomRuntime } = require("../test-support/custom-chain220-native-runtime.cjs");

async function main() {
  const runtimePath = process.env.ONLINOD_SQL_PROOF_RUNTIME;
  if (!runtimePath) throw new Error("ONLINOD_SQL_PROOF_RUNTIME_REQUIRED");
  const output = path.resolve(process.env.ONLINOD_SQL_PROOF_OUTPUT || fs.mkdtempSync(path.join(os.tmpdir(), "nod-customs220-proof-")));
  fs.mkdirSync(output, { recursive: true });
  const report = { ok: false, nativePostgres: true, node: process.version, productionAccessed: false, externalProviders: false };
  const f = await createNativeCustomRuntime({ runtimePath });
  const keys = ["DATABASE_URL", "DIRECT_URL", "ONLINOD_NATIVE_TEST_DATABASE_URL"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) process.env[key] = f.url;
  try {
    report.postgresVersion = f.version;
    report.migrations = f.migrations;
    report.commands = await require("./custom-order-commands220-proof.cjs").runCustomOrderCommandsProof({ db: f.db });
    report.delivery = await require("./custom-delivery-recovery220-proof.cjs").runCustomDeliveryRecoveryProof({ db: f.db, nativePostgres: true });
    report.databaseContract = await require("../../src/services/database-contract-service").readDatabaseContract(f.db);
    if (!report.databaseContract.ready) throw new Error("CUSTOM_CHAIN_DATABASE_CONTRACT_CHANGED");
    report.ok = report.commands.ok && report.delivery.ok;
    console.log(JSON.stringify({ ok: report.ok, commandChecks: report.commands.checks.length, deliveryChecks: report.delivery.checks.length, nativePostgres: true }));
  } catch (error) {
    report.error = { code: error.code || null, message: error.message, checks: error.proofResult || null };
    throw error;
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fs.writeFileSync(path.join(output, "custom-chain220-native.json"), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(output, "custom-chain220-install.log"), f.installLog);
    await f.close();
  }
  return report;
}

module.exports = { main };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
