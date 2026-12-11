"use strict";

const { createHash } = require("node:crypto");

const EXACT_OF_RECEIPT_PROTOCOL = "EXACT_OF_RECEIPT_V1";
const EXACT_RECEIPT_KINDS = Object.freeze(["MASS_QUEUE_CREATE", "VAULT_RELAY_SEND", "CUSTOM_RELAY_SEND", "VAULT_CREATE_LIST"]);
const BINDING_FIELDS = Object.freeze(["writeId", "agencyId", "creatorId", "userId", "deviceId", "kind", "requestKey", "payloadFingerprint", "writeCommitRevision"]);
// V1 clients already journaled unbounded diagnostic strings. Keep the existing
// HTTP transport budget for those immutable receipts; newer clients bound and
// sanitize diagnostics before their first local journal write.
const UNKNOWN_RESULT_MAX_BYTES = 2 * 1024 * 1024;

function invalid(message) {
  throw Object.assign(new Error(message), { code: "EXACT_RECEIPT_INVALID", status: 400 });
}
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exactKeys(value, allowed, label) {
  if (!record(value) || Object.keys(value).some(key => !allowed.includes(key))) invalid(`Invalid ${label} fields`);
}
function identity(value, max = 180) { return typeof value === "string" && value.length > 0 && value === value.trim() && value.length <= max; }
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}
function exactReceiptDigest(receipt) {
  return createHash("sha256").update(JSON.stringify(stable(receipt))).digest("hex");
}
function sameExactReceiptBinding(left, right) {
  return record(left) && record(right) && BINDING_FIELDS.every(key => left[key] === right[key]);
}
function validateExactReceipt(receipt) {
  exactKeys(receipt, ["protocol", "binding", "outcome", "providerStatus", "result", "providerResponse"], "receipt");
  if (receipt.protocol !== EXACT_OF_RECEIPT_PROTOCOL) invalid("Unsupported exact receipt protocol");
  const binding = receipt.binding;
  exactKeys(binding, BINDING_FIELDS, "receipt binding");
  for (const field of BINDING_FIELDS.filter(field => field !== "writeCommitRevision")) {
    if (!identity(binding[field], field === "requestKey" ? 500 : field === "payloadFingerprint" ? 200 : 180)) invalid(`Invalid receipt binding ${field}`);
  }
  if (!EXACT_RECEIPT_KINDS.includes(binding.kind) || !Number.isSafeInteger(binding.writeCommitRevision) || binding.writeCommitRevision < 1) invalid("Invalid physical write binding");
  if (!["PROVEN_SUCCESS", "OBSERVED_UNKNOWN"].includes(receipt.outcome)) invalid("Unsupported exact receipt outcome");
  if (!Number.isInteger(receipt.providerStatus) || (receipt.providerStatus !== 0 && (receipt.providerStatus < 100 || receipt.providerStatus > 599))) invalid("Invalid observed provider status");
  if (!record(receipt.result)) invalid("Exact result must be an object");
  if (receipt.outcome === "OBSERVED_UNKNOWN") {
    // No endpoint/status pair currently has an independently established strong
    // no-effect contract. HTTP errors are observations, not resend authority.
    exactKeys(receipt.result, ["code", "error"], "unknown result");
    if (Object.hasOwn(receipt.result, "code") && typeof receipt.result.code !== "string") invalid("Invalid unknown diagnostic code");
    // Existing Desktop producers persisted error:null when no text was present.
    if (Object.hasOwn(receipt.result, "error") && receipt.result.error !== null && typeof receipt.result.error !== "string") invalid("Invalid unknown diagnostic error");
    if (Buffer.byteLength(JSON.stringify(receipt.result), "utf8") > UNKNOWN_RESULT_MAX_BYTES) invalid("Unknown result diagnostics exceed the V1 transport budget");
  } else {
    if (receipt.providerStatus < 200 || receipt.providerStatus >= 300) invalid("Success requires an actual successful provider response");
    if (binding.kind === "MASS_QUEUE_CREATE") {
      exactKeys(receipt.result, ["queueId"], "MASS result");
      if (!identity(receipt.result.queueId)) invalid("Exact queueId is required");
    } else if (binding.kind === "VAULT_CREATE_LIST") {
      exactKeys(receipt.result, ["folderId", "list"], "Vault list result");
      if (!identity(receipt.result.folderId)) invalid("Exact folderId is required");
      if (receipt.result.list !== undefined && (!record(receipt.result.list) || receipt.result.list.id !== receipt.result.folderId)) invalid("Returned list must match the exact folderId");
    } else {
      exactKeys(receipt.result, ["mediaId", "messageId", "mediaType", "mediaIsReady"], "relay result");
      if (!identity(receipt.result.mediaId)) invalid("Exact mediaId is required");
      if (receipt.result.messageId != null && !identity(receipt.result.messageId)) invalid("Invalid exact messageId");
      if (receipt.result.mediaType != null && !identity(receipt.result.mediaType, 80)) invalid("Invalid exact media type");
      if (receipt.result.mediaIsReady != null && typeof receipt.result.mediaIsReady !== "boolean") invalid("Invalid exact media readiness");
    }
  }
  if (receipt.providerResponse !== undefined) {
    const encoded = JSON.stringify(receipt.providerResponse);
    if (encoded === undefined || Buffer.byteLength(encoded) > 64 * 1024) invalid("Optional provider response metadata must be bounded explicitly");
    if (record(receipt.providerResponse) && receipt.providerResponse.truncated === true
        && !/^[a-f0-9]{64}$/.test(receipt.providerResponse.fullBodyHash || "")) invalid("Truncated response metadata requires its full body hash");
  }
  return receipt;
}

module.exports = { EXACT_OF_RECEIPT_PROTOCOL, EXACT_RECEIPT_KINDS, exactReceiptDigest, sameExactReceiptBinding, validateExactReceipt };
