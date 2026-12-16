"use strict";
const { configuration } = require("../../src/services/conversation-storage/databases");
const { schema, readCatalog, assertCatalog, installedVersion } = require("../../src/services/conversation-storage/schema-contract");
const { fail } = require("../../src/services/conversation-storage/common");
const { PrismaClient } = require("@prisma/client");
const { annotateFailure, reportFailure, preservePrimaryFailure } = require("./install-diagnostics");

async function inspect(db, domain) {
  return inspectSpec(db, schema(domain));
}
async function inspectSpec(db, spec) {
  const { domain, version } = spec;
  const catalog = await readCatalog(db);
  const hasReceiptTable = catalog.tables.some((row) => row.name === "conversation_schema_version");
  if (hasReceiptTable) {
    assertCatalog(spec.catalog, catalog, true);
    const rows = await db.$queryRawUnsafe('SELECT domain,version,checksum FROM "public"."conversation_schema_version"');
    if (rows.length) {
      const current = installedVersion(rows, catalog, spec);
      if (current === version) return { domain, version, fresh: false };
      // ADD COLUMN ... DEFAULT <constant> must be metadata only. No fallback
      // to a table rewrite on obsolete PostgreSQL releases.
      const [access] = await db.$queryRawUnsafe(`SELECT
        current_setting('server_version_num')::int >= 110000 AS compatible,
        current_setting('transaction_read_only')='off'
          AND has_table_privilege('public.conversation_schema_version','UPDATE')
          AND (SELECT bool_and(pg_has_role(c.relowner, 'USAGE')) FROM pg_class c
            JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
            AND c.relname IN ('dialog_archive_message','dialog_archive_day','dialog_archive_scope')) AS allowed`);
      if (!access.compatible) throw fail("DATABASE_SERVER_INCOMPATIBLE", 503);
      if (!access.allowed) throw fail("DATABASE_ACCESS_DENIED", 503);
      return { domain, version, fresh: false, upgradeFrom: current };
    }
  }
  if (catalog.tables.some((row) => row.name !== "conversation_schema_version")) {
    throw fail("EMPTY_CONVERSATION_DATABASE_REQUIRED", 503);
  }
  const access = (await db.$queryRawUnsafe(`SELECT has_schema_privilege(n.oid,'USAGE') AS usage,
    has_schema_privilege(n.oid,'CREATE') AS create,
    current_setting('transaction_read_only')='off' AS writable
    FROM pg_namespace n WHERE n.nspname='public'`))[0];
  if (!access) throw fail("CONVERSATION_PUBLIC_SCHEMA_REQUIRED", 503);
  if (!access.usage || !access.create || !access.writable) throw fail("DATABASE_ACCESS_DENIED", 503);
  if (hasReceiptTable && !(await db.$queryRawUnsafe(
    `SELECT has_table_privilege('public.conversation_schema_version','INSERT') AS allowed`
  ))[0].allowed) throw fail("DATABASE_ACCESS_DENIED", 503);
  return { domain, version, fresh: true };
}

async function install(db, domain) {
  try {
    const spec = schema(domain);
    return await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '3s'");
      await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(180001)");
      const installation = await inspectSpec(tx, spec);
      if (!installation.fresh && !installation.upgradeFrom) return installation;
      const sql = installation.fresh ? spec.source : spec.migration;
      for (const statement of sql.replace(/^\s*--.*$/gm, "").split(";").map((value) => value.trim()).filter(Boolean)) {
        await tx.$executeRawUnsafe(statement);
      }
      if (installation.fresh) {
        await tx.$executeRawUnsafe(
          'INSERT INTO "public"."conversation_schema_version"(domain,version,checksum) VALUES($1::text,$2::integer,$3::text)',
          domain, spec.version, spec.checksum
        );
      } else {
        const changed = await tx.$executeRawUnsafe(
          `UPDATE "public"."conversation_schema_version" SET version=$2::integer,checksum=$3::text
           WHERE domain=$1::text AND version=$4::integer AND checksum=ANY($5::text[])`,
          domain, spec.version, spec.checksum, installation.upgradeFrom, [...spec.previous.checksums]
        );
        if (changed !== 1) throw fail("CONVERSATION_MIGRATION_CHECKSUM_MISMATCH", 503);
      }
      // The receipt and DDL commit together. Verify both before releasing locks.
      const rows = await tx.$queryRawUnsafe('SELECT domain,version,checksum FROM "public"."conversation_schema_version"');
      if (installedVersion(rows, await readCatalog(tx), spec) !== spec.version) {
        throw fail("CONVERSATION_DATABASE_MIGRATION_REQUIRED", 503);
      }
      return installation;
    }, { timeout: 60000, maxWait: 10000 });
  } catch (error) {
    throw annotateFailure(error, { phase: "CONVERSATION_INSTALL", domain });
  }
}

async function inDomain(config, domain, phase, work) {
  let db, primary;
  try {
    db = new PrismaClient({ datasources: { db: { url: config[domain] } } });
    // Prisma 5 exposes stable initialization codes on explicit connect; lazy
    // first-query failures can omit errorCode and must not be parsed as text.
    await db.$connect();
    return await work(db);
  } catch (error) {
    primary = annotateFailure(error, { phase, domain });
    throw primary;
  } finally {
    if (db) try { await db.$disconnect(); } catch (cleanup) {
      const failure = preservePrimaryFailure(primary, cleanup, { phase: "DATABASE_DISCONNECT", domain });
      if (!primary) throw failure;
    }
  }
}

async function preflight({ config = configuration() } = {}) {
  const results = [];
  for (const domain of ["dialogs", "crm"]) {
    results.push(await inDomain(config, domain, "CONVERSATION_PREFLIGHT", (db) => inspect(db, domain)));
  }
  return results;
}

async function main({ onDomainComplete } = {}) {
  let config;
  try { config = configuration(); }
  catch (error) { throw annotateFailure(error, { phase: "CONFIGURATION", domain: "conversation" }); }
  for (const domain of ["dialogs", "crm"]) {
    await inDomain(config, domain, "CONVERSATION_INSTALL", async (db) => {
      const result = await install(db, domain);
      onDomainComplete?.(domain);
      console.log(`${domain}: schema ${result.version} ${result.fresh ? "installed" : result.upgradeFrom ? "upgraded" : "verified"}`);
    });
  }
}
if (require.main === module) main().catch((error) => { reportFailure(error); process.exitCode = 1; });
module.exports = { inspect, preflight, install, main };
