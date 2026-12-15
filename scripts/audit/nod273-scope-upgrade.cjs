"use strict";
const assert = require("node:assert/strict");
const { PrismaClient, Prisma } = require("@prisma/client");
const {assertTeamControlPlaneWriteAdmission, authorizeCreatorAccountWrite} = require("../../src/services/database-write-contract-service");
const { buildScheduleScaleRead } = require("../../src/services/team-schedule-scale-read-service");
const { readStableAccessibleCreatorCatalog } = require("../../src/services/desktop-bootstrap-service");
const { requireCreatorAccess } = require("../../src/middleware/automation-permissions");
// Disposable local v62 database only. The fixture commits a synthetic history
// then exercises both production migrations and checks the resulting grants.
const url = new URL(process.env.NOD273_UPGRADE_TEST_URL);
assert.ok(["postgresql:", "postgres:"].includes(url.protocol) && url.hostname === "127.0.0.1" &&
  url.pathname === "/nod273_scope_upgrade" && !url.search);
process.env.DATABASE_URL = url.href;
delete process.env.DIRECT_URL;
const db = new PrismaClient({ datasourceUrl: url.href });
const queryRange = { startAt: new Date("2026-12-06T10:00:00Z"), endAt: new Date("2026-12-25T10:00:00Z") };
const agencyId = "scope-upgrade";
const creatorId = "scope-model";
async function main() {
  assert.equal(await db.agencyMember.count(), 0, "use a disposable, empty NOD_272 database");
  const head = await db.$queryRawUnsafe('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name DESC LIMIT 1');
  assert.equal(head[0].migration_name, "20261215040000_traffic_field_coverage");
  const snapshot = async () => JSON.stringify(await db.$queryRawUnsafe('SELECT * FROM "AgencyMember" ORDER BY id'));
  const checkScopes = async () => {
   const records = await db.$queryRawUnsafe('SELECT "ownerMemberId", "operationalOwnerMemberId" FROM "TeamOperationalPendingCurrent" ORDER BY "ownerMemberId"');
   const eligible = ["owner", "manager", "chatter"];
   assert.equal(records.length, 5);
   for(const r of records) assert.equal(r.operationalOwnerMemberId,eligible.includes(r.ownerMemberId) ? r.ownerMemberId : null);
   console.log("PASS pending view", records.map(r=>r.operationalOwnerMemberId));
   const results = await buildScheduleScaleRead({ db, agencyId, queryRange, authorityNow: queryRange.endAt, includeCreatorWhere: true, context:{ creators:[{id:creatorId,name:"Fixture"}],members:[] } });
   assert.deepEqual(results.shifts.map(s=>s.memberId).sort(), eligible.sort());
   assert.equal(results.summary.plannedShifts,3);
   console.log("PASS schedule visible, hydrate and summary",results.summary.plannedShifts);
   for (const member of await db.agencyMember.findMany({where:{agencyId}})) {
    const catalog = await readStableAccessibleCreatorCatalog({db,agencyId,userId:member.userId,member});
    assert.equal(catalog.creators.length,eligible.includes(member.id)?1:0);
    if(eligible.includes(member.id)) assert.equal((await requireCreatorAccess({db,agencyId,creatorId,member})).id,creatorId);
    else await assert.rejects(requireCreatorAccess({db,agencyId,creatorId,member}),{code:"CREATOR_ACCESS_FORBIDDEN"});
   }
   console.log("PASS desktop catalog and creator checks for old SQL NULL, JSON null, owner, all and list");
  };
  {
   await db.$transaction(async tx=>{
    await assertTeamControlPlaneWriteAdmission(tx);
    await authorizeCreatorAccountWrite(tx);
    await tx.agency.create({data:{id:agencyId,name:"Scope migration"}});
    await tx.creatorAccount.create({data:{id:creatorId,agencyId,displayName:"Fixture"}});
    for(const [id,assignedCreators] of [["owner",Prisma.DbNull],["sql",Prisma.DbNull],["json",Prisma.JsonNull],["manager","all"],["chatter",[creatorId]]]) {
      await tx.user.create({data:{id,email:id+'@scope.invalid',passwordHash:"fixture"}});
      await tx.agencyMember.create({data:{id,agencyId,userId:id,role:id==="owner"?"OWNER":"OPERATOR",roleKey:id==="owner"?"owner":"chatter",assignedCreators}});
      await tx.teamShift.create({data:{agencyId,memberId:id,startsAt: new Date("2026-12-10T02:00:00Z"),endsAt: new Date("2026-12-10T03:00:00Z"),creators:{create:{creatorId,creatorRefId:creatorId}}}});
      await tx.teamPendingDialogState.create({data:{agencyId,creatorId,dialogId:'dialog-'+id,ownerMemberId:id}});
    }
   });
   const membersBefore = await snapshot();
   const preflight = await db.$queryRaw`SELECT "agencyId", id, "roleKey" FROM "AgencyMember"
 WHERE "assignedCreators" IS NULL AND "deletedAt" IS NULL AND COALESCE("roleKey",'')<>'owner' AND role<>'OWNER'`;
   assert.deepEqual(preflight.map(m=>m.id), ["sql"]);
   await db.$disconnect();
   await require("../database/install-current").main([]);
   assert.equal(await snapshot(), membersBefore);
   console.log("PASS 5 historical AgencyMember rows unchanged");
   await checkScopes();
   const before=await db.$queryRawUnsafe('SELECT id, "assignedCreators" IS NULL AS sql_null, "assignedCreators"=\'null\'::jsonb AS json_null, "accessEpoch" FROM "AgencyMember" ORDER BY id');
   await db.$transaction(async tx=>{
    await assertTeamControlPlaneWriteAdmission(tx);
    await tx.agencyMember.updateMany({where:{agencyId},data:{displayName:"Fixture"}});
    await tx.$executeRaw`UPDATE "AgencyMember" SET "assignedCreators"="assignedCreators" WHERE "agencyId"=${agencyId}`;
   });
   assert.deepEqual(await db.$queryRawUnsafe('SELECT id, "assignedCreators" IS NULL AS sql_null, "assignedCreators"=\'null\'::jsonb AS json_null, "accessEpoch" FROM "AgencyMember" ORDER BY id'),before);
   console.log("PASS unrelated and no-op writes preserve legacy NULL types and epochs");
  }
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>db.$disconnect())
