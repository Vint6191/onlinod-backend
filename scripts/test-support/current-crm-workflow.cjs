"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), http = require("node:http");
const { randomUUID } = require("node:crypto");
const { createRequire } = require("node:module"), { pathToFileURL } = require("node:url");

// Current CRM paths only: a real server owns profiles and receipts. The local
// SQLite database is the current pending-command journal, not a profile fixture.
exports.runCrm = async function (f) {
  const { modules: m, desktop, root, scratch, output, auth, creatorIds,
    creatorId, agencyId, deviceId, results, pass } = f;
  const load = createRequire(path.join(desktop, "package.json"));
  const runtime = createRequire(path.join(process.env.ONLINOD_BROWSER_RUNTIME, "package.json"));
  const backendLoad = createRequire(path.join(root, "package.json"));
  const baseline = results.phase === "baseline";
  const checks = results.crmChecks = [], logs = [], requests = [], rpcCalls = [], errors = [];
  const log = Object.fromEntries(["debug", "info", "warn", "error"].map(level => [level, (...args) => {
    logs.push({ level, args: JSON.parse(JSON.stringify(args, (_key, v) => v instanceof Error ? { message: v.message, code: v.code } : v)) });
  }]));
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const releases = new Set();
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = () => { releases.delete(resolve); done(); }; });
    releases.add(resolve);
    return { promise, resolve };
  };
  const until = async (fn, label, timeout = 15000) => {
    const end = Date.now() + timeout;
    while (!(await fn())) {
      if (Date.now() > end) throw Error(label + ": " + JSON.stringify(logs.slice(-3)));
      await wait(25);
    }
  };
  const record = (name, ok, evidence = {}) => {
    checks.push({ name, ok: Boolean(ok), ...evidence });
    console.log(ok ? "PASS" : "OBSERVED DEFECT", name);
  };
  const commandId = () => `cs1:${Date.now()}:${randomUUID()}`;
  const authStore = {
    ...auth, readSession: () => ({ ...auth.readSession(), deviceId }),
    getDeviceId: () => deviceId, getAuthorizationScopeHash: () => agencyId + ":" + deviceId,
    getActiveCreatorId: () => creatorId, setActiveCreatorId() {}, onSessionChanged: () => () => {},
  };
  const authService = { ensureSession: async () => ({ authenticated: true, session: authStore.readSession() }) };
  const authority = new m.DesktopCurrentAuthorizationAuthorityService({ log, authStore, accessRuntime: {
    currentAuthorityProof: () => ({ accessEpoch: 1, creatorCatalogGeneration: 1 }), allowedCreatorIdsSnapshot: () => creatorIds,
  } });
  const publish = () => authority.publish({
    accessEpoch: 1, creatorCatalogGeneration: 1, role: "OWNER", roleKey: "owner",
    effectivePermissions: { ...f.login.permissions, "chats.read": true, "chats.reply": true },
    allowedCreatorIds: creatorIds, observedAt: Date.now(), observedAtMono: performance.now(),
    billing: { version: 1, validForMs: 90000, creators: creatorIds.map(id => ({ creatorId: id, allowed: true, validForMs: 90000, reason: "TRIAL" })) },
  }, "CRM acceptance authority", { renewUnchanged: true });
  publish();
  const renewal = setInterval(publish, 30000);
  const backendApi = new m.BackendApiClient(authStore, authService);
  const coordinator = new m.WorkCoordinatorService({ log, databasePath: path.join(scratch, "crm-work.sqlite") });
  coordinator.setCapabilityResolver(() => ({ allowed: true }));
  const computeWorker = new m.ComputeWorkerService({ log,
    workerFactory: () => new (require("node:worker_threads").Worker)(path.join(scratch, "compute-worker.cjs")),
  });
  const ai = new m.AiInferenceService(new m.AiDispatcher(), new m.OllamaProvider(async () => {
    throw Error("UNEXPECTED_AI_PROVIDER_CALL_IN_MANUAL_CRM_ACCEPTANCE");
  }));
  const creatorRuntime = {
    registerChangeAdapter: () => () => {}, onStateChanged: () => () => {}, getAll: () => ({}),
    getVerifiedIdentity: id => ({ platformUserId: id === creatorId ? "100001" : "100002" }),
    getManagedRealtimeLastInboundFrameAt: () => null,
  };
  let client, dialogs;
  const open = () => {
    client = new m.ConversationClient(backendApi, authority, log);
    dialogs = new m.DialogMessagesService({ log, conversationClient: client, creatorRuntime, workCoordinator: coordinator,
      computeWorker, ai, authorization: authority, ofApi: { request: async () => { throw Error("UNEXPECTED_OF_CALL"); } },
    });
  };
  let browser, context, page, server, rpcBefore = null, rpcAfter = null;
  const originalFetch = globalThis.fetch;
  let loseNextSave = false, lostCommand = null, holdLostRecovery = false, fetchAfter = null;
  globalThis.fetch = async (url, init) => {
    assert.ok(String(url).startsWith(backendApi.apiBase), "External fetch is forbidden");
    const body = init?.body ? JSON.parse(init.body) : null;
    if (holdLostRecovery && lostCommand && (body?.commandId === lostCommand || body?.target === "receipts"))
      throw new TypeError("CONTROLLED_RECEIPT_TRANSPORT_UNAVAILABLE");
    const response = await originalFetch(url, init);
    requests.push({ method: init?.method || "GET", path: String(url).slice(backendApi.apiBase.length),
      target: body?.target, operation: body?.method, commandId: body?.commandId, status: response.status });
    if (loseNextSave && body?.target === "crmProfiles" && body?.method === "updateProfile" && response.ok) {
      loseNextSave = false; lostCommand = body.commandId; holdLostRecovery = true;
      // Consume the real successful HTTP response, then lose only its delivery.
      const accepted = await response.clone().json();
      results.lostResponse = { commandId: lostCommand, committedRevision: accepted.value?.mutation?.committedRevision };
      throw new TypeError("CONTROLLED_RESPONSE_LOSS_AFTER_CRM_COMMIT");
    }
    if (fetchAfter) await fetchAfter(body, response);
    return response;
  };
  const get = (dialogId, id = creatorId) => dialogs.getCrmPanelSnapshot({ creatorId: id, dialogId });
  const save = (dialogId, patch, extra = {}, id = creatorId) => dialogs.updateCrmProfile({
    creatorId: id, dialogId, patch, baseRevision: 0, intentId: commandId(), ...extra,
  });
  const dialogId = "218100";
  try {
    open();
    assert.equal(await client.ready(), true);
    const initial = await get(dialogId);
    assert.equal(initial.ok, true);
    assert.equal(initial.profile.revision, 0);
    const firstInput = { creatorId, dialogId, patch: { preferredName: "Initial saved name" },
      appendNotes: ["Durable manual note"], baseRevision: 0, intentId: commandId() };
    const first = await dialogs.updateCrmProfile(firstInput);
    const replay = await dialogs.updateCrmProfile(firstInput);
    assert.equal(replay.profile.revision, first.profile.revision);
    assert.equal(replay.profile.notesManual.filter(x => x === "Durable manual note").length, 1);
    const receipt = await dialogs.getCrmIntentStatus({ creatorId, dialogId, intentId: firstInput.intentId });
    assert.equal(receipt.status, "COMMITTED");
    record("Current Main + ConversationClient + native SQLite journal + HTTP receipt replay is exactly once", true,
      { revision: first.profile.revision, noteCount: replay.profile.notesManual.length, receipt });

    const conflictId = commandId();
    await assert.rejects(save(dialogId, { preferredName: "Stale overwrite" }, { intentId: conflictId, fieldBaseRevisions: { preferredName: 0 } }),
      error => error.code === "CRM_EDIT_CONFLICT" ||
        (error.code === "CONVERSATION_COMMAND_OUTCOME_UNKNOWN" && error.cause?.code === "CRM_EDIT_CONFLICT"));
    const rejected = await dialogs.getCrmIntentStatus({ creatorId, dialogId, intentId: conflictId });
    assert.equal(rejected.status, "REJECTED");
    const independent = await save(dialogId, { fanCity: "Kyiv" }, { fieldBaseRevisions: { fanCity: 0 } });
    assert.equal(independent.profile.preferredName, "Initial saved name");
    assert.equal(independent.profile.fanCity, "Kyiv");
    record("Same-field stale write is rejected durably; another unchanged field may commit", true, { rejected });

    const boundaries = Array.from({ length: 20 }, (_, i) => `Boundary ${i}: ${"x".repeat(900)}`);
    const large = await save("218150", { boundaries });
    assert.deepEqual(large.profile.boundaries, boundaries);
    let campaignPage = null, campaignError = null;
    try { campaignPage = await dialogs.campaignAudienceProfiles.readPage({ creatorId }); }
    catch (error) { campaignError = { code: error.code || error.message, status: error.status }; }
    record("A valid saved CRM profile remains readable by current Campaign page contract",
      campaignPage?.rows.some(row => row.dialogId === "218150" && row.profile.boundaries.length === 20),
      { patchBytes: Buffer.byteLength(JSON.stringify({ boundaries })), error: campaignError, rows: campaignPage?.rows.length });

    const renderer = path.join(desktop, "apps/desktop/renderer/src");
    const entry = path.join(scratch, "crm-renderer.ts"), script = path.join(scratch, "crm-renderer.js");
    fs.writeFileSync(entry, `import{DialogCrmSidecarRuntime}from${JSON.stringify(path.join(renderer, "tool-sidecar/modules/crm/lifecycle.ts"))};
import{createSidecarRuntimeHost}from${JSON.stringify(path.join(renderer, "tool-sidecar/runtime-host.ts"))};
let crm,host,owner;
async function rpc(name,input){const response=await window.actualRpc('dialogCrm.'+name,{...input,creatorId:owner.creatorId});if(response.error)throw Object.assign(Error(response.error.message),{code:response.error.code});return response.result;}
export async function mount(input){owner={...input};window.__NOD_TOOL_SIDECAR_CONTEXT__=owner;window.nodToolSidecar={copyText:async()=>({ok:true}),setSurfaceState(){}};host=createSidecarRuntimeHost();crm=new DialogCrmSidecarRuntime(host,Object.fromEntries(['getPanel','getIntentStatus','updateProfile','analyzeProfile','generateReplies'].map(name=>[name,input=>rpc(name,input)])));window.crmRuntime=crm;await crm.mount(owner);}
export function route(input){owner={...owner,...input};window.__NOD_TOOL_SIDECAR_CONTEXT__=owner;crm.refresh(owner);}
export function changed(id){crm.dataChanged(id);}
export function unmount(){crm?.destroy();host?.destroy();}
`);
    await load("esbuild").build({ entryPoints: [entry], outfile: script, bundle: true, platform: "browser", format: "iife",
      globalName: "ActualCrm", alias: { "@nod/shared": path.join(desktop, "packages/shared/src/index.ts") },
      nodePaths: [path.join(desktop, "node_modules")], plugins: [{ name: "inline-css", setup(build) {
        build.onResolve({ filter: /\.css\?inline$/ }, args => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -7)), namespace: "inline-css" }));
        build.onLoad({ filter: /.*/, namespace: "inline-css" }, args => ({ contents: fs.readFileSync(args.path, "utf8"), loader: "text" }));
      } }],
    });
    server = http.createServer((req, res) => {
      res.setHeader("Content-Type", req.url === "/app.js" ? "application/javascript" : "text/html");
      res.end(req.url === "/app.js" ? fs.readFileSync(script) : '<!doctype html><meta charset="utf-8"><style>body{background:#111318;color:#ddd;font:14px sans-serif}</style><main><h1>Current CRM acceptance</h1></main><script src="/app.js"></script>');
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const { default: chromium } = await import(pathToFileURL(runtime.resolve("@sparticuz/chromium")).href);
    browser = await runtime("playwright-core").chromium.launch({ executablePath: process.env.ONLINOD_CHROMIUM_PATH || await chromium.executablePath(), args: chromium.args, headless: true });
    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on("pageerror", error => errors.push(error.message));
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.route("**/*", route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
    await page.exposeFunction("actualRpc", async (method, input) => {
      rpcCalls.push({ method, input });
      try {
        if (rpcBefore) await rpcBefore(method, input);
        const handlers = m.createDialogCrmHandlers(dialogs);
        assert.ok(handlers[method], "Unknown CRM RPC " + method);
        const result = await handlers[method](input);
        if (rpcAfter) await rpcAfter(method, input, result);
        return { result };
      } catch (error) { return { error: { message: error.message, code: error.code } }; }
    });
    const owner = { url: `https://onlyfans.com/my/chats/chat/${dialogId}`, creatorId,
      storageScope: agencyId + ":" + deviceId, authorizationScope: auth.getAuthorizationScopeIncarnation(), tabId: "crm-acceptance", webContentsId: 1 };
    const field = name => page.locator(`[data-oncrm-field="${name}"]`);
    const action = name => page.locator(`.oncrm-footer [data-oncrm-action="${name}"]`);
    const ui = () => page.evaluate(() => ({ revision: window.crmRuntime.state.snapshot?.profile?.revision,
      name: window.crmRuntime.state.snapshot?.profile?.preferredName, creatorId: window.crmRuntime.state.snapshot?.creatorId,
      loading: window.crmRuntime.state.loading, error: window.crmRuntime.state.error, requestInFlight: window.crmRuntime.requestInFlight }));
    const openPanel = async () => {
      if (!(await page.evaluate(() => window.crmRuntime.state.open))) await page.locator('[data-onrail-id="crm"]').click();
      await until(async () => !(await ui()).loading && !(await ui()).requestInFlight, "CRM panel settled");
      await page.locator('[data-oncrm-details="profile"]').evaluate(el => { el.open = true; });
    };
    await page.goto(origin);
    await page.evaluate(input => ActualCrm.mount(input), owner);
    await openPanel();
    await field("preferredName").fill("Manual UI name");
    await page.locator('[data-oncrm-tab="notes"]').click();
    await page.locator('[data-oncrm-tab="profile"]').click();
    await action("refresh").click();
    await until(async () => !(await ui()).loading, "Refresh preserves draft");
    await page.evaluate(() => { window.crmRuntime.suspend(); window.crmRuntime.resume(); });
    await until(async () => !(await ui()).loading, "Resume preserves draft");
    assert.equal(await field("preferredName").inputValue(), "Manual UI name");
    await action("save").click();
    await until(async () => !(await ui()).loading, "Initial UI save");
    assert.equal((await get(dialogId)).profile.preferredName, "Manual UI name");
    await page.setViewportSize({ width: 1440, height: 720 });
    const footerFits = await page.locator(".oncrm-footer").evaluate(el => { const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight; });
    assert.equal(footerFits, true);
    await page.setViewportSize({ width: 1440, height: 900 });
    record("Actual CRM DOM preserves draft across tabs, refresh and suspend/resume; footer fits 720px", true);

    // Earlier accepted fixes must survive this pass: editing again during ACK.
    const ackEntered = deferred(), ackRelease = deferred();
    rpcAfter = async method => { if (method === "dialogCrm.updateProfile") { ackEntered.resolve(); await ackRelease.promise; } };
    await field("preferredName").fill("First in-flight edit");
    await action("save").click(); await ackEntered.promise;
    await field("preferredName").fill("Newer in-flight edit");
    rpcAfter = null; ackRelease.resolve();
    await until(async () => !(await ui()).loading, "Delayed save ACK");
    assert.equal(await field("preferredName").inputValue(), "Newer in-flight edit");
    const beforeNextClick = rpcCalls.filter(call => call.method === "dialogCrm.updateProfile").length;
    await action("save").click(); await wait(100);
    await until(async () => !(await ui()).loading, "Save newer edit");
    const afterNextClick = rpcCalls.filter(call => call.method === "dialogCrm.updateProfile").length;
    const nextName = (await get(dialogId)).profile.preferredName;
    record("The first Save click after a delayed ACK commits newer focused input",
      afterNextClick === beforeNextClick + 1 && nextName === "Newer in-flight edit",
      { beforeNextClick, afterNextClick, serverName: nextName, ui: await ui() });
    if (nextName !== "Newer in-flight edit") {
      await page.locator(".oncrm-caption").click(); await wait(50);
      await action("save").click();
      await until(async () => (await get(dialogId)).profile.preferredName === "Newer in-flight edit", "Save newer edit after explicit blur");
      await until(async () => !(await ui()).loading, "Retry newer edit settled");
    }

    // The in-body quick-note action has a separate activation path from the
    // fixed footer. A deferred ACK render must not consume the next real click.
    const noteEntered = deferred(), noteRelease = deferred();
    const quickNote = page.locator('.oncrm-save-note[data-oncrm-action="save"]');
    rpcAfter = async method => { if (method === "dialogCrm.updateProfile") { noteEntered.resolve(); await noteRelease.promise; } };
    await field("manualNote").fill("First quick note while ACK is held");
    await quickNote.click(); await noteEntered.promise;
    await field("manualNote").fill("Second quick note entered before ACK");
    rpcAfter = null; noteRelease.resolve();
    await until(async () => !(await ui()).loading, "Quick-note ACK");
    assert.equal(await field("manualNote").inputValue(), "Second quick note entered before ACK");
    const beforeQuickClick = rpcCalls.filter(call => call.method === "dialogCrm.updateProfile").length;
    await quickNote.click(); await wait(100);
    await until(async () => !(await ui()).loading, "Second quick note click");
    const afterQuickClick = rpcCalls.filter(call => call.method === "dialogCrm.updateProfile").length;
    const quickSnapshot = await get(dialogId);
    record("The first Add note click after a delayed ACK commits the newer note exactly once",
      afterQuickClick === beforeQuickClick + 1 && quickSnapshot.profile.notesManual.filter(note => note === "Second quick note entered before ACK").length === 1,
      { beforeQuickClick, afterQuickClick, firstNoteCount: quickSnapshot.profile.notesManual.filter(note => note === "First quick note while ACK is held").length,
        secondNoteCount: quickSnapshot.profile.notesManual.filter(note => note === "Second quick note entered before ACK").length });
    if (afterQuickClick === beforeQuickClick) {
      await page.locator(".oncrm-caption").click(); await wait(50); await quickNote.click();
      await until(async () => (await get(dialogId)).profile.notesManual.includes("Second quick note entered before ACK"), "Quick note after explicit blur");
      await until(async () => !(await ui()).loading, "Quick note retry settled");
    }

    // Capture a genuine old server snapshot during an action, deliver it after ACK.
    const updateEntered = deferred(), updateRelease = deferred(), readEntered = deferred(), readRelease = deferred();
    let staleRevision;
    rpcBefore = async method => { if (method === "dialogCrm.updateProfile") { updateEntered.resolve(); await updateRelease.promise; } };
    rpcAfter = async (method, _input, result) => { if (method === "dialogCrm.getPanel") { staleRevision = result.profile.revision; readEntered.resolve(); await readRelease.promise; } };
    await field("preferredName").fill("Accepted after background read");
    await action("save").click(); await updateEntered.promise;
    await page.evaluate(id => ActualCrm.changed(id), dialogId); await readEntered.promise;
    rpcBefore = null; updateRelease.resolve();
    await until(async () => !(await ui()).loading, "Mutation ACK before stale read");
    const acknowledged = await ui();
    rpcAfter = null; readRelease.resolve();
    await until(async () => !(await ui()).requestInFlight, "Stale read delivered");
    const afterStaleRead = await ui();
    record("A delayed background read cannot roll back a confirmed save or its next edit baseline",
      afterStaleRead.revision === acknowledged.revision && afterStaleRead.name === "Accepted after background read",
      { staleRevision, acknowledged, afterStaleRead });
    await page.screenshot({ path: path.join(output, "crm-after-stale-read.png"), fullPage: true });
    await action("refresh").click(); await until(async () => !(await ui()).loading, "Recover baseline observation");

    await page.locator('[data-oncrm-tab="notes"]').click();
    await field("manualNote").fill("One note despite lost HTTP response and both restarts");
    loseNextSave = true;
    await action("save").click(); await until(async () => !(await ui()).loading, "Lost save response");
    assert.ok(lostCommand);
    assert.ok((await field("manualNote").inputValue()).includes("One note"));
    const beforeReopen = await client.listRecovery({});
    results.lostResponse.recoveryBeforeReopen = beforeReopen;
    await dialogs.destroy(); dialogs = null;
    await f.stop("SIGKILL"); await f.boot(); publish(); open();
    holdLostRecovery = false;
    await page.reload(); await page.evaluate(input => ActualCrm.mount(input), owner); await openPanel();
    const recovered = await get(dialogId);
    const recoveredReceipt = await dialogs.getCrmIntentStatus({ creatorId, dialogId, intentId: lostCommand });
    assert.equal(recoveredReceipt.status, "COMMITTED");
    assert.equal(recovered.profile.notesManual.filter(note => note === "One note despite lost HTTP response and both restarts").length, 1);
    assert.equal(await page.evaluate(() => window.crmRuntime.view.pendingEdits()), null);
    record("Lost HTTP response recovers the same receipt after Backend SIGKILL, Main journal reopen and renderer reload", true,
      { commandId: lostCommand, receipt: recoveredReceipt, matchingNotes: 1 });

    // An ACK closes its original draft, but cannot publish into a different creator.
    const otherId = creatorIds.find(id => id !== creatorId);
    await save(dialogId, { preferredName: "Second creator profile" }, {}, otherId);
    const scopeEntered = deferred(), scopeRelease = deferred();
    rpcAfter = async method => { if (method === "dialogCrm.updateProfile") { scopeEntered.resolve(); await scopeRelease.promise; } };
    await field("preferredName").fill("First creator accepted while navigating");
    await action("save").click(); await scopeEntered.promise;
    await page.evaluate(input => ActualCrm.route(input), { creatorId: otherId });
    await until(async () => (await ui()).creatorId === otherId && !(await ui()).loading, "Switch creator during ACK");
    rpcAfter = null; scopeRelease.resolve(); await wait(100);
    assert.equal((await ui()).name, "Second creator profile");
    await page.evaluate(input => ActualCrm.route(input), { creatorId });
    await until(async () => (await ui()).creatorId === creatorId && !(await ui()).loading, "Return to original creator");
    assert.equal((await ui()).name, "First creator accepted while navigating");
    record("Late ACK settles original creator draft without publishing into another creator", true);

    // A read cannot cross a current-authorization transition, even with a real response.
    const authEntered = deferred(), authRelease = deferred();
    fetchAfter = async body => { if (body?.target === "crmProfiles" && body?.method === "getPanelSnapshot") { authEntered.resolve(); await authRelease.promise; } };
    const crossing = get("218199").then(value => ({ value }), error => ({ error: error.code || error.message }));
    await authEntered.promise; authority.quarantine("Controlled authorization transition");
    fetchAfter = null; authRelease.resolve();
    const authResult = await crossing; assert.ok(authResult.error);
    publish();
    record("An in-flight CRM read is fenced after the authorization snapshot changes", true, authResult);

    // Reach the real history-unavailable projection without mocking a snapshot.
    if (f.databaseUrls.dialogs) {
      const { PrismaClient } = backendLoad("@prisma/client");
      const db = new PrismaClient({ datasources: { db: { url: f.databaseUrls.dialogs } } });
      await db.$executeRawUnsafe("ALTER TABLE dialog_archive_scope RENAME TO dialog_archive_scope_unavailable");
      try {
        await page.evaluate(input => ActualCrm.route(input), { url: "https://onlyfans.com/my/chats/chat/218198" });
        await until(async () => await page.evaluate(() => window.crmRuntime.state.snapshot?.dialogId === "218198" && !window.crmRuntime.state.loading), "Unavailable history snapshot");
        const snapshot = await page.evaluate(() => window.crmRuntime.state.snapshot);
        assert.equal(snapshot.history.available, false);
        await page.locator('[data-oncrm-tab="stats"]').click();
        const offered = await page.locator(".oncrm-line").filter({ has: page.locator("span", { hasText: "Предложено PPV" }) }).locator("b").textContent();
        record("Unavailable dialog history is shown as unavailable, never a fabricated USD zero", offered === "—",
          { history: snapshot.history, offered, stats: snapshot.stats });
        await page.screenshot({ path: path.join(output, "crm-history-unavailable.png"), fullPage: true });
      } finally {
        await db.$executeRawUnsafe("ALTER TABLE dialog_archive_scope_unavailable RENAME TO dialog_archive_scope");
        await db.$disconnect();
      }
    }
    assert.deepEqual(errors, []);
    results.crmDefects = checks.filter(check => !check.ok).map(check => check.name);
    results.crmConformant = results.crmDefects.length === 0;
    if (!baseline) assert.equal(results.crmDefects.length, 0, JSON.stringify(results.crmDefects));
    pass(baseline ? "Baseline current CRM workflow completed with recorded defects" : "Current CRM HTTP, native pending journal and actual renderer acceptance");
  } finally {
    for (const resolve of [...releases]) resolve();
    rpcBefore = rpcAfter = fetchAfter = null; holdLostRecovery = false;
    if (page) { try { await page.evaluate(() => ActualCrm.unmount()); } catch {} }
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
    if (dialogs) await dialogs.destroy();
    await coordinator.destroy(); await computeWorker.close();
    clearInterval(renewal); authority.destroy(); globalThis.fetch = originalFetch;
    results.crmHttpRequests = requests;
    results.crmRpcCalls = rpcCalls;
    fs.writeFileSync(path.join(output, "crm-workflow-log.json"), JSON.stringify({ logs, errors, checks }, null, 2));
  }
};
