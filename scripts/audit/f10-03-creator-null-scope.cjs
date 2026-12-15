"use strict";

// Use a local disposable database with the Onlinod schema installed.
// NOD_SCOPE_TEST_URL=postgresql://...@127.0.0.1:.../... node scripts/audit/f10-03-creator-null-scope.cjs
const { PrismaClient } = require("@prisma/client");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { assertTeamControlPlaneWriteAdmission, authorizeCreatorAccountWrite } = require("../../src/services/database-write-contract-service");
const { requireCreatorAccess } = require("../../src/middleware/automation-permissions");

const url = new URL(process.env.NOD_SCOPE_TEST_URL);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && ["postgres:", "postgresql:"].includes(url.protocol));
const db = new PrismaClient({ datasourceUrl: url.href });

async function run() {
  const result = await db.$queryRawUnsafe(`
    SELECT s.name, phase2_scope_allows_creator(s.scope, 'c') AS allowed,
      phase3_member_has_broad_creator_access('OPERATOR', 'chatter', s.scope) AS broad,
      phase3_member_has_broad_creator_access('OWNER', NULL, s.scope) AS owner,
      phase3_member_has_broad_creator_access('OPERATOR', 'owner', s.scope) AS owner_key
    FROM (VALUES ('sql', NULL::jsonb), ('json', 'null'::jsonb), ('all', '"all"'::jsonb),
                 ('list', '["c"]'::jsonb), ('other', '["d"]'::jsonb), ('empty', '[]'::jsonb)) s(name, scope)`);
  assert.equal(result.length, 6);
  for (const row of result) {
    assert.equal(row.allowed, ["all", "list"].includes(row.name), row.name + " scope");
    assert.equal(row.broad, row.name === "all", row.name + " broad");
    assert.equal(row.owner && row.owner_key, true, row.name + " owner");
  }
  console.log("PASS F10-03 SQL NULL, JSON null, explicit all/list, empty, both owner forms");

  const rollback = Error("fixture rollback");
  try {
    await db.$transaction(async tx => {
      await assertTeamControlPlaneWriteAdmission(tx);
      const agency = await tx.agency.create({ data: { name: "F10-03" } });
      const user = await tx.user.create({ data: { email: randomUUID() + "@example.test", passwordHash: "test" } });
      const scope = { agencyId: agency.id, userId: user.id, role: "OPERATOR", roleKey: "chatter" };
      for (const value of [null, "null"]) {
        await tx.$executeRawUnsafe("SAVEPOINT scope_guard");
        await assert.rejects(tx.$executeRawUnsafe(`INSERT INTO "AgencyMember" ("id", "agencyId", "userId", role, "roleKey", "assignedCreators", "updatedAt")
          VALUES ($1, $2, $3, 'OPERATOR', 'chatter', $4::jsonb, CURRENT_TIMESTAMP)`,
          randomUUID(), agency.id, user.id, value), /AGENCY_MEMBER_EXPLICIT_CREATOR_SCOPE_REQUIRED/);
        await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT scope_guard");
      }
      const member = await tx.agencyMember.create({ data: scope });
      assert.deepEqual(member.assignedCreators, []);
      for (const value of [null, "null"]) {
        await tx.$executeRawUnsafe("SAVEPOINT scope_update");
        await assert.rejects(tx.$executeRawUnsafe(`UPDATE "AgencyMember" SET "assignedCreators"=$1::jsonb WHERE "id"=$2`,
          value, member.id), /AGENCY_MEMBER_EXPLICIT_CREATOR_SCOPE_REQUIRED/);
        await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT scope_update");
      }
      console.log("PASS F10-03 default empty, explicit NULL and JSON null rejected on insert and update");

      await authorizeCreatorAccountWrite(tx);
      const creator = await tx.creatorAccount.create({ data: { agencyId: agency.id, displayName: "Model" } });
      const args = { db: tx, agencyId: agency.id, creatorId: creator.id };
      await assert.rejects(requireCreatorAccess({ ...args, member }), { code: "CREATOR_ACCESS_FORBIDDEN" });
      const assigned = await tx.agencyMember.update({ where: { id: member.id }, data: { assignedCreators: [creator.id] } });
      assert.equal(assigned.accessEpoch, member.accessEpoch + 1);
      assert.equal((await requireCreatorAccess({ ...args, member: assigned })).id, creator.id);
      const projected = await tx.$queryRawUnsafe(`SELECT "creatorId" FROM "AgencyMemberCreatorAccessCurrent" WHERE "memberId"=$1 AND "accessEpoch"=$2`,
        member.id, assigned.accessEpoch);
      assert.deepEqual(projected, [{ creatorId: creator.id }]);
      const cleared = await tx.agencyMember.update({ where: { id: member.id }, data: { assignedCreators: [] } });
      assert.equal(cleared.accessEpoch, assigned.accessEpoch + 1);
      await assert.rejects(requireCreatorAccess({ ...args, member: cleared }), { code: "CREATOR_ACCESS_FORBIDDEN" });
      await assert.rejects(requireCreatorAccess({ ...args, member: assigned }), { code: "CREATOR_ACCESS_FORBIDDEN" });
      console.log("PASS F10-03 manual assignment, projection, removal and old access epoch");
      throw rollback;
    }, { timeout: 20000 });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());
