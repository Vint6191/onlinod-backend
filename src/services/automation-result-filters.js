"use strict";

// Result filters never change the durable execution status. JSON key absence is
// significant: Prisma NOT over a missing path can otherwise drop normal rows.
function notCode(field, code) {
  return { OR: [{ [field]: null }, { [field]: { not: code } }] };
}
function withoutMarker(key, value) {
  return { OR: [
    { result: { path: [key], equals: require("@prisma/client").Prisma.AnyNull } },
    { result: { path: [key], not: value } },
  ] };
}

function alreadyLikedWhere() {
  return { status: "COMPLETED", actionType: "LIKE_POST", OR: [
    { failureCode: "already_liked" },
    { result: { path: ["code"], equals: "already_liked" } },
    { result: { path: ["validationCode"], equals: "already_liked" } },
  ] };
}

function freshLikeWhere() {
  return { status: "COMPLETED", actionType: "LIKE_POST", AND: [
    notCode("failureCode", "already_liked"),
    withoutMarker("code", "already_liked"),
    withoutMarker("validationCode", "already_liked"),
  ] };
}

function knownFailureWhere() {
  return { status: "FAILED", AND: [
    notCode("failureCode", "outcome_unresolved_do_not_retry"),
    withoutMarker("outcomeState", "UNRESOLVED_DO_NOT_RETRY"),
  ] };
}

function historyStatusWhere(status) {
  if (status === "UNKNOWN") return { status: "FAILED", OR: [
    { failureCode: "outcome_unresolved_do_not_retry" },
    { result: { path: ["outcomeState"], equals: "UNRESOLVED_DO_NOT_RETRY" } },
  ] };
  if (status === "ALREADY_LIKED") return alreadyLikedWhere();
  if (status === "FAILED") return knownFailureWhere();
  if (status === "COMPLETED") return { status, OR: [{ actionType: { not: "LIKE_POST" } }, freshLikeWhere()] };
  return { status };
}

module.exports = { freshLikeWhere, historyStatusWhere, knownFailureWhere, withoutMarker };
