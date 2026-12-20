"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { URL } = require("node:url");
const { join } = require("node:path");
const { DialogRepository } = require("./dialog-repository");
const { DialogChanges } = require("./dialog-changes");
const c = require("./common");

const url = process.env.NOD274_TEST_DATABASE_URL;
test(
  "DM-01 DM-02 DM-03 DM-05 MU-01 MU-03 MU-04 MU-05 / PostgreSQL Dialogs + Prisma",
  { skip: !url && "set NOD274_TEST_DATABASE_URL to a disposable local PostgreSQL database" },
  async (t) => {
    const { PrismaClient } = require("@prisma/client");
    const u = new URL(url);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
    const ns = "dialogs274_" + c.randomUUID().replaceAll("-", "");
    u.searchParams.set("schema", ns);
    const db = new PrismaClient({ datasourceUrl: u.href });
    const dbB = new PrismaClient({ datasourceUrl: u.href });
    await c.exec(db, "CREATE SCHEMA " + ns);
    t.after(async () => {
      await dbB.$disconnect();
      try {
        await c.exec(db, "DROP SCHEMA " + ns + " CASCADE");
      } finally {
        await db.$disconnect();
      }
    });
    for (const file of ["dialogs-v1.sql", "dialogs-v2.sql"]) {
      const path = join(__dirname, "sql", file);
      if (!fs.existsSync(path)) continue; // Also run against an unmodified v1 checkout.
      for (const sql of fs
        .readFileSync(path, "utf8")
        .replace(/public\.dialog_archive_/g, "dialog_archive_")
        .replace(/--.*$/gm, "")
        .split(";"))
        if (sql.trim()) await c.exec(db, sql);
    }
    const repo = new DialogRepository(db),
      repoB = new DialogRepository(dbB);
    const ctx = {
      scopeId: c.scopeId("a", "1"),
      agencyId: "a",
      creatorId: "model1",
      platformCreatorId: "1",
      deviceId: "pc1",
    };
    const pcB = { ...ctx, deviceId: "pc2" };
    const changes = new DialogChanges(repo, db),
      other = new DialogChanges(repoB, dbB);
    const scope = await repo.scope(ctx);
    await c.exec(db, "UPDATE dialog_archive_scope SET collection_from='2020-01-01'");
    const timestamp = "2026-12-14T11:00:00Z";
    const msg = (dialogId, extra = {}) => ({
      dialogId,
      creatorId: ctx.creatorId,
      sender: "creator",
      text: "chat",
      messageId: "18",
      mediaIds: ["30", "31", "32"],
      createdAt: timestamp,
      price: 3.5,
      opened: 0,
      ...extra,
    });
    const put = (dialogId, extra, b = false) =>
      (b ? repoB : repo).commitScanPage(
        b ? pcB : ctx,
        { dialogId, messages: [msg(dialogId, extra)], statePatch: {} },
        c.newCommandId()
      );
    const read = (dialogId) =>
      c.one(db, "SELECT * FROM dialog_archive_message WHERE dialog_id=$1 AND message_id='18'", dialogId);
    const day = (dialogId) => c.one(db, "SELECT * FROM dialog_archive_day WHERE dialog_id=$1", dialogId);
    const event = (dialogId) => ({
      dialogId,
      change: {
        id: "event",
        source: "WS",
        creatorId: ctx.creatorId,
        receivedAt: "2026-12-14T11:00:10Z",
        event: { type: "ppv_purchase_received", dialogId, messageId: "18" },
      },
    });
    const observation = async (dialogId, b = false, opts = {}) => {
      if (fs.existsSync(join(__dirname, "sql", "dialogs-v2.sql")))
        return (b ? repoB : repo).beginObservation(b ? pcB : ctx, { dialogId, ...opts });
      // On a v1 checkout, exercise the old writer rather than failing at the
      // missing endpoint. The v1 writer ignores even a correct DB timestamp.
      const { observed } = await c.one(db, "SELECT clock_timestamp() observed");
      return { observedAt: c.iso(observed), storageEpoch: scope.epoch };
    };
    const command = c.newCommandId;
    await t.test("DM-07 | direct cents survive PostgreSQL, replay and rollback", async () => {
      const dialogId = "9876";
      const messages = [msg(dialogId, {
        price: 1.01, priceCents: 101, opened: 1, presentFields: ["price", "opened", "mediaIds"],
      })];
      const id = command();
      const { ConversationRuntime } = require("./runtime");
      const runtime = { dialogs: repo, check: async () => {}, call: ConversationRuntime.prototype.call };
      const direct = (rows, key = command()) => runtime.call(ctx, "messages", "upsertMessages", [rows], key);
      const receipt = await direct(messages, id);
      assert.deepEqual(await direct(messages, id), receipt);
      assert.equal(Number((await read(dialogId)).price_cents), 101);
      const { DialogReadModels } = require("./dialog-read-models");
      const page = await new DialogReadModels(repo).listMediaUsageFactPage(ctx, { dialogId });
      assert.deepEqual(page.facts.map(f => f.revenueCents), [34, 34, 33]);
      for (const bad of [{price: -0.001}, {priceCents: 1.5}, {price: 0, isFree: false}, {isFree: true}])
        await assert.rejects(direct([msg(dialogId,{messageId:"20", opened:1}), msg(dialogId,bad)]), {code: "DIALOG_PRICE_INVALID"});
      assert.equal((await day(dialogId)).purchased_cents, 101n);
      // A pre-upgrade receipt predates direct-only validation. The same
      // command can be acknowledged again without admitting a new write.
      const legacy = [msg("9877",{price:0,isFree:false})], old = command();
      const saved = await repo.commitScanPage(ctx,{dialogId:"9877",messages:legacy,statePatch:{}},old);
      assert.deepEqual(await direct(legacy,old),saved.summary);
      await assert.rejects(direct(legacy),{code:"DIALOG_PRICE_INVALID"});
    });
    await t.test("MU-07 PostgreSQL missing thread cannot use collection_from as capture", async () => {
      const models = new (require("./dialog-read-models").DialogReadModels)(repo);
      const page = await models.listMediaUsageFactPage(ctx, { dialogId: "99", usageFormat: 4 });
      assert.deepEqual([page.capturedAt, page.coverage.complete, page.reason], [null, false, "MEDIA_USAGE_SOURCE_MISSING"]);
    });
    await t.test("MU-06 PostgreSQL dated send, undated opening", async () => {
      const models = new (require("./dialog-read-models").DialogReadModels)(repo);
      await put("277", { opened: 1 });
      const page = await models.listMediaUsageFactPage(ctx, { dialogId: "277", usageFormat: 4 });
      const v3 = await models.listMediaUsageFactPage(ctx, { dialogId: "277", usageFormat: 3 });
      assert.equal(v3.facts[0].lastSoldAt, new Date(timestamp).toISOString());
      assert.equal(page.revision, c.hash(["dialog-usage-v4", v3.revision]));
      assert.equal(page.coverage.epoch, v3.coverage.epoch);
      assert.equal(page.coverage.revision, v3.coverage.revision);
      await assert.rejects(models.listMediaUsageFactPage(ctx, {
        dialogId: "277", usageFormat: 4, revision: v3.revision
      }), { code: "MEDIA_USAGE_INPUT_CONFLICT" });
      assert.equal(page.facts.length, 3);
      for (const row of page.facts) {
        assert.deepEqual([row.soldCount, row.sentAt, row.lastSoldAt], [1, new Date(timestamp).toISOString(), null]);
      }
    });
    await t.test("DM-01: waiting, concurrent replay, reconnect, payload conflict, +350 once", async () => {
      const op = event("101"),
        id = command();
      assert.equal((await changes.apply(ctx, op, id)).status, "WAITING");
      await put("101", { messageId: "17", price: 17.36, opened: 1 });
      await put("101", { providerPurchaseObservedAt: timestamp });
      assert.equal((await day("101")).purchased_cents, 1736n);
      const [a, b] = await Promise.all([changes.apply(ctx, op, id), other.apply(pcB, op, id)]);
      assert.equal(a.status, "APPLIED");
      assert.deepEqual(a, b);
      await db.$disconnect();
      assert.deepEqual(await changes.apply(ctx, op, id), a);
      await assert.rejects(changes.apply(ctx, { ...op, note: "changed" }, id), { code: "DIALOG_COMMAND_CONFLICT" });
      await changes.apply(ctx, op, command());
      const r = await day("101");
      assert.deepEqual([r.purchased_cents, r.ppv_opened], [2086n, 2n]);
      assert.equal((await c.one(db, "SELECT count(*) n FROM dialog_archive_receipt WHERE command_id=$1", id)).n, 1n);
    });
    await t.test("DM-01: failure between day and receipt rolls back, retry commits", async () => {
      const op = event("102"),
        id = command();
      await put("102", { providerPurchaseObservedAt: timestamp });
      await c.exec(
        db,
        "ALTER TABLE dialog_archive_receipt ADD CONSTRAINT stop_receipt CHECK(command_id <> '" + id + "')"
      );
      const before = await read("102");
      await assert.rejects(changes.apply(ctx, op, id), (e) => e.meta?.code === "23514");
      assert.deepEqual(await read("102"), before);
      assert.equal((await day("102")).purchased_cents, 0n);
      await c.exec(db, "ALTER TABLE dialog_archive_receipt DROP CONSTRAINT stop_receipt");
      await changes.apply(ctx, op, id);
      assert.equal((await day("102")).purchased_cents, 350n);
    });
    await t.test("DM-01 MU-03: exact bigint canonical proof, withdrawal retains provider", async () => {
      await put("103", { providerPurchaseObservedAt: timestamp });
      const canonical = (revision, opened) =>
        changes.purchase(ctx, { dialogId: "103", messageId: "18", revision, opened, kind: "canonical" }, command());
      await canonical("9007199254740993", true);
      assert.equal((await read("103")).canonical_revision, 9007199254740993n);
      assert.equal((await day("103")).purchased_cents, 350n);
      await canonical("9007199254740992", false);
      assert.equal((await day("103")).purchased_cents, 350n);
      await canonical("9007199254740994", false);
      assert.equal((await day("103")).purchased_cents, 0n);
      await changes.apply(ctx, event("103"), command());
      await canonical("9007199254740995", true);
      await canonical("9007199254740996", false);
      assert.equal((await day("103")).purchased_cents, 350n);
    });
    await t.test("DM-02 DM-03: slow PC page, sparse updates, and clock jumps", async () => {
      const older = await observation("104", true),
        fresh = await observation("104");
      const fields = ["price", "opened", "text", "mediaIds"];
      await put("104", {
        observation: fresh,
        presentFields: fields,
        price: 10.01,
        opened: 1,
        text: "new",
        providerPurchaseObservedAt: "1980-01-02",
      });
      await put(
        "104",
        {
          observation: older,
          presentFields: fields,
          price: 6,
          opened: 0,
          text: "old",
          providerPurchaseObservedAt: "2099-01-02",
        },
        true
      );
      await put("104", {
        observation: await observation("104"),
        presentFields: ["mediaIds"],
        price: null,
        text: "",
        opened: 0,
      });
      await put("104", { price: 0, text: "", opened: 0, providerPurchaseObservedAt: "2099-01-02" });
      assert.equal((await read("104")).data.text, "new");
      assert.equal((await day("104")).purchased_cents, 1001n);
      await assert.rejects(put("104", { observation: older, presentFields: fields }), {
        code: "DIALOG_OBSERVATION_INVALID",
      });
      await put("105", { price: 7.99, opened: 0, providerPurchaseObservedAt: "2099-01-02" });
      await put("105", { price: 7.99, opened: 1, providerPurchaseObservedAt: timestamp }, true);
      assert.equal((await day("105")).purchased_cents, 799n);
      await put("106", { price: 4, opened: 0, providerPurchaseObservedAt: "2099-01-02" });
      await other.apply(pcB, event("106"), command());
      assert.equal((await day("106")).purchased_cents, 400n);
    });
    await t.test("MU-01 DM-05: SQL, jsonb & API null, unknown counted once, later repair", async () => {
      await put("107", { price: null, priceCents: null, presentFields: ["mediaIds"] });
      const row = await read("107");
      assert.equal(row.price_cents, null);
      assert.equal(row.data.price, null);
      assert.equal(row.data.priceCents, null);
      assert.equal((await repo.getMessages(ctx, { dialogId: "107" }))[0].price, null);
      assert.equal((await day("107")).unknown_count, 1n);
      await changes.apply(ctx, event("107"), command());
      assert.equal((await day("107")).purchased_cents, 0n);
      assert.equal((await day("107")).unknown_count, 1n);
      await put("107", {
        price: 3.29,
        priceCents: 329,
        presentFields: ["price"],
        observation: await observation("107"),
      });
      assert.equal((await day("107")).purchased_cents, 329n);
      assert.equal((await day("107")).unknown_count, 0n);
      await put("108", { price: 3.29, presentFields: ["price"] });
      assert.equal((await read("108")).data.opened, null);
      assert.equal((await day("108")).unknown_count, 1n);
      await put("109", { price: 0 });
      assert.equal((await read("109")).price_cents, null);
      await put("109", {
        price: 0,
        priceCents: 0,
        presentFields: ["price", "opened"],
        observation: await observation("109"),
      });
      assert.equal((await read("109")).price_cents, 0n);
      assert.equal((await day("109")).unknown_count, 0n);
    });
    await t.test("MU-04: a proved newer false can correct true, old snapshots cannot", async () => {
      const prior = await observation("110");
      const change = (observation, opened) =>
        put("110", { observation, price: 10, opened, presentFields: ["price", "opened"] });
      await change(prior, 1);
      const latest = await observation("110");
      await change(latest, 0);
      await change(prior, 1);
      assert.equal((await day("110")).purchased_cents, 0n);
      assert.equal((await day("110")).unknown_count, 0n);
      assert.equal((await read("110")).data.providerOpened, false);
    });
    await t.test("MU-05: only the validated end marks a full source; replay leaves date intact", async () => {
      const dialogId = "111",
        start = await observation(dialogId),
        episode = start.observedAt;
      await repo.markState(ctx, {
        dialogId,
        storageEpoch: scope.epoch,
        expectedEpisode: null,
        patch: { scanStartedAt: episode, scanMode: "full", scanHasMore: true, fullScanGeneration: "gen1" },
      });
      const page = {
        dialogId,
        messages: [msg(dialogId, { observation: start, presentFields: ["price", "opened"] })],
        frontier: { episode, cursor: null, nextCursor: "18", knownPage: null, observation: start, boundary: null },
        statePatch: { scanHasMore: true, scanMode: "full" },
      };
      assert.ok(!(await repo.commitScanPage(ctx, page, command())).state.coverageProof);
      const last = {
        dialogId,
        messages: [],
        frontier: {
          episode,
          cursor: "18",
          nextCursor: null,
          knownPage: null,
          observation: await observation(dialogId, false, { episode, cursor: "18" }),
          boundary: "end",
        },
        statePatch: { scanHasMore: false, fullScanDone: true, scanMode: null },
      };
      const id = command(),
        result = await repo.commitScanPage(ctx, last, id);
      assert.equal(result.state.coverageProof.boundary, "end");
      assert.equal(result.state.coverageProof.generation, "gen1");
      assert.deepEqual(await repo.commitScanPage(ctx, last, id), result);
    });
    await t.test(
      "DM-02: new unchanged observation fences a delayed page without changing the business revision",
      async () => {
        const normalized = { presentFields: ["price", "opened", "text", "mediaIds"], price: 5.01, opened: 1 };
        const first = await put("112", { ...normalized, observation: await observation("112") });
        const lagged = await observation("112", true);
        const repeat = await put("112", { ...normalized, observation: await observation("112") });
        assert.equal(repeat.state.revision, first.state.revision);
        assert.equal(repeat.summary.duplicates, 1);
        await put("112", { ...normalized, price: 7.99, text: "late", opened: 0, observation: lagged }, true);
        assert.equal((await day("112")).purchased_cents, 501n);
        const api = (await repo.getMessages(ctx, { dialogId: "112" }))[0];
        assert.equal(api.text, "chat");
        assert.ok(api.presentFields.includes("opened"));
      }
    );
    await t.test(
      "DM-03 MU-04: a delayed page cannot cancel a live purchase; no invented order on restart",
      async () => {
        const fields = ["price", "opened"];
        await put("113", { presentFields: fields, price: 4, opened: 0, observation: await observation("113") });
        const lagged = await observation("113", true);
        const op = event("113"),
          id = command();
        await changes.apply({ ...ctx, ageIsContinuous: true, observationAgeMs: 0 }, op, id);
        await put("113", { presentFields: fields, price: 4, opened: 0, observation: lagged }, true);
        assert.equal((await day("113")).purchased_cents, 400n);
        await changes.apply({ ...ctx, ageIsContinuous: false }, op, id);
        assert.equal((await day("113")).unknown_count, 0n);
        await put("113", { presentFields: fields, price: 4, opened: 0, observation: await observation("113") });
        await changes.apply({ ...ctx, ageIsContinuous: true, observationAgeMs: 60000 }, op, command());
        assert.equal((await day("113")).purchased_cents, 0n);
        assert.equal((await day("113")).unknown_count, 0n);
        await changes.apply({ ...ctx, ageIsContinuous: false }, op, command());
        assert.equal((await day("113")).unknown_count, 1n);
        await put("113", { presentFields: fields, price: 4, opened: 1, observation: await observation("113") });
        assert.equal((await day("113")).unknown_count, 0n);
        assert.equal((await day("113")).purchased_cents, 400n);
      }
    );
    await t.test(
      "DM-02 MU-01: same basis cannot change the amount; targeted evidence resolves uncertainty",
      async () => {
        const stale = await observation("117");
        await put("117", {
          price: 0,
          isFree: false,
          opened: 1,
          presentFields: ["price", "opened"],
          observation: await observation("117"),
        });
        await put("117", { price: 8, presentFields: ["price"], observation: stale });
        assert.equal((await read("117")).price_cents, null);
        assert.equal((await day("117")).unknown_count, 1n);
        assert.equal((await day("117")).purchased_cents, 0n);
        await put("117", { price: 8, presentFields: ["price"], observation: await observation("117") });
        assert.equal((await day("117")).purchased_cents, 800n);
        assert.equal((await day("117")).unknown_count, 0n);
        for (const invalid of [
          { price: 1.005 },
          { price: 0.001 },
          { price: "3", priceCents: 310 },
          { currency: "EUR" },
        ])
          await assert.rejects(put("117", invalid), { code: "DIALOG_PRICE_INVALID" });
        const price = { presentFields: ["price", "opened"], opened: 1, observation: await observation("114") };
        await put("114", { ...price, price: 4 });
        await put("114", { ...price, price: 6 });
        assert.equal((await day("114")).purchased_cents, 400n);
        assert.equal((await day("114")).unknown_count, 1n);
        const marker = await observation("114", false, { messageId: "18" });
        const page = {
          dialogId: "114",
          targeted: true,
          messages: [msg("114", { price: 5, observation: marker, presentFields: ["price"] })],
          statePatch: {},
        };
        await repo.commitScanPage(ctx, page, command());
        assert.equal((await day("114")).purchased_cents, 500n);
        assert.equal((await day("114")).unknown_count, 0n);
        page.messages[0].messageId = "19";
        await assert.rejects(repo.commitScanPage(ctx, page, command()), { code: "DIALOG_OBSERVATION_INVALID" });
      }
    );
    await t.test("DM-03: a sparse live edit without a creation date waits for its message", async () => {
      const op = {
        dialogId: "115",
        change: {
          id: "partial",
          source: "WS",
          creatorId: ctx.creatorId,
          receivedAt: "2099-01-02",
          presentFields: ["text"],
          event: { type: "chat_message_sent", dialogId: "115", messageId: "18" },
        },
        message: msg("115", { presentFields: ["text"], createdAt: null, text: "edit", price: null }),
      };
      const id = command();
      const waiting = await changes.apply(ctx, op, id);
      assert.equal(waiting.status, "WAITING");
      assert.equal(await read("115"), null);
      await put("115", { price: 2.5, opened: 1 });
      await changes.apply({ ...ctx, ageIsContinuous: true, observationAgeMs: 0 }, op, id);
      assert.equal((await read("115")).data.text, "edit");
      assert.equal((await day("115")).purchased_cents, 250n);
      assert.equal((await read("115")).created_at.toISOString(), c.iso(timestamp));
    });
    await t.test(
      "DM-05 MU-05: one remaining v1 unknown still counts on a terminal page; later repair counts once",
      async () => {
        const dialogId = "116";
        await put(dialogId, { price: 0, presentFields: ["price", "opened"] });
        await c.exec(
          db,
          "UPDATE dialog_archive_message SET data=data-'moneyVersion'-'providerOpened'-'providerRevision' WHERE dialog_id=$1::text",
          dialogId
        );
        await c.exec(
          db,
          "UPDATE dialog_archive_thread SET stats=stats-'unknownCount' WHERE dialog_id=$1::text",
          dialogId
        );
        const queryStats = async () =>
          (await c.one(db, "SELECT stats FROM dialog_archive_thread WHERE dialog_id=$1", dialogId)).stats;
        const start = await observation(dialogId),
          episode = start.observedAt;
        await repo.markState(ctx, {
          dialogId,
          storageEpoch: scope.epoch,
          expectedEpisode: null,
          patch: { scanStartedAt: episode, scanMode: "full", scanHasMore: true, fullScanGeneration: "gen2" },
        });
        await repo.commitScanPage(
          ctx,
          {
            dialogId,
            messages: [],
            statePatch: { scanHasMore: false, fullScanDone: true, scanMode: null },
            frontier: { episode, cursor: null, nextCursor: null, observation: start, knownPage: null, boundary: "end" },
          },
          command()
        );
        assert.equal((await queryStats()).unknownCount, 1);
        assert.equal((await repo.getMessages(ctx, { dialogId }))[0].price, null);
        await put(dialogId, {
          price: 3.29,
          opened: 1,
          presentFields: ["price", "opened"],
          observation: await observation(dialogId),
        });
        assert.equal((await queryStats()).unknownCount, 0);
        assert.equal((await day(dialogId)).unknown_count, 0n);
        assert.equal((await day(dialogId)).purchased_cents, 329n);
      }
    );
  }
);
