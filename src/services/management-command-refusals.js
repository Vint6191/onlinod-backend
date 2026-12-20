"use strict";

// Only these business outcomes can permanently close an attempt. The durable
// marker stores codes and known field names, never operator values or text.
const workspaceFields = {
  SETTINGS_TIMEZONE_INVALID: ["timezone", "Timezone must be a valid IANA timezone"],
  SETTINGS_VAULT_UPLOAD_RECIPIENT_INVALID: [
    "vaultUploadRecipient",
    "Enter a valid Vault recipient username or numeric user ID",
  ],
  SETTINGS_WORKSPACE_NAME_REQUIRED: ["name", "Workspace name is required"],
  SETTINGS_WORKSPACE_NAME_TOO_LONG: ["name", "Workspace name cannot exceed 120 characters"],
  SETTINGS_TIME_FORMAT_INVALID: ["timeFormat", "Unsupported time format"],
  SETTINGS_DATE_FORMAT_INVALID: ["dateFormat", "Unsupported date format"],
};
const conflicts = {
  "workspace.update": "SETTINGS_WORKSPACE_VERSION_CONFLICT",
  "account.profile": "SETTINGS_PROFILE_VERSION_CONFLICT",
  "creator.avatar": "AVATAR_REVISION_CHANGED",
  "account.avatar": "AVATAR_REVISION_CHANGED",
  "automation.control": "CONTROL_VERSION_CONFLICT",
};
function canDecline(action) {
  return Object.hasOwn(conflicts, action);
}

function businessFailure(command, code, field) {
  const { action, payload } = command;
  if (!canDecline(action) || typeof code !== "string") return null;
  if (code === conflicts[action])
    return { code, status: 409, message: "The saved version changed. Refresh and review your edit." };
  if (action === "workspace.update" && Object.hasOwn(workspaceFields, code)) {
    const [name, message] = workspaceFields[code];
    return { code, status: 400, field: name, message };
  }
  if (action.endsWith(".avatar") && ["AVATAR_INVALID", "AVATAR_PIXEL_LIMIT"].includes(code))
    return {
      code,
      status: 400,
      field: "avatar",
      message:
        code === "AVATAR_INVALID"
          ? "Invalid profile image. Choose a readable JPEG, PNG or WebP."
          : "Profile image exceeds the pixel limit.",
    };
  if (
    action === "automation.control" &&
    ["AUTOMATION_SETTING_RANGE", "AUTOMATION_SETTING_PAIR", "AUTOMATION_SETTING_TYPE"].includes(code)
  ) {
    const rules = require("./automation-settings-contract").AUTOMATION_RULES;
    const key = payload.scope === "workspace" ? "workspace" : payload.moduleKey;
    if (
      typeof field !== "string" ||
      !(
        field === "enabled" ||
        field === "settings" ||
        (Object.hasOwn(rules, key) && Object.hasOwn(rules[key], field))
      )
    )
      return null;
    return { code, status: 400, field, message: "Check the value of " + field + " in Automation settings." };
  }
  return null;
}

function schemaFailure(command, issues) {
  // Any unknown key, missing/malformed revision or bad envelope is an ordinary
  // schema error. Never use a business refusal to admit a malformed command.
  if (!issues.length) return null;
  const fields = issues.map((issue) => issue.path.length === 1 && issue.path[0]);
  if (command.action === "automation.control" && fields.every((field) => field === "enabled" || field === "settings"))
    return businessFailure(command, "AUTOMATION_SETTING_TYPE", fields[0]);
  if (command.action !== "workspace.update") return null;
  const recognized = ["name", "timezone", "vaultUploadRecipient", "dateFormat", "timeFormat"];
  if (!fields.every((field) => recognized.includes(field))) return null;
  const first = fields[0];
  const code =
    first === "name" && issues[0].code === "too_big"
      ? "SETTINGS_WORKSPACE_NAME_TOO_LONG"
      : Object.keys(workspaceFields).find((k) => workspaceFields[k][0] === first);
  return businessFailure(command, code);
}
// Only constructed by the root owner after a successful commit.
class ManagementRefusal extends Error {
  constructor(command, rejection, range) {
    super(rejection.message);
    Object.assign(this, {
      code: rejection.code,
      status: rejection.status,
      field: rejection.field,
      commandId: command.commandId,
      action: command.action,
      final: true,
      retryable: false,
      range,
    });
  }
}
module.exports = { canDecline, businessFailure, schemaFailure, ManagementRefusal };
