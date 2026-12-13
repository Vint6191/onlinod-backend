"use strict";
const { validateAutomationPatch } = require("./automation-settings-contract");

function automationSearch(value, scope = "search") {
  if (value == null || value === "") return "";
  validateAutomationPatch(scope, { query: value });
  return value.trim();
}

module.exports = { automationSearch };
