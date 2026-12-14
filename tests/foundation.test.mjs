import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultConfig, validateConfig, KUTTER_CONFIG_SCHEMA } from "@kutter/config";
import { inheritedDecision, isExecutableWithoutApproval } from "@kutter/policy";
import { canTransition, orderJobs, readyJobs } from "@kutter/orchestrator";
import { makeReviewPacket, reviewAcceptance } from "@kutter/critic";
import { HarnessFoundation } from "@kutter/runtime";

const repoRoot = resolve(process.cwd());
const tempConfig = () => defaultConfig(mkdtempSync(join(tmpdir(),"kutter-m01-config-")));
const job = (id, dependsOn = [], state = "ready") => ({
  id, missionId:"mission-1",workdir:"fixture",state,dependsOn,criteria:["criteria-1"]
});

test("configuration schema and defaults enforce opt-in and no network auto connection", () => {
  const config = validateConfig(tempConfig(),repoRoot);
  assert.equal(KUTTER_CONFIG_SCHEMA.properties.schemaVersion.const,1);
  assert.equal(config.transport.kind,"private-ipc");
  assert.equal(config.engine.autoStart,false);
  assert.equal(config.models.autoConnect,false);
  assert.equal(config.models.paidInference,false);
  assert.equal(config.permissions.default,"ask");
  assert.equal(config.permissions.allowShell,false);
  assert.equal(config.memory.indexLegacy,false);
  assert.equal(config.telemetry.external,false);
});

test("configuration rejects state inside Git, unknown keys, external gateway and unsafe defaults", () => {
  assert.throws(()=>validateConfig(defaultConfig(join(repoRoot,"data")),repoRoot),/dataDir/);
  assert.throws(()=>validateConfig({...tempConfig(),unexpected:true},repoRoot),/Invalid/);
  const unsafe = tempConfig();
  unsafe.models.baseUrl="http://0.0.0.0:20127";
  assert.throws(()=>validateConfig(unsafe,repoRoot),/Invalid/);
  const privilege = tempConfig();
  privilege.permissions.allowShell=true;
  assert.throws(()=>validateConfig(privilege,repoRoot),/Invalid/);
});

test("deny wins; unknown is ask; children never escalate parent permission", () => {
  assert.equal(inheritedDecision("deny","allow"),"deny");
  assert.equal(inheritedDecision("ask","allow"),"ask");
  assert.equal(inheritedDecision("allow","ask"),"ask");
  assert.equal(inheritedDecision("allow","allow"),"allow");
  assert.equal(inheritedDecision(undefined,"allow"),"ask");
  assert.equal(isExecutableWithoutApproval("ask"),false);
  assert.equal(isExecutableWithoutApproval("deny"),false);
});

test("mission transitions are explicit, and dependency DAG is sorted", () => {
  assert.equal(canTransition("intake","planning"),true);
  assert.equal(canTransition("running","delivered"),false);
  assert.equal(canTransition("delivered","running"),false);
  const jobs=[job("third",["second"]),job("second",["first"]),job("first")];
  assert.deepEqual(orderJobs(jobs),["first","second","third"]);
  assert.deepEqual(readyJobs(jobs).map(j=>j.id),["first"]);
  assert.deepEqual(readyJobs([job("one",[],"accepted"),job("two",["one"])]).map(j=>j.id),["two"]);
  assert.throws(()=>orderJobs([job("a",["b"]),job("b",["a"])]),/cycle/);
  assert.throws(()=>orderJobs([job("a",["missing"])]),/dependency/);
});

test("independent reviewer cannot accept missing mandatory evidence or self-review", () => {
  const item = job("job-x");
  const evidence = {id:"ev-1",jobId:"job-x",artifactPath:"fixture",sha256:"a".repeat(64),observedAt:"2026-12-10T00:00:00.000Z",verifiedBy:"tester"};
  const packet = makeReviewPacket(item,[{id:"required",required:true,description:"pass fixture"}],[evidence],["fixture-ref"]);
  const result = reviewAcceptance(packet,{
    id:"rev-1",jobId:"job-x",reviewerId:"other-reviewer",reviewerIndependent:true,
    findings:[{criterionId:"required",passed:true,evidenceIds:["ev-1"],explanation:"test passed"}]
  });
  assert.equal(result.accepted,true);
  assert.equal(Object.hasOwn(packet,"executorSelfReview"),false);
  const invalid = reviewAcceptance(packet,{
    id:"rev-2",jobId:"job-x",reviewerId:"executor",reviewerIndependent:false,
    findings:[{criterionId:"required",passed:true,evidenceIds:[],explanation:"trust me"}]
  });
  assert.equal(invalid.accepted,false);
  assert.match(invalid.blockers.join(", "),/Independent|no evidence/);
  const fictitious = reviewAcceptance(packet,{
    id:"rev-3",jobId:"job-x",reviewerId:"reviewer",reviewerIndependent:true,
    findings:[{criterionId:"required",passed:true,evidenceIds:["not-real"],explanation:"claimed"}]
  });
  assert.equal(fictitious.accepted,false);
});

test("foundation opens offline, stores one event and reports unconnected providers", () => {
  const foundation = HarnessFoundation.open(repoRoot,tempConfig());
  try {
    assert.deepEqual(foundation.status(),{
      schemaVersion:1,databaseVersion:1,journal:"wal",engine:"unconnected",
      models:"unconnected",policy:"foundation-only",reviewer:"foundation-only"
    });
    const recorded = foundation.store.append({
      type:"mission.planned",origin:"test",correlationId:"foundation",
      scope:{workspaceId:"foundation-workspace"},payload:{note:"fixture"}
    });
    assert.equal(foundation.store.list("foundation-workspace")[0].id,recorded.id);
  } finally { foundation.close(); }
});
