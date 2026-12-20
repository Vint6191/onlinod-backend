"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { once } = require("node:events");
const express = require("express");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("ST-06, ST-07 | native PostgreSQL", { skip: "Local Core fixture required" }, () => {});
  return;
}
const host = new URL(url);
assert.ok(
  ["127.0.0.1", "localhost", "[::1]"].includes(host.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(host.pathname)
);
const db = new (require("@prisma/client").PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve("../../src/prisma")] = { exports: db };
const { scope } = require("./analytics-traffic/fixture.cjs");
const { getWorkspaceSettings } = require("../../src/services/settings-service");
const { digest } = require("../../src/services/team-command-contract");
const avatar = require("../../src/services/avatar-asset-service");
const management = require("../../src/services/management-command-service");
const auth = require("../../src/middleware/auth");
const original = auth.authRequired;
auth.authRequired = (_req, _res, next) => next();
const routes = require("../../src/routes/management-commands");
auth.authRequired = original;
after(() => db.$disconnect());

async function fixture(t) {
  const { agencyId, userId, creatorId } = await scope(db, {
    agencyId: randomUUID(),
    userId: randomUUID(),
    creatorId: randomUUID(),
  });
  const member = await db.agencyMember.findFirst({ where: { agencyId } });
  const actor = { db, agencyId, userId, actorMember: member };
  const app = express();
  app.use(
    express.json(),
    (req, res, next) => {
      req.auth = { agencyId, userId, membership: member, deviceId: req.headers["x-test-pc"] };
      next();
    },
    routes
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const post = async (body, pc = "pc-1", cancel = false) => {
    const r = await fetch("http://127.0.0.1:" + server.address().port + "/v1" + (cancel ? "/cancel" : ""), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-pc": pc },
      body: JSON.stringify(body),
    });
    return { status: r.status, ...(await r.json()) };
  };
  const read = () => getWorkspaceSettings({ db, agencyId, member });
  const receipt = ({ commandId }) =>
    db.managementCommandReceipt.findUnique({
      where: { id: "management_v1_" + digest([agencyId, userId, commandId]) },
    });
  return { post, read, receipt, actor, creatorId, revision: (await read()).revision };
}
const command = (payload, action = "workspace.update", targetId = "") => ({
  commandId: randomUUID(),
  action,
  targetId,
  payload,
});
function refused(result, cmd, status, code, field) {
  assert.deepEqual(
    [
      result.status,
      result.code,
      result.ok,
      result.retryable,
      result.final,
      result.commandId,
      result.action,
      result.field,
    ],
    [status, code, false, false, true, cmd.commandId, cmd.action, field],
    JSON.stringify(result)
  );
}
test("ST-06 | invalid fields leave the workspace and quota calendar unchanged, with a bound rejection", async (t) => {
  const f = await fixture(t);
  const existing = await db.automationDailyQuotaCalendar.findMany({ where: { agencyId: f.actor.agencyId } });
  for (const [field, code, list] of [
    ["timezone", "SETTINGS_TIMEZONE_INVALID", ["Europe/Atlantis", "z".repeat(101)]],
    [
      "vaultUploadRecipient",
      "SETTINGS_VAULT_UPLOAD_RECIPIENT_INVALID",
      ["bad!", "xy", "x".repeat(65), "x".repeat(101), " @@@ "],
    ],
    ["name", "SETTINGS_WORKSPACE_NAME_REQUIRED", ["  "]],
    ["name", "SETTINGS_WORKSPACE_NAME_TOO_LONG", ["t".repeat(121)]],
    ["timeFormat", "SETTINGS_TIME_FORMAT_INVALID", ["13h"]],
    ["dateFormat", "SETTINGS_DATE_FORMAT_INVALID", ["DD"]],
  ])
    for (const val of list) {
      const cmd = command({ expectedRevision: f.revision, timezone: "Europe/Warsaw", [field]: val });
      const result = await f.post(cmd);
      refused(result, cmd, 400, code, field);
      assert.equal((await f.receipt(cmd)).status, "ABANDONED");
      assert.deepEqual(await f.post(cmd), result);
      assert.equal((await f.read()).revision, f.revision);
      assert.deepEqual(
        await db.automationDailyQuotaCalendar.findMany({ where: { agencyId: f.actor.agencyId } }),
        existing
      );
    }
  for (const [input, saved] of [
    [" @abc ", "abc"],
    ["x".repeat(64), "x".repeat(64)],
    ["5", "5"],
    ["", ""],
  ]) {
    const r = await f.post(command({ expectedRevision: (await f.read()).revision, vaultUploadRecipient: input }));
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal((await f.read()).preferences.vaultUploadRecipient, saved);
  }
});
test("ST-07 | lost conflict, exact retry after A-B-A, changed intent, explicit cancellation and new edit", async (t) => {
  const f = await fixture(t);
  const edit = (value, expectedRevision = f.revision) => command({ expectedRevision, vaultUploadRecipient: value });
  const a = edit("220022"),
    b = edit("never_publish");
  assert.equal((await f.post(a)).status, 200);
  const result = await f.post(b, "pc-2");
  refused(result, b, 409, "SETTINGS_WORKSPACE_VERSION_CONFLICT");
  const receipt = await f.receipt(b);
  assert.equal(receipt.status, "ABANDONED");
  assert.ok(!JSON.stringify(receipt.reference).includes("never_publish"));
  const rev = (await f.read()).revision;
  assert.equal((await f.post(edit("", rev))).status, 200);
  assert.equal((await f.read()).revision, f.revision);
  assert.deepEqual(await f.post(b, "pc-2"), result);
  const altered = await f.post({ ...b, payload: { ...b.payload, vaultUploadRecipient: "different" } });
  assert.equal(altered.code, "MANAGEMENT_COMMAND_CONFLICT");
  assert.equal(altered.final, undefined);
  assert.equal((await f.post(b, "pc-2", true)).abandoned, true);
  assert.deepEqual(await f.post(b, "pc-2"), result);
  const confirmed = edit("660066");
  assert.equal((await f.post(confirmed, "pc-2")).status, 200);
  assert.equal((await f.read()).preferences.vaultUploadRecipient, "660066");
  assert.equal((await f.post(confirmed)).replayed, true);
  assert.equal((await f.post(a)).resultUnavailable, true);
  assert.equal((await f.post(a, "pc-2", true)).alreadyCommitted, true);
  const cancelled = edit("reserved");
  assert.equal((await f.post(cancelled, "pc-2", true)).abandoned, true);
  const never = await f.post(cancelled);
  assert.equal(never.code, "MANAGEMENT_COMMAND_ABANDONED");
  assert.equal(never.final, undefined);
});
test("ST-07 | malformed identity, scope, payload or stale membership never earn rejection receipts", async (t) => {
  const f = await fixture(t);
  const bad = command({ expectedRevision: f.revision, timezone: "Europe/Atlantis" });
  for (const input of [
    { ...bad, commandId: "invalid" },
    { ...bad, targetId: "x" },
    { ...bad, payload: { ...bad.payload, typo: "?" } },
    { ...bad, payload: { ...bad.payload, expectedRevision: "" } },
  ]) {
    const r = await f.post(input);
    assert.equal(r.status, 400);
    assert.equal(r.final, undefined);
  }
  await assert.rejects(
    management.executeManagementCommand({
      ...f.actor,
      actorMember: { ...f.actor.actorMember, id: randomUUID() },
      input: bad,
    }),
    (e) => !e.final
  );
  assert.equal(await f.receipt(bad), null);
});
test("ST-07 | profile, photo, automation version, range, type and pair are confined to their action", async (t) => {
  const f = await fixture(t);
  const auto = { scope: "module", moduleKey: "bumps", expectedUpdatedAt: null };
  for (const [cmd, status, code, field] of [
    [
      command({ name: "example", expectedName: "wrong" }, "account.profile"),
      409,
      "SETTINGS_PROFILE_VERSION_CONFLICT",
    ],
    [
      command({ expectedRevision: 99, dataBase64: null, mimeType: null }, "account.avatar"),
      409,
      "AVATAR_REVISION_CHANGED",
    ],
    [
      command({ expectedRevision: 99, dataBase64: null, mimeType: null }, "creator.avatar", f.creatorId),
      409,
      "AVATAR_REVISION_CHANGED",
    ],
    [
      command(
        { ...auto, expectedUpdatedAt: "2026-01-02T10:00:00.000Z", settings: { dailyLimit: 135 } },
        "automation.control",
        f.creatorId
      ),
      409,
      "CONTROL_VERSION_CONFLICT",
    ],
    [
      command({ ...auto, enabled: "no" }, "automation.control", f.creatorId),
      400,
      "AUTOMATION_SETTING_TYPE",
      "enabled",
    ],
    [
      command({ ...auto, settings: { onlineEnabled: 1 } }, "automation.control", f.creatorId),
      400,
      "AUTOMATION_SETTING_TYPE",
      "onlineEnabled",
    ],
    [
      command({ ...auto, settings: { maximumIntervalMs: 11000 } }, "automation.control", f.creatorId),
      400,
      "AUTOMATION_SETTING_RANGE",
      "maximumIntervalMs",
    ],
    [
      command(
        { ...auto, settings: { minimumIntervalMs: 50000, maximumIntervalMs: 30000 } },
        "automation.control",
        f.creatorId
      ),
      400,
      "AUTOMATION_SETTING_PAIR",
      "maximumIntervalMs",
    ],
  ]) {
    const r = await f.post(cmd);
    refused(r, cmd, status, code, field);
    refused(await f.post(cmd), cmd, status, code, field);
    assert.equal((await f.receipt(cmd)).status, "ABANDONED");
  }
});
test("ST-07 | temporary avatar unavailability creates no asset, revision or negative receipt", async (t) => {
  const f = await fixture(t);
  const committed = command({ expectedRevision: 0, mimeType: null, dataBase64: null }, "account.avatar");
  assert.equal((await f.post(committed)).status, 200);
  t.mock.method(avatar, "prepareAvatar", async () => {
    throw Object.assign(new Error("busy"), { code: "AVATAR_BUSY", status: 503 });
  });
  const input = command({ expectedRevision: 1, mimeType: "image/png", dataBase64: "iVBORw0KGgo=" }, "account.avatar");
  const id = createHash("sha256")
    .update(input.payload.mimeType)
    .update("\0")
    .update(Buffer.from(input.payload.dataBase64, "base64"))
    .digest("hex");
  const before = await db.avatarAsset.count({ where: { id } });
  const noTransaction = {
    managementCommandReceipt: db.managementCommandReceipt,
    $transaction: () => assert.fail("a busy decoder must not open a root transaction for a new upload"),
  };
  await assert.rejects(management.executeManagementCommand({ ...f.actor, db: noTransaction, input }), {
    code: "AVATAR_BUSY",
    status: 503,
  });
  const r = await f.post(input);
  assert.deepEqual([r.status, r.code, r.final], [503, "AVATAR_BUSY", undefined]);
  const replay = await f.post(committed);
  assert.deepEqual([replay.status, replay.replayed], [200, true]);
  assert.equal(await db.avatarAsset.count({ where: { id } }), before);
  assert.equal(await f.receipt(input), null);
  const user = await db.user.findUnique({ where: { id: f.actor.userId } });
  assert.deepEqual([user.avatarUrl, user.avatarRevision], [null, 1]);
});
test("ST-07 | concurrent cancellation and invalid submission cannot both change the workspace", async (t) => {
  const f = await fixture(t);
  const input = command({ expectedRevision: f.revision, vaultUploadRecipient: "bad!" });
  const [attempt, cancel] = await Promise.all([f.post(input), f.post(input, "pc-2", true)]);
  const receipt = await f.receipt(input);
  assert.equal(receipt.status, "ABANDONED");
  const replay = await f.post(input);
  assert.ok(
    replay.code === "MANAGEMENT_COMMAND_ABANDONED" || replay.code === "SETTINGS_VAULT_UPLOAD_RECIPIENT_INVALID"
  );
  if (attempt.final) assert.deepEqual(replay, attempt);
  if (cancel.ok) assert.equal(cancel.abandoned, true);
  assert.equal((await f.read()).revision, f.revision);
});

test("ST-07 | a transaction aborted after recording refusal never produces a final response", async (t) => {
  const f = await fixture(t);
  const input = command({ expectedRevision: f.revision, timezone: "Europe/Atlantis" });
  const aborted = {
    $transaction: (execute, config) =>
      db.$transaction(async (tx) => {
        await execute(tx);
        const row = await tx.managementCommandReceipt.findFirst({ where: { agencyId: f.actor.agencyId } });
        assert.equal(row?.status, "ABANDONED");
        throw Error("abort before commit");
      }, config),
  };
  await assert.rejects(
    management.executeManagementCommand({ ...f.actor, db: aborted, input }),
    (e) => !e.final && e.message === "abort before commit"
  );
  assert.equal(await f.receipt(input), null);
  refused(await f.post(input), input, 400, "SETTINGS_TIMEZONE_INVALID", "timezone");
});
