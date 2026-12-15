"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const prismaPath = require.resolve("../prisma");
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: {} };
const { listTeamPendingDialogs, summarizePendingRows, summarizePendingWhere } = require("./team-pending-read-service");

function makeDb() {
  const rows = [
    {
      id: "p-1", agencyId: "agency-1", creatorId: "creator-1", dialogId: "fan-1", fanId: "fan-1", status: "PENDING",
      firstIncomingAt: new Date("2026-08-12T09:00:00.000Z"), lastIncomingAt: new Date("2026-08-12T09:02:00.000Z"), incomingCount: 3,
      firstIncomingMessageId: "m-1", lastIncomingMessageId: "m-3", firstSeenAt: new Date("2026-08-12T09:03:00.000Z"),
      firstSeenMemberId: "member-a", lastSeenAt: new Date("2026-08-12T09:04:00.000Z"), lastSeenMemberId: "member-a",
      ownerMemberId: "member-a", ownerAssignedAt: new Date("2026-08-12T09:04:00.000Z"), ownerReason: "DIALOG_SEEN", derivationVersion: "team_pending_v2", projectionState: "FULL",
    },
    {
      id: "p-2", agencyId: "agency-1", creatorId: "creator-1", dialogId: "fan-2", fanId: "fan-2", status: "PENDING",
      firstIncomingAt: new Date("2026-08-12T08:00:00.000Z"), lastIncomingAt: new Date("2026-08-12T08:00:00.000Z"), incomingCount: 1,
      ownerMemberId: null, derivationVersion: "team_pending_v2", projectionState: "INCOMPLETE_HISTORY",
    },
    {
      id: "p-3", agencyId: "agency-1", creatorId: "creator-2", dialogId: "fan-3", fanId: "fan-3", status: "PENDING",
      firstIncomingAt: new Date("2026-08-12T08:30:00.000Z"), lastIncomingAt: new Date("2026-08-12T08:30:00.000Z"), incomingCount: 2,
      ownerMemberId: "member-b", derivationVersion: "team_pending_v2", projectionState: "FULL",
    },
  ];
  return {
    teamPendingDialogState: {
      async findMany({ where, orderBy, take }) {
        let out = rows.filter((row) => {
          if (where.agencyId && row.agencyId !== where.agencyId) return false;
          if (where.status && row.status !== where.status) return false;
          if (where.creatorId?.in && !where.creatorId.in.includes(row.creatorId)) return false;
          if (Object.prototype.hasOwnProperty.call(where, "ownerMemberId")) {
            if (where.ownerMemberId === null && row.ownerMemberId !== null) return false;
            if (typeof where.ownerMemberId === "string" && row.ownerMemberId !== where.ownerMemberId) return false;
          }
          return true;
        });
        out.sort((a, b) => new Date(a.firstIncomingAt) - new Date(b.firstIncomingAt));
        return out.slice(0, take || out.length);
      },
    },
    agencyMember: {
      async findMany({ where }) {
        const members = [
          { id: "member-a", agencyId: "agency-1", assignedCreators: ["creator-1"], displayName: "Marina", deletedAt: null, user: { name: "Marina" } },
          { id: "member-b", agencyId: "agency-1", assignedCreators: ["creator-2"], displayName: "Nikita", deletedAt: null, user: { name: "Nikita" } },
        ];
        return members.filter((m) => m.agencyId === where.agencyId && where.id.in.includes(m.id));
      },
    },
    creatorAccount: {
      async findMany() { return [{ id: "creator-1", displayName: "Vilgelmina", username: "vilgelmina", avatarUrl: "https://img/creator.jpg" }]; },
    },
    creatorFan: {
      async findMany() { return [{
        creatorId: "creator-1", onlyFansUserId: "fan-1", username: "andrew", displayName: "Andrew", avatarUrl: "https://img/fan.jpg",
        identityObservedAt: new Date("2026-08-12T09:30:00.000Z"), identitySource: "SUBSCRIBER_DIRECTORY",
        relationshipCurrent: { fanSubscriptionActive: true, creatorFollowsFan: false, observedAt: new Date("2026-08-12T09:30:00.000Z"), source: "SUBSCRIBER_DIRECTORY" },
        valueCurrent: { platformReportedTotalSpendCents: 12345n, availability: "AVAILABLE", valueObservedAt: new Date("2026-08-12T09:30:00.000Z"), source: "SUBSCRIBER_DIRECTORY" },
      }]; },
    },
  };
}

test("pending read model is current-queue, creator-scoped and exposes evidence without message text", async () => {
  const now = new Date("2026-08-12T10:00:00.000Z");
  const payload = await listTeamPendingDialogs({ agencyId: "agency-1", allowedCreatorIds: ["creator-1"], limit: 100, now, db: makeDb() });
  assert.equal(payload.rows.length, 2);
  assert.equal(payload.summary.pendingDialogs, 2);
  assert.equal(payload.summary.pendingIncomingMessages, 4);
  assert.equal(payload.summary.unassignedDialogs, 1);
  assert.equal(payload.summary.seenDialogs, 1);
  assert.equal(payload.summary.incompleteHistoryDialogs, 1);
  assert.equal(payload.summary.historyCompleteness, "PARTIAL");
  assert.equal(payload.summary.olderThan15m, 2);
  assert.equal(payload.summary.olderThan60m, 2);
  assert.equal(payload.summary.oldestPendingSeconds, 2 * 60 * 60);
  const first = payload.rows.find((row) => row.id === "p-1");
  assert.equal(first.ownerMemberName, "Marina");
  assert.equal(first.creatorDisplayName, "Vilgelmina");
  assert.equal(first.creatorUsername, "vilgelmina");
  assert.equal(first.fanDisplayName, "Andrew");
  assert.equal(first.fanUsername, "andrew");
  assert.equal(first.fanAvatarUrl, "https://img/fan.jpg");
  assert.equal(first.platformIdentity.source, "SUBSCRIBER_DIRECTORY");
  assert.equal(first.relationship.fanSubscriptionActive, true);
  assert.equal(first.value.platformReportedTotalSpendCents, 12345);
  const incomplete = payload.rows.find((row) => row.id === "p-2");
  assert.equal(incomplete.projectionState, "INCOMPLETE_HISTORY", "public pending DTO must preserve incomplete-history state");
  assert.equal(Object.prototype.hasOwnProperty.call(payload.rows[0], "text"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(payload.rows[0], "messageText"), false);
});

test("member pending filter attributes only explicitly owned rows; unassigned stays team-level", async () => {
  const payload = await listTeamPendingDialogs({ agencyId: "agency-1", allowedCreatorIds: ["creator-1"], memberId: "member-a", now: new Date("2026-08-12T10:00:00.000Z"), db: makeDb() });
  assert.deepEqual(payload.rows.map((row) => row.id), ["p-1"]);
  assert.equal(payload.summary.pendingDialogs, 1);
  assert.equal(payload.summary.unassignedDialogs, 0);
});

test("summary counts pending dialogs separately from raw incoming message volume", () => {
  const rows = [
    { firstIncomingAt: new Date("2026-08-12T09:50:00.000Z"), incomingCount: 5, ownerMemberId: null },
    { firstIncomingAt: new Date("2026-08-12T09:00:00.000Z"), incomingCount: 2, ownerMemberId: "member-a" },
  ];
  const summary = summarizePendingRows(rows, { now: new Date("2026-08-12T10:00:00.000Z") });
  assert.equal(summary.pendingDialogs, 2);
  assert.equal(summary.pendingIncomingMessages, 7);
  assert.equal(summary.unassignedDialogs, 1);
});


test("indexed pending summary is independent of diagnostic row limit", async () => {
  const calls = [];
  const db = { teamPendingDialogState: {
    async count({ where }) {
      calls.push(["count", where]);
      if (where.ownerMemberId === null) return 2;
      if (where.ownerMemberId?.not === null) return 3;
      if (where.firstIncomingAt?.lte && new Date(where.firstIncomingAt).getTime() <= new Date("2026-08-12T09:00:00.000Z").getTime()) return 1;
      if (where.firstIncomingAt?.lte) return 4;
      return 5;
    },
    async aggregate() {
      return { _sum: { incomingCount: 11 }, _min: { firstIncomingAt: new Date("2026-08-12T08:00:00.000Z") } };
    },
  } };
  const summary = await summarizePendingWhere({ where: { agencyId: "agency-1", status: "PENDING" }, now: new Date("2026-08-12T10:00:00.000Z"), db, fallbackRows: [{ incomingCount: 1 }] });
  assert.equal(summary.pendingDialogs, 5);
  assert.equal(summary.pendingIncomingMessages, 11);
  assert.equal(summary.unassignedDialogs, 2);
  assert.equal(summary.seenDialogs, 3);
  assert.equal(summary.oldestPendingSeconds, 2 * 60 * 60);
  assert.ok(calls.length >= 5);
});

test("indexed member pending summary never widens owner scope", async () => {
  const rows = [
    { agencyId: "agency-1", creatorId: "creator-1", status: "PENDING", ownerMemberId: "member-a", incomingCount: 2, firstIncomingAt: new Date("2026-08-12T09:30:00.000Z") },
    { agencyId: "agency-1", creatorId: "creator-1", status: "PENDING", ownerMemberId: "member-b", incomingCount: 9, firstIncomingAt: new Date("2026-08-12T08:30:00.000Z") },
    { agencyId: "agency-1", creatorId: "creator-1", status: "PENDING", ownerMemberId: null, incomingCount: 7, firstIncomingAt: new Date("2026-08-12T07:30:00.000Z") },
  ];
  const matches = (row, where) => {
    if (where.agencyId && row.agencyId !== where.agencyId) return false;
    if (where.status && row.status !== where.status) return false;
    if (where.creatorId?.in && !where.creatorId.in.includes(row.creatorId)) return false;
    if (Object.prototype.hasOwnProperty.call(where, "ownerMemberId")) {
      if (where.ownerMemberId === null && row.ownerMemberId !== null) return false;
      if (typeof where.ownerMemberId === "string" && row.ownerMemberId !== where.ownerMemberId) return false;
      if (where.ownerMemberId?.not === null && row.ownerMemberId === null) return false;
    }
    if (where.firstIncomingAt?.lte && row.firstIncomingAt > where.firstIncomingAt.lte) return false;
    return true;
  };
  const db = { teamPendingDialogState: {
    async count({ where }) { return rows.filter((row) => matches(row, where)).length; },
    async aggregate({ where }) {
      const scoped = rows.filter((row) => matches(row, where));
      return {
        _sum: { incomingCount: scoped.reduce((sum, row) => sum + row.incomingCount, 0) },
        _min: { firstIncomingAt: scoped.length ? new Date(Math.min(...scoped.map((row) => row.firstIncomingAt.getTime()))) : null },
      };
    },
  } };
  const summary = await summarizePendingWhere({
    where: { agencyId: "agency-1", status: "PENDING", creatorId: { in: ["creator-1"] }, ownerMemberId: "member-a" },
    now: new Date("2026-08-12T10:00:00.000Z"),
    db,
  });
  assert.equal(summary.pendingDialogs, 1);
  assert.equal(summary.pendingIncomingMessages, 2);
  assert.equal(summary.unassignedDialogs, 0);
  assert.equal(summary.seenDialogs, 1);
  assert.equal(summary.oldestPendingSeconds, 30 * 60);
});


