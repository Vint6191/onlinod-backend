"use strict";
// DM-01. Inspect SQL from the JavaScript AST. Never evaluate application
// modules or rewrite SQL at runtime. Reject unresolved DML interpolations.
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const espree = createRequire(require.resolve("eslint"))("espree");
const { randomBytes } = require("node:crypto");

function statements(root = join(__dirname, "..", "..")) {
  const folder = "src/services/conversation-storage";
  const files = readdirSync(join(root, folder))
    .filter(name => name.endsWith(".js") && !name.endsWith(".test.js"))
    .map(name => folder + "/" + name);
  files.push("scripts/database/install-conversation-stores.js", "scripts/database/reconcile-conversations.js");
  const rows = [];
  for (const file of files.sort()) {
    const ast = espree.parse(readFileSync(join(root, file), "utf8"), {ecmaVersion: "latest", loc: true});
    const constants = new Map();
    for (const decl of ast.body) if (decl.kind === "const") {
      for (const {id, init} of decl.declarations) if (typeof init?.value === "string") constants.set(id.name, init.value);
    }
    function visit(node) {
      if (!node || typeof node !== "object") return;
      let sql;
      if (node.type === "Literal" && typeof node.value === "string") sql = node.value;
      if (node.type === "TemplateLiteral") {
        sql = node.quasis.reduce((s, part, i) => s + part.value.cooked +
          (i === node.expressions.length ? "" : constants.get(node.expressions[i].name) ?? "/*dynamic*/"), "");
      }
      const match = sql && /\b(INSERT\s+INTO|UPDATE)\s+(?:"?public"?\.)?"?(conversation_schema_version|dialog_archive_\w+|crm_\w+)\b/i.exec(sql);
      if (match) {
        const line = node.loc.start.line;
        assert.ok(!sql.includes("/*dynamic*/"), "Resolve new SQL interpolation in " + file + ":" + line);
        const params = Array.from(sql.matchAll(/\$(\d+)(?:::(\w+(?:\[\])?))?/g),
          m => ({n: Number(m[1]), cast: m[2]}));
        rows.push({file, line, sql, op: match[1], table: match[2], params,
          external: file.endsWith("/reconcile-conversations.js")});
      }
      for (const [key, value] of Object.entries(node)) if (key !== "loc") visit(value);
    }
    visit(ast);
  }
  return rows;
}

async function checkWrites(db, domain) {
  const rows = statements().filter(row => row.table.startsWith("crm_") === (domain === "crm"));
  const tag = "nod274_" + randomBytes(8).toString("hex") + "_";
  assert.ok(rows.length, "missing domain writes");
  // Text is intentionally the least convenient bind type. In particular,
  // canonical_revision can exceed JS safe integers and arrives as a string.
  // PREPARE forces PostgreSQL to check the complete statement without running
  // any of its writes. Keep DEALLOCATE on the same pooled connection.
  await db.$transaction(async tx => {
    for (const [i, row] of rows.entries()) {
      if (!row.external) {
        assert.ok(row.params.every(p => p.cast), "Missing explicit cast in " + row.file + ":" + row.line);
      }
      const count = Math.max(0, ...row.params.map(p => p.n));
      const signature = count ? "(" + Array(count).fill("text").join(",") + ")" : "";
      const name = tag + i;
      try {
        await tx.$executeRawUnsafe("PREPARE " + name + signature + " AS " + row.sql);
        await tx.$executeRawUnsafe("DEALLOCATE " + name);
      } catch (error) {
        throw new Error(row.file + ":" + row.line + " " + row.table + " bind check failed", {cause:error});
      }
    }
  }, {timeout: 15000});
  return rows.length;
}

module.exports = { statements, checkWrites };
