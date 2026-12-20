"use strict";

const { createHash } = require("node:crypto");
const { audit } = require("./audit-service");
const { AUTOMATION_RULES } = require("./automation-settings-contract");
const { readAutomationSettings, settingsIssues } = require("./automation-settings-read");

const sha256 = text => createHash("sha256").update(text).digest("hex");

// Never serialize a command, client-supplied metadata, provider data or media
// URLs. Only a short prefix of ordinary prose can leave the text field.
// Suppress the entire prefix for credential-like or structured content.
function textSummary(input) {
  const text = typeof input === "string" ? input : "";
  const result = { length: text.length, sha256: sha256(text) };
  if (/(?:token|cookie|bearer|authorization|password|secret|session|csrf|signature|credential|provider|api[-_ ]?key|private|key|raw|токен|куки|ключ|парол|секрет|ответ провайдера|[=:\/{}@%_]|[a-z0-9+-]{20,})/iu.test(text)) return result;
  const preview = Array.from(text.trim()).slice(0, 64).join("");
  if (/^[\p{L}\p{M}\s,.!?…'’«»—–-]+$/u.test(preview)) result.preview = preview;
  return result;
}

function controlValues(scope, moduleKey, row) {
  if (scope === "creator") return { enabled: row?.enabled !== false };
  const values = readAutomationSettings(scope === "workspace" ? "workspace" : moduleKey, row?.settings);
  values.enabled = scope === "workspace" ? row?.enabled !== false : row?.enabled === true && values.enabled === true;
  return values;
}

function templateValues(task) {
  if (!task) return {};
  const bump = task.type === "bump_online";
  const section = bump ? "bumpTemplate" : "sfsTemplate";
  const config = task.config || {};
  const result = {
    title: textSummary(task.title),
    templateText: textSummary(bump ? config.messageText : config.commentText),
    enabled: task.enabled === true,
    trashed: !!task.deletedAt || task.status === "deleted",
  };
  for (const [key, field] of Object.entries(AUTOMATION_RULES[section])) {
    if (["enabled", "message", "title", "mediaCount"].includes(key)) continue;
    const value = key === "price" || key === "lockedText" ? config[key] : task.rules?.[key] ?? task.triggers?.[key];
    if (typeof value === field.type && (field.type === "boolean" || Number.isFinite(value))) result[key] = value;
  }
  if (bump) {
    const ids = Array.isArray(config.media) ? config.media.map(item => String(item?.id ?? "")) : [];
    result.mediaCount = ids.length;
    result.mediaDigest = sha256(JSON.stringify(ids));
  }
  return result;
}

async function recordAutomationChange({ db, agencyId, userId, scope, previous, current }) {
  const object = current || previous;
  const template = scope === "template";
  const moduleKey = template ? (object.type === "bump_online" ? "bumps" : "sfs") : object.moduleKey;
  const values = template ? templateValues : row => controlValues(scope, moduleKey, row);
  const old = values(previous), next = values(current);
  const before = {}, after = {};
  for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (JSON.stringify(old[key]) === JSON.stringify(next[key])) continue;
    before[key] = old[key] ?? null;
    after[key] = next[key] ?? null;
  }
  // A correction can leave the applied value unchanged (e.g. 11 s -> 30 s).
  // Record only fixed allowlisted fields, never a malformed raw settings blob.
  const repairedFields = [];
  if (!template && scope !== "creator" && previous && current) {
    const section = scope === "workspace" ? "workspace" : moduleKey;
    const unresolved = new Set(settingsIssues(section, current.settings, next).map(i => i.field));
    for (const issue of settingsIssues(section, previous.settings, old)) {
      if (unresolved.has(issue.field)) continue;
      repairedFields.push(issue.field);
      before[issue.field] = issue.stored;
      after[issue.field] = next[issue.field] ?? null;
    }
  }
  if (!Object.keys(after).length) return;
  const metadata = { creatorId: object.creatorId, moduleKey, before, after };
  if (repairedFields.length) metadata.repairedFields = repairedFields;
  const event = {
    agencyId, actorUserId: userId, action: template ? "automation.template.updated" : "automation.control.updated",
    targetType: scope, targetId: template ? object.id : object.creatorId || agencyId, metadata,
  };
  // Reserve 1 KiB for server-generated id/time and JSONB separators. The
  // closed set of numeric/boolean fields and summaries normally fits in 3 KiB.
  if (Buffer.byteLength(JSON.stringify(event)) > 7 * 1024) {
    throw Object.assign(new Error("Automation audit entry too large"), { code: "AUTOMATION_AUDIT_SIZE", status: 409 });
  }
  await audit({ db, required: true, ...event });
}

module.exports = { recordAutomationChange };
