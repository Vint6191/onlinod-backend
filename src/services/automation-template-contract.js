"use strict";

const { AUTOMATION_RULES, automationDefaults, validateAutomationPatch } = require("./automation-settings-contract");
const { compactJson } = require("./server-store-utils");

const bump = AUTOMATION_RULES.bumpTemplate;
const sfs = AUTOMATION_RULES.sfsTemplate;
const bumpDefaults = automationDefaults("bumpTemplate");
const sfsDefaults = automationDefaults("sfsTemplate");
const sectionFor = type => type === "sfs_comment" ? "sfsTemplate" : type === "bump_online" ? "bumpTemplate" : null;
function knownSettings(section, values) {
  return Object.fromEntries(Object.entries(values ?? {}).filter(([key]) => Object.hasOwn(AUTOMATION_RULES[section], key)));
}

// Metadata still uses the ordinary redacting serializer. A template must not
// silently lose its settings when that serializer refuses an oversized object.
function taskOptions(section, values) {
  const input = values ?? {};
  if (section) validateAutomationPatch(section, knownSettings(section, input));
  const output = compactJson(input, 8000);
  if (section && Object.keys(knownSettings(section, input)).some(key => output[key] !== input[key])) {
    throw Object.assign(new Error("Template settings did not fit. Remove unnecessary metadata."), {
      status: 400, code: "AUTOMATION_TEMPLATE_SETTINGS_TOO_LARGE",
    });
  }
  return output;
}

function templateTitle(section, title) {
  const fallback = section === "bumpTemplate" ? "Bump" : "SFS comment";
  return validateAutomationPatch(section, { title: title ?? fallback }).title;
}

// SFS text is durable content. Do not pass it through compactJson's diagnostic
// 2k string or serialized size limits. Allow only text and the fixed SFS shape.
function sfsContent(input) {
  const message = input.commentText ?? input.messageText ?? input.text ?? "";
  validateAutomationPatch("sfsTemplate", { message });
  if (!message.trim()) throw Object.assign(new Error("Comment text is required"), {
    status: 400, code: "SFS_COMMENT_TEXT_REQUIRED",
  });
  return {
    schemaVersion: 1, templateType: "sfs_comment", commentText: message,
    media: [], price: 0, currency: "USD",
  };
}

function sfsRules(input) {
  const rules = input.rules ?? {};
  const patch = {};
  for (const key of ["dailyUseLimit", "weight"]) {
    // Earlier clients send edited top-level values alongside the previous rules.
    if (input[key] !== undefined || rules[key] !== undefined)
      patch[key] = input[key] !== undefined ? input[key] : rules[key];
  }
  if (rules.forbidSameTemplateBackToBack !== undefined) patch.forbidSameTemplateBackToBack = rules.forbidSameTemplateBackToBack;
  const { dailyUseLimit, weight, forbidSameTemplateBackToBack } = validateAutomationPatch("sfsTemplate", patch);
  return { dailyUseLimit, weight, forbidSameTemplateBackToBack };
}

module.exports = { bump, sfs, bumpDefaults, sfsDefaults, sectionFor, taskOptions, templateTitle, sfsContent, sfsRules };
