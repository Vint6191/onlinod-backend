"use strict";

// NOD274_DIALOGS_TEST_DATABASE_URL must identify a local, disposable PostgreSQL
// cluster with CREATEDB. Only test-owned databases are changed or removed.
const assert = require("node:assert/strict");
const test = require("node:test");
const { randomUUID, createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { URL } = require("node:url");
const { PrismaClient } = require("@prisma/client");
const { inspect, install } = require("../../../scripts/database/install-conversation-stores");
const { verify } = require("./schema-contract");
const testUrl = process.env.NOD274_DIALOGS_TEST_DATABASE_URL;
const client = url => new PrismaClient({ datasources: { db: { url } } });

function localTest(name, fn) {
  test(name, { skip: !testUrl && "Requires NOD274_DIALOGS_TEST_DATABASE_URL" }, async () => {
    const url = new URL(testUrl);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    assert.ok([...url.searchParams.keys()].every(key => key === "schema" && url.searchParams.get(key) === "public"));
    const admin = client(url.href);
    const name = "nod274_" + randomUUID().replaceAll("-", "");
    try {
      await admin.$executeRawUnsafe("CREATE DATABASE " + name);
      url.pathname = "/" + name;
      const db = client(url.href);
      try { await fn(db); }
      finally {
        await db.$disconnect();
        await admin.$executeRawUnsafe("DROP DATABASE " + name);
      }
    } finally { await admin.$disconnect(); }
  });
}

async function legacy(db, crlf = false) {
  const source = readFileSync(join(__dirname, "sql", "dialogs-v1.sql"), "utf8").replace(/\r\n/g, "\n");
  for (const sql of source.replace(/^\s*--.*$/gm, "").split(";")) if (sql.trim()) await db.$executeRawUnsafe(sql);
  const checksum = createHash("sha256").update(crlf ? source.replace(/\n/g, "\r\n") : source).digest("hex");
  await db.$executeRawUnsafe("INSERT INTO conversation_schema_version VALUES('dialogs',1,$1::text)", checksum);
  await db.$executeRawUnsafe("INSERT INTO dialog_archive_scope(scope_id,agency_id,platform,platform_creator_id,epoch) VALUES('s','a','onlyfans','12','e')");
  await db.$executeRawUnsafe("INSERT INTO dialog_archive_thread(scope_id,dialog_id,platform_fan_id) VALUES('s','1','1')");
  await db.$executeRawUnsafe(`INSERT INTO dialog_archive_message(
    scope_id,dialog_id,message_id,platform_creator_id,platform_fan_id,platform_author_id,
    created_at,sender,price_cents,data,content_hash,storage_bytes,revision)
    VALUES('s','1','2','12','1','12',now(),'creator',0,'{"price":0}','h',1234,5),
      ('s','1','3','12','1','12',now(),'creator',350,'{"price":3.5}','h',1234,6)`);
  await db.$executeRawUnsafe("INSERT INTO dialog_archive_day(scope_id,day,dialog_id,purchased_cents) VALUES('s',current_date,'1',350)");
  return checksum;
}

async function snapshot(db) {
  return db.$queryRawUnsafe(`SELECT m.message_id,m.price_cents,m.data,d.purchased_cents,
    m.xmin::text AS mx,d.xmin::text AS dx,s.xmin::text AS sx,
    pg_relation_filenode(m.tableoid)::text AS mf,pg_relation_filenode(d.tableoid)::text AS df,
    pg_relation_filenode(s.tableoid)::text AS sf FROM dialog_archive_message m
    JOIN dialog_archive_day d USING(scope_id,dialog_id)
    JOIN dialog_archive_scope s USING(scope_id) ORDER BY m.message_id`);
}
const receipt = db => db.$queryRawUnsafe("SELECT version,checksum FROM conversation_schema_version");

localTest("DM-01 populated v1 → v2 keeps row versions, files, legacy zero and purchased cents", async db => {
  const checksum = await legacy(db, true);
  const before = await snapshot(db);
  assert.equal(before.length, 2);
  const plan = await inspect(db, "dialogs");
  assert.deepEqual(await receipt(db), [{version: 1, checksum}]);
  assert.equal(plan.version, 2);
  assert.equal(plan.upgradeFrom, 1);
  await assert.rejects(verify(db, "dialogs"), {code: "CONVERSATION_DATABASE_MIGRATION_REQUIRED"});
  await install(db, "dialogs");
  assert.deepEqual(await snapshot(db), before);
  assert.deepEqual(await verify(db, "dialogs"), {ready: true, version: 2, domain: "dialogs"});
  const applied = await receipt(db);
  assert.equal(applied[0].version, 2);
  assert.notEqual(applied[0].checksum, checksum);
  assert.equal((await install(db, "dialogs")).fresh, false);
  assert.deepEqual(await receipt(db), applied);
  const [day] = await db.$queryRawUnsafe("SELECT unknown_count FROM dialog_archive_day");
  assert.equal(day.unknown_count, 0n);
  await db.$executeRawUnsafe(`UPDATE dialog_archive_message SET price_cents=NULL,data='{"price":null}'::jsonb WHERE message_id='2'`);
  const [unknown] = await snapshot(db);
  assert.equal(unknown.price_cents, null);
  assert.equal(unknown.data.price, null);
  await assert.rejects(db.$executeRawUnsafe("UPDATE dialog_archive_message SET price_cents=-1 WHERE message_id='2'"), err => err.meta?.code === "23514");
});

localTest("DM-01 fresh Dialogs v2 and strict drift rejection", async db => {
  const result = await install(db, "dialogs");
  assert.equal(result.version, 2);
  assert.equal(result.fresh, true);
  assert.equal((await verify(db, "dialogs")).version, 2);
  await db.$executeRawUnsafe("ALTER TABLE dialog_archive_message ALTER COLUMN price_cents SET NOT NULL");
  await assert.rejects(install(db, "dialogs"), {code: "CONVERSATION_DATABASE_CONTRACT_REQUIRED"});
  await assert.rejects(verify(db, "dialogs"), {code: "CONVERSATION_DATABASE_CONTRACT_REQUIRED"});
});

localTest("DM-01 wrong v1 checksum or catalog cannot be adopted, failed receipt rolls back DDL", async db => {
  const checksum = await legacy(db);
  await db.$executeRawUnsafe("UPDATE conversation_schema_version SET checksum='unknown'");
  await assert.rejects(install(db, "dialogs"), {code: "CONVERSATION_MIGRATION_CHECKSUM_MISMATCH"});
  await db.$executeRawUnsafe("UPDATE conversation_schema_version SET checksum=$1::text", checksum);
  await db.$executeRawUnsafe("ALTER TABLE dialog_archive_day ADD COLUMN unexpected integer");
  await assert.rejects(install(db, "dialogs"), {code: "CONVERSATION_DATABASE_CONTRACT_REQUIRED"});
  await db.$executeRawUnsafe("ALTER TABLE dialog_archive_day DROP COLUMN unexpected");
  const broken = { $transaction: (fn, options) => db.$transaction(tx => fn(new Proxy(tx, {
    get(target, key) {
      if (key === "$executeRawUnsafe") return async (sql, ...args) => {
        if (/UPDATE .*conversation_schema_version/i.test(sql)) throw new Error("injected before receipt");
        return target.$executeRawUnsafe(sql, ...args);
      };
      return target[key];
    }
  })), options) };
  await assert.rejects(install(broken, "dialogs"), /injected before receipt/);
  assert.deepEqual(await receipt(db), [{version: 1, checksum}]);
  assert.equal((await inspect(db, "dialogs")).upgradeFrom, 1);
  assert.equal((await install(db, "dialogs")).version, 2);
});

localTest("DM-01 contended migration fails with a bounded lock timeout, then competing retries converge", async db => {
  const checksum = await legacy(db);
  const before = await snapshot(db);
  // Holding just the day lock makes the second ALTER wait after the first.
  // Neither resulting DDL nor the receipt may become visible on timeout.
  await db.$transaction(async tx => {
    await tx.$executeRawUnsafe("LOCK TABLE dialog_archive_day IN ACCESS SHARE MODE");
    await assert.rejects(install(db, "dialogs"), err => err.meta?.code === "55P03");
  }, {timeout: 15000});
  assert.deepEqual(await receipt(db), [{version: 1, checksum}]);
  assert.equal((await inspect(db, "dialogs")).upgradeFrom, 1);
  const plans = await Promise.all([install(db, "dialogs"), install(db, "dialogs")]);
  assert.equal(plans.filter(plan => plan.upgradeFrom === 1).length, 1);
  assert.equal((await verify(db, "dialogs")).version, 2);
  assert.deepEqual(await snapshot(db), before);
});

localTest("DM-01 separate CRM stays at v1", async db => {
  assert.equal((await install(db, "crm")).version, 1);
  assert.equal((await verify(db, "crm")).version, 1);
  await assert.rejects(install(db, "dialogs"), {code: "CONVERSATION_DATABASES_MUST_BE_SEPARATE"});
});

for (const domain of ["dialogs", "crm"]) {
  localTest("DM-01 PostgreSQL validates all " + domain + " raw writes with textual binds", async db => {
    await install(db, domain);
    const { checkWrites } = require("../../../scripts/audit/nod274-conversation-writes.cjs");
    const count = await checkWrites(db, domain);
    assert.ok(count > 0);
  });
}
