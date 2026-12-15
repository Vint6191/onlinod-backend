"use strict";

// Operator preflight. Only counts go to stdout. Never overwrite a previous list.
require("dotenv").config();
const fs = require("node:fs");
const { PrismaClient } = require("@prisma/client");

async function main() {
  const filename = process.argv[2];
  if (!filename || process.argv.length !== 3 || !process.env.DATABASE_URL) throw Error("USAGE");
  const db = new PrismaClient({ log: [] });
  try {
    const report = await db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      const sqlNull = await tx.$queryRaw`SELECT "agencyId", id, "roleKey" FROM "AgencyMember"
 WHERE "assignedCreators" IS NULL AND "deletedAt" IS NULL AND COALESCE("roleKey",'')<>'owner' AND role<>'OWNER'`;
      const jsonNull = await tx.$queryRaw`SELECT "agencyId", id, "roleKey" FROM "AgencyMember"
 WHERE "assignedCreators" = 'null'::jsonb AND "deletedAt" IS NULL AND COALESCE("roleKey",'')<>'owner' AND role<>'OWNER'`;
      return { sqlNullCount: sqlNull.length, jsonNullCount: jsonNull.length, sqlNull, jsonNull };
    }, { isolationLevel: "RepeatableRead", timeout: 30000 });
    fs.writeFileSync(filename, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ ok: true, sqlNullCount: report.sqlNullCount, jsonNullCount: report.jsonNullCount }));
  } finally {
    await db.$disconnect();
  }
}
main().catch(error => {
  const reason = error.code === "EEXIST" ? "Choose a new file. The existing list was preserved."
    : error.message === "USAGE" ? "Set DATABASE_URL and pass one new output filename."
    : "Cannot export member assignments. Check the database connection and local output directory.";
  console.error("F10-03", reason);
  process.exitCode = 1;
});
