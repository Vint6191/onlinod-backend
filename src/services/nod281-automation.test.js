"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { readAutomationSettings, settingsIssues } = require("./automation-settings-read");
const { automationDefaults, validateAutomationPatch } = require("./automation-settings-contract");

const inspect = (stored, section="bumps") => settingsIssues(section, stored, readAutomationSettings(section,stored));
test("ST-08 | execution keeps its effective interval and editor checks stored milliseconds", () => {
  for (const [key, limit] of [["minimumIntervalMs",1800000],["maximumIntervalMs",3600000]]) {
    for (const value of [14999,15000,15001,limit,limit+1]) {
      const current = {minimumIntervalMs:15000,maximumIntervalMs:3600000,[key]:value};
      const issues = inspect(current);
      if (value >= 15000 && value <= limit) assert.deepEqual(issues,[]);
      else {
        assert.deepEqual(issues.map(i=>i.field),[key]);
        assert.equal(issues[0].code,"AUTOMATION_SETTING_RANGE");
        assert.equal(issues[0].stored,value);
      }
    }
  }
  for (const dailyLimit of [0,100000]) assert.deepEqual(inspect({dailyLimit}),[]);
  assert.equal(readAutomationSettings("bumps",{maximumIntervalMs:11000}).maximumIntervalMs,30000);
  assert.throws(()=>validateAutomationPatch("bumps",{dailyLimit:135},{maximumIntervalMs:11000}),{code:"AUTOMATION_SETTING_RANGE"});
});

test("ST-08 | allowlisted diagnostics omit secrets, valid omissions and malformed nonnumeric values", () => {
  for (const section of ["workspace","bumps","follow","likes","sfs","follow_back"]) {
    assert.deepEqual(inspect({},section),[]);
    assert.deepEqual(inspect(automationDefaults(section),section),[]);
    assert.deepEqual(inspect({_private:{secret:"private"}},section),[]);
  }
  for (const invalid of ["private", null, false, {foo:"private"}, {toString:"private"}, [30000],1e30]) {
    const [row] = inspect({maximumIntervalMs:invalid});
    assert.equal(row.field,"maximumIntervalMs");
    assert.equal(row.stored,null);
    assert.equal(JSON.stringify(row).includes("private"),false);
  }
  assert.equal(inspect({randomJitter:"private"})[0].code,"AUTOMATION_SETTING_TYPE");
});

test("ST-08 | invalid pairs include an omitted default partner when a partial patch would fail", () => {
  for (const current of [{minimumIntervalMs:40000,maximumIntervalMs:30000},{minimumIntervalMs:40000}]) {
    const [issue] = inspect(current);
    assert.equal(issue.field,"maximumIntervalMs");
    assert.equal(issue.code,"AUTOMATION_SETTING_PAIR");
    assert.equal(issue.range.min,40000);
    assert.equal(issue.effective,40000);
    assert.throws(()=>validateAutomationPatch("bumps",{dailyLimit:135},current),{code:"AUTOMATION_SETTING_PAIR"});
  }
});
