"use strict";
const { AUTOMATION_RULES, automationDefaults } = require("./automation-settings-contract");

// Tolerate historical data on reads, including pre-product pacing. This
// projection is never used to accept writes. No repair is persisted here.
function readAutomationSettings(section, stored) {
  const values = automationDefaults(section);
  const rules = AUTOMATION_RULES[section];
  for (const [key, rule] of Object.entries(rules)) {
    const value = stored?.[key];
    if (value == null) continue;
    if (rule.type === "boolean") values[key] = value === true;
    if (rule.type === "number" && Number.isFinite(Number(value))) {
      const number = Math.floor(Number(value));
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
module.exports = { readAutomationSettings };
