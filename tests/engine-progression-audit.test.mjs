import assert from "node:assert/strict";
import { test } from "node:test";
import { initialApplication } from "../src/initial.mjs";
import { previewSimpleWeek, applyNextAdaptiveWeek } from "../src/adaptive-next-week.mjs";
import { addDays } from "../src/shared.mjs";
import { canonicalJSON, validateBackup, exportRecords, fromRecords, viewOf } from "../src/app-data.mjs";

const exercises = ["pulls", "pushes", "squats"];
function profile(bands = false) {
  const application = initialApplication();
  application.baseline = { pulls: 25, pushes: 36, squats: 80 };
  application.strictPulls = 20;
  application.settings = { ...application.settings, startDate: "2026-03-02", bandsEnabled: bands };
  return application;
}
function advance(application, overrides = {}) {
  const options = { simple: true, firstWeek: !application.plans.length,
    asOf: addDays(application.settings.startDate, application.plans.length * 7), ...overrides };
  const snapshot = canonicalJSON(application);
  const preview = previewSimpleWeek(application, options);
  assert.equal(preview.status, "preview");
  const next = applyNextAdaptiveWeek(application, preview, options.asOf);
  assert.equal(canonicalJSON(application), snapshot);
  assert.deepEqual(next.plans.slice(0, application.plans.length), application.plans);
  assert.deepEqual(next.logs, application.logs);
  return next;
}
function record(application, { effort = 5, mode = "complete", uninterrupted = true } = {}) {
  const plan = application.plans.at(-1);
  assert.equal(plan.testWeek, false);
  for (const day of plan.days.filter(day => day.tasks.length)) {
    if (mode === "missing-density" && day.role === "density") continue;
    const actual = Object.fromEntries(day.tasks.map(task => [task.taskId,
      task.exercise !== "pulls" ? task.target : mode === "partial" ? Math.floor(task.target / 2) :
        mode === "zero" ? 0 : mode === "excess" ? task.target + 4 : task.target]));
    const skipped = mode === "skipped-density" && day.role === "density";
    const tasks = day.tasks.map(task => task.taskId);
    application.logs[`${plan.index}-${day.index}`] = { saved: true, pain: false, exertion: effort,
      checks: Object.fromEntries(tasks.map(task => [task, !skipped])),
      actual: skipped ? Object.fromEntries(tasks.map(task => [task, 0])) : actual,
      taskExertions: skipped ? {} : Object.fromEntries(tasks.map(task => [task, effort])),
      taskFeedback: !skipped && day.role === "long" ? Object.fromEntries(tasks.map(task => [task, { uninterrupted }])) : {} };
  }
}
function tasks(application, exercise) {
  return application.plans.at(-1).days.flatMap(day => day.tasks).filter(task => task.exercise === exercise);
}
function dose(application, exercise) { return tasks(application, exercise).filter(task => !task.strengthBand).reduce((sum, task) => sum + task.target, 0); }
function long(application, exercise) { return tasks(application, exercise).find(task => task.taskId.includes("long")); }
function validWeek(application) {
  const plan = application.plans.at(-1);
  assert.equal(plan.adaptation.revision, 22);
  assert.equal(plan.testWeek, false);
  for (const exercise of exercises) {
    assert.ok(dose(application, exercise) <= plan.adaptation.weeklyCeiling[exercise]);
    assert.ok(plan.adaptation.weeklyCeiling[exercise] <= plan.adaptation.reference[exercise]);
    for (const task of tasks(application, exercise).filter(task => !task.strengthBand)) {
      const maximum = task.variant === "strict" ? application.strictPulls : plan.maxima[exercise];
      assert.ok(task.setTargets.every(value => Number.isInteger(value) && value > 0 && value < maximum));
    }
  }
  assert.deepEqual(fromRecords(exportRecords(application), viewOf(application)), validateBackup(application));
}
for (const effort of [5, 6, 7, 8, 9, 10]) {
  test(`Engine 2.2 ordinary weeks: RPE ${effort}, one and two exposures`, () => {
    let application = advance(profile());
    const initial = Object.fromEntries(exercises.map(exercise => [exercise, dose(application, exercise)]));
    record(application, { effort });
    application = advance(application);
    validWeek(application);
    const afterOne = Object.fromEntries(exercises.map(exercise => [exercise, dose(application, exercise)]));
    record(application, { effort });
    application = advance(application);
    validWeek(application);
    for (const exercise of exercises) {
      const afterTwo = dose(application, exercise);
      if (effort <= 8) assert.equal(afterOne[exercise], initial[exercise]);
      else assert.ok(afterOne[exercise] < initial[exercise]);
      if (effort <= 6) {
        assert.ok(afterTwo > afterOne[exercise]);
        assert.ok(afterTwo <= Math.floor(afterOne[exercise] * 1.1 + 1e-8));
      } else if (effort <= 8) assert.equal(afterTwo, afterOne[exercise]);
      else assert.ok(afterTwo < afterOne[exercise]);
    }
  });
}
for (const mode of ["partial", "zero", "skipped-density", "missing-density", "excess"]) {
  test(`Engine 2.2 ordinary weeks: ${mode} respects actual observations and ceilings`, () => {
    let application = advance(profile());
    const initial = dose(application, "pulls");
    record(application, { mode });
    const recorded = Object.values(application.logs).flatMap(log => Object.entries(log.actual).filter(([key]) => key.endsWith("pulls")).map(([,value]) => value)).reduce((sum, value) => sum + value, 0);
    application = advance(application);
    validWeek(application);
    const after = dose(application, "pulls");
    if (mode === "zero") assert.equal(after, 0);
    else if (mode === "partial") assert.ok(after <= recorded && after < initial);
    else if (mode === "excess") assert.ok(after <= Math.floor(recorded * 1.1 + 1e-8));
    else assert.ok(after <= initial && after > 0);
  });
}
test("Engine 2.2 ordinary weeks: broken continuous set does not establish a progression streak", () => {
  let application = advance(profile());
  const initial = long(application, "pulls").target;
  record(application, { uninterrupted: false });
  application = advance(application);
  assert.ok(long(application, "pulls").target <= initial);
  const prior = long(application, "pulls").target;
  record(application, { uninterrupted: true });
  application = advance(application);
  assert.ok(long(application, "pulls").target <= prior);
  validWeek(application);
});
test("Engine 2.2 ordinary weeks: lower verified maximum and achieved goal constrain continuous prescription", () => {
  let application = advance(profile());
  record(application);
  application.manualMaxima.push({ week: 1, key: "pulls", amount: 10, date: "2026-03-09T12:00:00Z" });
  const lowered = advance(application);
  assert.equal(lowered.plans.at(-1).maxima.pulls, 10);
  assert.ok(long(lowered, "pulls").target < 10);
  application.manualMaxima = [];
  application.settings.goals.pulls = 25;
  const achieved = advance(application);
  assert.ok(long(achieved, "pulls").target <= Math.floor(25 / 2));
  validWeek(achieved);
});
test("Engine 2.2 ordinary weeks: CrossFit schedule and bands changes constrain profile workload", () => {
  const original = advance(profile());
  record(original);
  const heavyCrossfit = structuredClone(original);
  heavyCrossfit.settings.crossfitDays = [1, 2, 3, 4, 5];
  const reduced = advance(heavyCrossfit);
  for (const exercise of exercises) assert.ok(dose(reduced, exercise) < dose(original, exercise));
  const withBands = structuredClone(original);
  withBands.settings.bandsEnabled = true;
  const enabled = advance(withBands);
  assert.ok(tasks(enabled, "pushes").some(task => task.strengthBand));
  const startedBands = advance(profile(true));
  record(startedBands);
  startedBands.settings.bandsEnabled = false;
  const disabled = advance(startedBands);
  for (const exercise of exercises) {
    assert.ok(!tasks(disabled, exercise).some(task => task.strengthBand));
    assert.ok(dose(disabled, exercise) <= Math.floor(dose(startedBands, exercise) * 1.1 + 1e-8));
  }
  validWeek(disabled);
});
test("Engine 2.2 ordinary weeks: extended gap after partial results cannot inflate workload", () => {
  let application = advance(profile());
  record(application, { mode: "partial" });
  const firstReturn = advance(application);
  const observed = dose(firstReturn, "pulls");
  for (let week = 1; week <= 7; week++) application = advance(application);
  assert.ok(dose(application, "pulls") <= observed);
  validWeek(application);
});
