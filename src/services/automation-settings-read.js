"use strict";
const { AUTOMATION_RULES, automationDefaults, validateAutomationFields } = require("./automation-settings-contract");

// Tolerate historical data on reads, including pre-product pacing. This
// projection is never used to accept writes. No repair is persisted here.
function readAutomationSettings(section, stored) {
  const values = automationDefaults(section);
  const rules = AUTOMATION_RULES[section];
  for (const [key, rule] of Object.entries(rules)) {
    const value = stored?.[key];
    if (value == null) continue;
    if (rule.type === "boolean") values[key] = value === true;
    if (rule.type === "number") {
      // A non-primitive left by an old client can even shadow toString.
      let parsed;
      try { parsed = Number(value); } catch { continue; }
      if (!Number.isFinite(parsed)) continue;
      const number = Math.floor(parsed);
      // Old Alpha Bumps configs below the supported interval used the
      // ordinary maximum default. Supported 15–30s values are now exact.
      if (section === "bumps" && key === "maximumIntervalMs" && number < rule.min) continue;
      values[key] = Math.max(rule.min, Math.min(rule.max, number));
    }
  }
  for (const [key, rule] of Object.entries(rules)) {
    if (rule.minField) values[key] = Math.max(values[key], values[rule.minField]);
  }
  return values;
}
// Inspect the persisted fields, not the tolerant projection used by jobs.
// Only add the editor diagnostics to the API. No unknown fields, malformed
// strings or private metadata can be reflected into notices or audit rows.
function settingsIssues(section, stored, effective) {
  const rules = AUTOMATION_RULES[section];
  const issues = [];
  for (const [field, rule] of Object.entries(rules)) {
    const present = Object.hasOwn(stored ?? {}, field);
    if (!present && !rule.minField) continue;
    const value = present ? stored[field] : rule.default;
    const lower = rule.minField ? effective[rule.minField] : rule.min;
    let code;
    try {
      validateAutomationFields(section, { [field]: value });
      // A valid persisted maximum can still be below the effective minimum.
      // A missing partner participates as its default in a strict patch.
      if (!rule.minField || value >= lower) continue;
      code = "AUTOMATION_SETTING_PAIR";
    } catch (error) {
      if (!["AUTOMATION_SETTING_RANGE", "AUTOMATION_SETTING_TYPE", "AUTOMATION_SETTING_ENCODING"].includes(error.code)) throw error;
      code = typeof value !== rule.type ? "AUTOMATION_SETTING_TYPE" : error.code;
    }
    const safe = typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
    issues.push({
      field, code, stored: present && safe ? value : null, effective: effective[field],
      ...(!present ? { missing: true } : {}),
      range: { min: lower, max: rule.max, step: rule.step, unit: rule.storedUnit, scale: rule.scale, displayUnit: rule.unit },
    });
  }
  return issues;
}

function editorDiagnostics(section, stored, effective) {
  const issues = settingsIssues(section, stored, effective);
  return issues.length ? { settingsIssues: issues } : {};
}

// Public command projection. Use exactly the same projection for commit and
// replay. Old incompatible receipts follow the standard resultUnavailable path.
function editorControl(row) {
  const section = row.scopeKey === "workspace" ? "workspace" : row.moduleKey;
  if (!section) return row;
  const settings = readAutomationSettings(section, row.settings);
  return { ...row, settings, ...editorDiagnostics(section, row.settings, settings) };
}

module.exports = { readAutomationSettings, settingsIssues, editorDiagnostics, editorControl };
