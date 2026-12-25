import assert from "node:assert/strict";
import { test } from "node:test";
import { initialApplication } from "../src/initial.mjs";
import { previewSimpleWeek, applyNextAdaptiveWeek } from "../src/adaptive-next-week.mjs";
import { inspectTrainingHistory } from "../src/adaptive-history.mjs";
import { validateBackup, exportRecords, fromRecords, canonicalJSON } from "../src/app-data.mjs";
import { previewRemainingWeek } from "../src/adaptive-replan.mjs";
import { addDays } from "../src/shared.mjs";

const exercises = ["pulls", "pushes", "squats"];
function profile(bandsEnabled = false) {
  const application = initialApplication();
  application.baseline = { pulls: 25, pushes: 36, squats: 80 };
  application.strictPulls = 20;
  application.settings = { ...application.settings, startDate: "2026-03-02", bandsEnabled, crossfitDays: [1, 3, 5] };
  return application;
}
function advance(application, overrides = {}) {
  const asOf = addDays(application.settings.startDate, application.plans.length * 7);
  const options = { asOf, firstWeek: !application.plans.length, ...overrides, simple: true };
  const prior = canonicalJSON(application);
  const preview = previewSimpleWeek(application, options);
  assert.equal(preview.status, "preview");
  const next = applyNextAdaptiveWeek(application, preview, options.asOf);
  assert.equal(canonicalJSON(application), prior);
  assert.deepEqual(next.plans.slice(0, -1), application.plans);
  assert.deepEqual(next.logs, application.logs);
  return next;
}
function record(application, { painExercise, rpe = 5, sessionRPE = rpe, skip = false, singleDay = false } = {}) {
  if (skip) return;
  const plan = application.plans.at(-1);
  for (const day of plan.days.filter(day => day.tasks.length).slice(0, singleDay ? 1 : undefined)) {
    application.logs[`${plan.index}-${day.index}`] = {
      saved: true, exertion: sessionRPE, pain: false,
      checks: Object.fromEntries(day.tasks.map(task => [task.taskId, true])),
      actual: Object.fromEntries(day.tasks.map(task => [task.taskId, task.test ? plan.maxima[task.exercise] : task.target])),
      taskExertions: Object.fromEntries(day.tasks.map(task => [task.taskId, rpe])),
      taskFeedback: Object.fromEntries(day.tasks.map(task => [task.taskId, { uninterrupted: true, pain: task.exercise === painExercise }]))
    };
  }
}
const tasks = (application, exercise) => application.plans.at(-1).days.flatMap(day => day.tasks).filter(task => task.exercise === exercise);
const dose = (application, exercise) => tasks(application, exercise).reduce((total, task) => total + task.target, 0);
const clear = (application, exercise = "squats") => ({ painClearance: { [exercise]: inspectTrainingHistory(application).painEvents[exercise] } });
function painFixture(bands = false, rpe = 5) { let result = advance(profile(bands)); record(result); result = advance(result); record(result, { painExercise: "squats", rpe }); return result; }
function assertReturn(application, exercise = "squats") {
  const plan = application.plans.at(-1);
  const recovery = plan.adaptation.painRecovery[exercise];
  assert.ok(recovery.returning);
  assert.ok(dose(application, exercise) <= Math.floor(recovery.baseline / 2));
  assert.ok(plan.adaptation.weeklyCeiling[exercise] <= Math.floor(recovery.baseline / 2));
  for (const task of tasks(application, exercise)) {
    assert.equal(task.test, false);
    assert.equal(task.strengthBand, false);
    assert.ok(task.targetRPE <= 5);
    assert.ok(task.setTargets.every(value => value <= Math.floor(plan.maxima[exercise] * .4)));
    assert.match(task.description, /после боли/);
  }
}

test("2.2 local pain without confirmation blocks only the recorded movement", () => {
  const a = painFixture(); const report = inspectTrainingHistory(a);
  assert.deepEqual(report.painMovements, ["squats"]);
  const next = advance(a);
  assert.equal(dose(next, "squats"), 0);
  assert.ok(dose(next, "pulls") > 0 && dose(next, "pushes") > 0);
  assert.equal(next.plans.at(-1).adaptation.weeklyCeiling.squats, 0);
});
test("2.2 legacy clearance is not proof of explicit recovery after import", () => {
  const a = painFixture(); const last = a.plans.at(-1);
  last.adaptation.painClearance = clear(a).painClearance;
  const imported = validateBackup(JSON.parse(JSON.stringify(a)));
  const next = advance(imported);
  assert.equal(dose(next, "squats"), 0);
  assertReturn(advance(imported, clear(imported)));
});
test("2.2 explicit recovery halves volume, uses low RPE, and suppresses band resistance", () => {
  for (const bands of [false, true]) {
    const a = painFixture(bands);
    const next = advance(a, clear(a));
    assert.ok(dose(next, "squats") > 0);
    assertReturn(next);
    assert.equal(next.plans.at(-1).adaptation.readiness.squats, .5);
  }
});
test("2.2 returning does not increase until three safe sessions across two weeks; partial evidence does not release", () => {
  let a = painFixture(); a = advance(a, clear(a));
  const first = dose(a, "squats");
  record(a); a = advance(a); assertReturn(a); assert.ok(dose(a, "squats") <= first);
  record(a, {singleDay: true}); a = advance(a); assertReturn(a);
  record(a); a = advance(a); assertReturn(a);
  record(a); a = advance(a); assert.equal(a.plans.at(-1).adaptation.painRecovery.squats.returning, false);
});
test("2.2 marked recovery cannot carry high-effort or missed evidence into ordinary progression", () => {
  for (const options of [{ rpe: 9 }, { rpe: 5, sessionRPE: 9 }, { skip: true }]) {
    let a = painFixture(); a = advance(a, clear(a));
    record(a, options); a = advance(a); assertReturn(a);
    record(a); a = advance(a); assertReturn(a);
  }
});
test("2.2 repeated pain revokes explicit clearance and requires new confirmation", () => {
  let a = painFixture(); const stale = clear(a); a = advance(a, stale);
  record(a, {painExercise: "squats", rpe: 9});
  const next = advance(a, stale);
  assert.equal(dose(next, "squats"), 0);
  assert.ok(dose(next, "pulls") > 0);
  assertReturn(advance(next, clear(next)));
});
test("2.2 pending pain remains paused in next weeks and after V3 persistence", () => {
  let a = painFixture(); a = advance(a); record(a);
  a = validateBackup(JSON.parse(JSON.stringify(a)));
  a = advance(a); assert.equal(dose(a, "squats"), 0);
  a = advance(a, clear(a)); assertReturn(a);
  const restored = fromRecords(exportRecords(a));
  assert.deepEqual(restored.plans, a.plans);
  assertReturn(restored);
});
test("2.2 explicit movement pain with unknown actual still registers a pain event", () => {
  const a = advance(profile()); const plan = a.plans[0]; const day = plan.days.find(day => day.tasks.some(task => task.exercise === "squats"));
  const task = day.tasks.find(task => task.exercise === "squats");
  a.logs[`0-${day.index}`] = { saved: true, pain: false, exertion: 5, checks: {[task.taskId]: false}, actual: {[task.taskId]: 0}, taskFeedback: {[task.taskId]: {pain: true}} };
  assert.deepEqual(inspectTrainingHistory(a).painMovements, ["squats"]);
  assert.equal(dose(advance(a), "squats"), 0);
});
test("2.2 legacy clearance cannot preserve future provoking tasks in intraweek replan", () => {
  const a = painFixture(), plan = a.plans.at(-1);
  plan.adaptation.painClearance = clear(a).painClearance;
  const first = plan.days.find(day => day.tasks.length);
  for (const day of plan.days.filter(day => day.date > first.date)) delete a.logs[`${plan.index}-${day.index}`];
  plan.adaptation.painClearance = clear(a).painClearance;
  const opts = { asOf: first.date, confirmedReferenceVolume: plan.adaptation.reference, remainingExternalVolume: Object.fromEntries(exercises.map(x=>[x,0])), readiness:Object.fromEntries(exercises.map(x=>[x,1])) };
  const pre = previewRemainingWeek(a, opts);
  assert.equal(pre.status, "preview");
  assert.equal(pre.summaries.squats.pain, true);
  assert.ok(pre.candidate.plans.at(-1).days.filter(d=>d.date > first.date).every(d=>d.tasks.every(t=>t.exercise!=="squats")));
  assert.deepEqual(pre.candidate.plans.at(-1).days.find(d=>d.date===first.date),first);
});

test("2.2 return without observed pain-free baseline defers workload rather than inventing capacity", () => {
  const a = advance(profile()); record(a, {painExercise: "squats"});
  const next = advance(a, clear(a)); assertReturn(next);
  assert.equal(next.plans.at(-1).adaptation.painRecovery.squats.baseline, 0);
  assert.equal(dose(next, "squats"), 0);
  assert.equal(dose(advance(next), "squats"), 0);
});
