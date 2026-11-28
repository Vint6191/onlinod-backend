"use strict";

// Disposable native PostgreSQL for Customs proofs. Every process is a child of
// this runner, so the database and tests share the same local network namespace.
// This helper never discovers or uses an application DATABASE_URL.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { createRequire } = require("node:module");
const { PrismaClient } = require("@prisma/client");

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve(output);
      else reject(Object.assign(new Error(`Local fixture process failed (${code ?? signal}): ${output}`), { code: "CUSTOM_NATIVE_FIXTURE_PROCESS_FAILED" }));
    });
  });
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function createNativeCustomRuntime({ runtimePath } = {}) {
  if (!runtimePath) throw new Error("ONLINOD_SQL_PROOF_RUNTIME_REQUIRED");
  const root = path.resolve(__dirname, "../..");
  const runtimeLoad = createRequire(path.resolve(runtimePath, "package.json"));
  const binaryEntry = runtimeLoad.resolve(`@embedded-postgres/${process.platform}-${process.arch}`);
  const binaryRoot = path.resolve(path.dirname(binaryEntry), "../native/bin");
  const executable = name => path.join(binaryRoot, `${name}${process.platform === "win32" ? ".exe" : ""}`);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nod-customs220-postgres-"));
  const data = path.join(directory, "data");
  const port = await unusedPort();
  const database = "onlinod_test_customs220";
  const baseUrl = `postgresql://nod_customs220@127.0.0.1:${port}/postgres?connection_limit=1`;
  const url = `postgresql://nod_customs220@127.0.0.1:${port}/${database}?connection_limit=10&pool_timeout=20`;
  let postgres, postgresExit, exited = false, db, bootstrap, serverLog = "", installLog = "";
  async function close() {
    let failure;
    for (const client of [db, bootstrap]) {
      if (!client) continue;
      try { await client.$disconnect(); } catch (error) { failure ||= error; }
    }
    if (postgres && !exited) {
      postgres.kill("SIGTERM");
      const timer = setTimeout(() => { if (!exited) postgres.kill("SIGKILL"); }, 10_000);
      await postgresExit;
      clearTimeout(timer);
    }
    fs.rmSync(directory, { recursive: true, force: true });
    if (failure) throw failure;
  }
  try {
    await run(executable("initdb"), ["-D", data, "-U", "nod_customs220", "-A", "trust", "--no-locale", "-E", "UTF8"]);
    postgres = spawn(executable("postgres"), ["-D", data, "-h", "127.0.0.1", "-p", String(port), "-c", "unix_socket_directories=", "-c", "shared_buffers=32MB", "-F"], { stdio: ["ignore", "pipe", "pipe"] });
    postgres.stdout.on("data", chunk => { serverLog += chunk; });
    postgres.stderr.on("data", chunk => { serverLog += chunk; });
    postgresExit = new Promise((resolve, reject) => {
      postgres.once("error", error => { exited = true; reject(error); });
      postgres.once("exit", (code, signal) => { exited = true; resolve({ code, signal }); });
    });
    // Observe startup errors immediately; retain the exit promise for cleanup.
    postgresExit.catch(() => {});
    const deadline = Date.now() + 30_000;
    while (!serverLog.includes("database system is ready to accept connections")) {
      if (exited || Date.now() >= deadline) throw new Error(`Native PostgreSQL did not become ready: ${serverLog}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    bootstrap = new PrismaClient({ datasources: { db: { url: baseUrl } } });
    await bootstrap.$executeRawUnsafe(`CREATE DATABASE ${database}`);
    await bootstrap.$disconnect();
    bootstrap = null;
    const env = { ...process.env, DATABASE_URL: url, DIRECT_URL: url };
    delete env.SHADOW_DATABASE_URL;
    // Exercise the actual installer, including online indexes and schema checks.
    installLog = await run(process.execPath, [path.join(root, "scripts/database/install-current.js")], { cwd: root, env });
    const queries = [];
    db = new PrismaClient({ datasources: { db: { url } }, log: [{ emit: "event", level: "query" }] });
    db.$on("query", event => queries.push({ query: event.query, duration: event.duration }));
    const [version] = await db.$queryRawUnsafe("SELECT version() AS version");
    await require("../../src/services/database-contract-service").assertDatabaseContract(db);
    return { db, url, root, queries, native: true, version: version.version, installLog,
      migrations: require("../../src/services/database-migration-chain").migrations.map(item => item.migration),
      async waitForIdle() {}, close };
  } catch (error) {
    try { await close(); } catch (cleanupError) { error.cleanupError = cleanupError; }
    throw error;
  }
}

module.exports = { createNativeCustomRuntime };
