"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;

test("ST-08 | HTTP controls and a replayed command use the same stored revision (PostgreSQL)", {
  skip: !url && "Local Core fixture required"
}, async t => {
  const target = new URL(url);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
  const db = new (require("@prisma/client").PrismaClient)({ datasourceUrl: url });
  t.after(() => db.$disconnect());
  require.cache[require.resolve("../../src/prisma")] = { exports: db };
  const { scope } = require("./analytics-traffic/fixture.cjs");
  const own = await scope(db, {agencyId:randomUUID(), creatorId:randomUUID(), userId:randomUUID()});
  const { agencyId, creatorId } = own;
  const membership = await db.agencyMember.findFirstOrThrow({where:{agencyId}});
  const express = require("express"), app = express();
  app.use(express.json());
  // Local fixture supplies the authenticated principal. Both handlers keep
  // their production checks for membership, model, settings and revision.
  const auth = require("../../src/middleware/auth");
  auth.authRequired = (req,res,next) => { req.auth = {...own,membership}; next(); };
  app.use("/automation", auth.authRequired, require("../../src/routes/automation-control"));
  app.use("/commands", require("../../src/routes/management-commands"));
  const server = await new Promise(resolve => { const s = app.listen(0,"127.0.0.1",()=>resolve(s)); });
  t.after(() => server.close());
  const endpoint = "http://127.0.0.1:"+server.address().port;
  async function call(path, command, status=200) {
    const r = await fetch(endpoint+path, !command ? {} : {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(command)});
    const body = await r.json();
    assert.equal(r.status,status,JSON.stringify(body));
    return body;
  }
  const read = async () => (await call("/automation/controls/"+creatorId)).snapshot.modules.bumps;
  const send = (command,status) => call("/commands/v1", command, status);
  const request = (base, patch) => ({
    commandId:randomUUID(), action:"automation.control", targetId:creatorId,
    payload:{scope:"module", moduleKey:"bumps", expectedUpdatedAt:base.updatedAt, ...patch}
  });
  const initial = {enabled:true,maximumIntervalMs:11000,dailyLimit:130,onlineEnabled:true,_private:"DO_NOT_PROJECT"};
  const row = await db.automationControlState.create({data:{
    agencyId, creatorId, moduleKey:"bumps", scopeKey:"creator:"+creatorId+":module:bumps", enabled:true, settings:initial
  }});
  const raw = () => db.automationControlState.findUniqueOrThrow({where:{id:row.id}});
  await t.test("GET separates the original 11 s from the effective 30 s without changing storage", async () => {
    const base = await read();
    assert.equal(base.settings.maximumIntervalMs,30000);
    assert.equal(base.updatedAt,row.updatedAt.toISOString());
    assert.equal(JSON.stringify(base).includes(initial._private),false);
    assert.deepEqual((await raw()).settings, initial);
    const [issue] = base.settingsIssues || [];
    assert.equal(issue?.field,"maximumIntervalMs");
    assert.deepEqual([issue.code,issue.stored,issue.effective,issue.range.min,issue.range.max],
      ["AUTOMATION_SETTING_RANGE",11000,30000,15000,3600000]);
  });
  await t.test("limit only stays rejected and the refusal is bound to the original request", async () => {
    const edit = request(await read(), {settings:{dailyLimit:135}});
    const failure = await send(edit,400);
    assert.equal(failure.code,"AUTOMATION_SETTING_RANGE");
    assert.equal(failure.field,"maximumIntervalMs");
    assert.deepEqual((await raw()).settings,initial);
    assert.equal(failure.final,true);
    assert.equal(failure.commandId,edit.commandId);
    assert.equal((await send(edit,400)).code,failure.code);
  });
  await t.test("switch-only pause leaves bad settings editable on receipt and replay", async () => {
    const pause = request(await read(), {enabled:false});
    const first = await send(pause), replay = await send(pause);
    assert.equal(replay.replayed,true);
    assert.equal((await raw()).enabled,false);
    assert.equal((await raw()).settings.maximumIntervalMs,11000);
    for (const response of [first,replay]) {
      assert.equal(response.result.snapshot.modules.bumps.settingsIssues?.[0].stored,11000);
      assert.equal(JSON.stringify(response).includes(initial._private),false);
    }
  });
  await t.test("one explicit repair and one audit entry, stale PC cannot write", async () => {
    const base = await read();
    const fix = request(base,{settings:{dailyLimit:135,maximumIntervalMs:30000}});
    const other = request(base,{settings:{dailyLimit:136,maximumIntervalMs:31000}});
    const first = await send(fix), saved = await raw();
    assert.notEqual(saved.updatedAt.toISOString(),base.updatedAt);
    assert.equal(saved.settings.maximumIntervalMs,30000);
    assert.equal(saved.settings.dailyLimit,135);
    assert.equal(saved.settings._private,initial._private);
    assert.equal(saved.enabled,false);
    assert.equal(first.result.snapshot.modules.bumps.settingsIssues?.length ?? 0,0);
    const replay = await send(fix);
    assert.equal(replay.replayed,true);
    assert.equal(replay.resultUnavailable,false);
    assert.equal((await raw()).updatedAt.toISOString(),saved.updatedAt.toISOString());
    const logs = await db.auditLog.findMany({where:{agencyId,action:"automation.control.updated"}});
    const repairs = logs.filter(l=>l.metadata.repairedFields?.includes("maximumIntervalMs"));
    assert.equal(repairs.length,1);
    assert.equal(JSON.stringify(repairs).includes(initial._private),false);
    assert.deepEqual(saved.settings,{...initial,enabled:false,maximumIntervalMs:30000,dailyLimit:135});
    const conflict = await send(other,409);
    assert.equal(conflict.code,"CONTROL_VERSION_CONFLICT");
    assert.equal(conflict.final,true);
    assert.equal((await raw()).settings.dailyLimit,135);
    const corrected = await send(request(await read(),{settings:{maximumIntervalMs:31000}}));
    assert.equal(corrected.result.snapshot.modules.bumps.settings.maximumIntervalMs,31000);
  });
  await t.test("receipt from the earlier projection remains immutable and requests a fresh read",async()=>{
    const old = request(await read(),{settings:{dailyLimit:140}});
    const first = await send(old);
    const {digest} = require("../../src/services/team-command-contract");
    const id = "management_v1_" + digest([agencyId,own.userId,old.commandId]);
    const receipt = await db.managementCommandReceipt.findUniqueOrThrow({where:{id}});
    const legacy = JSON.parse(JSON.stringify({...first.result,control:await raw()}));
    delete legacy.transition;
    delete legacy.snapshot.transition;
    const reference = {...receipt.reference,resultDigest:digest(legacy)};
    assert.notEqual(reference.resultDigest,receipt.reference.resultDigest);
    await db.managementCommandReceipt.update({where:{id},data:{reference}});
    const replay = await send(old);
    assert.equal(replay.replayed,true);
    assert.equal(replay.resultUnavailable,true);
    assert.equal(replay.result,null);
    const after = await db.managementCommandReceipt.findUniqueOrThrow({where:{id}});
    assert.equal(after.fingerprint,receipt.fingerprint);
    assert.deepEqual(after.reference,reference);
    assert.equal((await read()).settings.dailyLimit,140);
  });
  await t.test("repair to the same applied maximum without any other change is audited",async()=>{
    await db.automationControlState.update({where:{id:row.id},data:{settings:{...initial,enabled:false}}});
    const before = await db.auditLog.count({where:{agencyId,action:"automation.control.updated"}});
    const fix = request(await read(),{settings:{maximumIntervalMs:30000}});
    await send(fix);
    await send(fix);
    assert.equal(await db.auditLog.count({where:{agencyId,action:"automation.control.updated"}}),before+1);
  });
});
