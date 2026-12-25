import assert from "node:assert/strict";
import { test } from "node:test";
import { initialApplication } from "../src/initial.mjs";
import { previewSimpleWeek, applyNextAdaptiveWeek } from "../src/adaptive-next-week.mjs";
import { validateBackup, canonicalJSON, exportRecords, fromRecords, viewOf } from "../src/app-data.mjs";
import { addDays } from "../src/shared.mjs";
import { createTraining } from "../src/training.mjs";
import { inspectProgressForecast } from "../src/progress-forecast.mjs";
import "./engine-pain.test.mjs";
import "./engine-progression-audit.test.mjs";
import "./engine-ui.test.mjs";

function profile(bands = false, crossfitDays = [1, 3, 5]) {
  const application = initialApplication();
  application.baseline = { pulls: 25, pushes: 36, squats: 80 };
  application.strictPulls = 20;
  application.settings = { ...application.settings, startDate: "2026-03-02", bandsEnabled: bands, crossfitDays };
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
  assert.deepEqual(next.plans.slice(0, -1), application.plans);
  assert.deepEqual(next.logs, application.logs);
  return next;
}

function record(application, { effort = 5, zeros = false, skip = false, pain = false, controlGain = 0, bandEffort, sessionEffort = effort } = {}) {
  if (skip) return;
  const plan = application.plans.at(-1);
  for (const day of plan.days.filter(day => day.tasks.length)) {
    const actual = Object.fromEntries(day.tasks.map(task => [task.taskId,
      task.test ? Math.min(application.settings.goals[task.exercise], plan.maxima[task.exercise] + controlGain) :
        zeros && task.exercise === "pulls" ? 0 : task.target]));
    application.logs[`${plan.index}-${day.index}`] = { saved: true, pain, exertion: sessionEffort,
      checks: Object.fromEntries(day.tasks.map(task => [task.taskId, true])), actual,
      taskExertions: Object.fromEntries(day.tasks.map(task => [task.taskId, task.strengthBand ? bandEffort ?? effort : effort])),
      taskFeedback: Object.fromEntries(day.tasks.filter(task => task.test || day.role === "long").map(task => [task.taskId, { uninterrupted: true }])) };
  }
}

function tasks(application, exercise) {
  return application.plans.at(-1).days.flatMap(day => day.tasks).filter(task => task.exercise === exercise);
}

function dose(application, exercise) {
  return tasks(application, exercise).reduce((total, task) => total + task.target, 0);
}

test("2.2 goals affect continuous work; strength technique remains strict", () => {
  const lower = profile();
  lower.settings.goals.pulls = 25;
  const maintenance = advance(lower);
  const target = advance(profile());
  assert.ok(tasks(maintenance, "pulls").find(task => task.taskId.includes("long")).target <
    tasks(target, "pulls").find(task => task.taskId.includes("long")).target);
  assert.equal(tasks(target, "pulls").find(task => task.taskId.includes("strength")).variant, "strict");
  assert.equal(tasks(target, "pulls").find(task => task.taskId.includes("long")).variant, "butterfly");
});

test("2.2 refuses early creation and accepts final-week feedback", () => {
  const application = advance(profile());
  assert.equal(previewSimpleWeek(application, { asOf: "2026-03-08" }).status, "week-in-progress");
  record(application, { effort: 5 });
  assert.equal(advance(application).plans.length, 2);
});

test("2.2 new verified maximum rebases the next week with bounded growth", () => {
  const application = advance(profile());
  record(application);
  const prior = dose(application, "pulls");
  application.manualMaxima.push({ week: 1, key: "pulls", amount: 40, date: "2026-03-09T12:00:00Z" });
  const result = advance(application);
  assert.equal(result.plans.at(-1).maxima.pulls, 40);
  assert.ok(dose(result, "pulls") > prior);
  assert.ok(dose(result, "pulls") <= Math.floor(prior * 1.1 + 1e-8));
});

test("2.2 checked zero does not spontaneously return; explicit verified maximum permits recalibration", () => {
  let application = advance(profile());
  record(application, { zeros: true });
  for (let week = 1; week <= 7; week++) {
    application = advance(application);
    assert.equal(dose(application, "pulls"), 0);
    record(application);
  }
  application.manualMaxima.push({ week: application.plans.length, key: "pulls", amount: 25, date: "2026-04-27T12:00:00Z" });
  application = advance(application);
  assert.ok(dose(application, "pulls") > 0);
});

test("2.2 no records for seven weeks reduces actual last-confirmed exposure, rather than resetting gap", () => {
  let application = advance(profile());
  record(application);
  const prior = dose(application, "pulls");
  for (let week = 1; week <= 7; week++) application = advance(application);
  assert.ok(dose(application, "pulls") < prior);
  assert.ok(dose(application, "pulls") > 0);
});

test("2.2 fatigue deload immediately before scheduled deload does not force another scheduled deload", () => {
  let application = advance(profile());
  record(application, { effort: 9 });
  application = advance(application);
  record(application, { effort: 9 });
  application = advance(application);
  assert.equal(application.plans.at(-1).deloadWeek, true);
  record(application);
  application = advance(application);
  assert.equal(application.plans.at(-1).deloadWeek, false);
});

test("2.2 resisted fatigue and high session RPE block unearned bodyweight progression", () => {
  let application = advance(profile(true));
  record(application, { effort: 5 });
  application = advance(application);
  const prior = tasks(application, "pushes").find(task => task.taskId.includes("density")).target;
  record(application, { effort: 5, bandEffort: 9 });
  application = advance(application);
  assert.ok(tasks(application, "pushes").find(task => task.taskId.includes("density")).target <= prior);
});

for (const weeks of [16, 32, 64]) {
  test(`2.2 ${weeks} weeks: verified control gains, separate WOD, bounded work and immutable history`, () => {
    let application = profile(weeks === 32);
    let controls = 0;
    for (let week = 0; week < weeks; week++) {
      application = advance(application);
      const plan = application.plans.at(-1);
      assert.equal(plan.adaptation.revision, 22);
      assert.deepEqual(plan.adaptation.forecast, { pulls: 0, pushes: 0, squats: 0 });
      if (plan.testWeek) {
        controls++;
        assert.ok(plan.days.filter(day => day.tasks.length).every(day => !day.crossfit));
        assert.ok(plan.days.flatMap(day => day.tasks).every(task => task.test && task.bandCode === "off"));
      } else {
        for (const exercise of ["pulls", "pushes", "squats"]) {
          const comparable = tasks(application, exercise).filter(task => !task.strengthBand);
          assert.ok(comparable.reduce((total, task) => total + task.target, 0) <= plan.adaptation.weeklyCeiling[exercise]);
          for (const task of comparable) {
            const maximum = task.variant === "strict" ? application.strictPulls : plan.maxima[exercise];
            assert.ok(task.setTargets.every(amount => amount < maximum));
          }
        }
      }
      record(application, { controlGain: 3 });
      application = validateBackup(application);
    }
    assert.equal(controls, weeks / 8);
    assert.ok(createTraining(() => application).currentMaxima().pulls > 25);
    assert.deepEqual(fromRecords(exportRecords(application), viewOf(application)), application);
    const forecast = inspectProgressForecast(application, addDays(application.settings.startDate, weeks * 7));
    assert.ok(forecast.movements.pulls.observations >= 2);
    if (weeks === 64) assert.equal(previewSimpleWeek(application, { asOf: "2027-06-01" }).status, "unavailable");
  });
}


test("2.2 control results require unbroken, pain-free matching technique and do not invent maxima", () => {
  let application = profile();
  for (let week = 0; week < 8; week++) {
    application = advance(application);
    record(application, { controlGain: 7 });
  }
  const plan = application.plans.at(-1);
  assert.equal(plan.testWeek, true);
  const pullDay = plan.days.find(day => day.tasks.some(task => task.exercise === "pulls"));
  const log = application.logs[`7-${pullDay.index}`];
  log.pain = true;
  assert.equal(createTraining(() => application).currentMaxima().pulls, 25);
  log.pain = false;
  log.taskFeedback.test_pulls.uninterrupted = false;
  assert.equal(createTraining(() => application).currentMaxima().pulls, 25);
  log.taskFeedback.test_pulls.uninterrupted = true;
  assert.equal(createTraining(() => application).currentMaxima().pulls, 32);
  application.settings.technique = "strict";
  assert.equal(createTraining(() => application).currentMaxima().pulls, 25);
});

test("2.2 64 adverse weeks: skips, high exertion, zero records and persistent pain never imply progress", () => {
  let application = profile(true);
  for (let week = 0; week < 64; week++) {
    application = advance(application);
    const plan = application.plans.at(-1);
    assert.ok(!plan.testWeek);
    if (week >= 19) assert.equal(plan.days.flatMap(day => day.tasks).length, 0);
    if (week < 18) record(application, { effort: week % 3 === 0 ? 9 : 8, skip: week % 5 === 1, zeros: week === 10 });
    if (week === 18) record(application, { effort: 8, pain: true });
    application = validateBackup(application);
  }
  assert.deepEqual(createTraining(() => application).currentMaxima(), application.baseline);
});

test("2.2 never schedules a control on a CrossFit day", () => {
  let application = profile(false, [0, 1, 2, 3, 4, 5, 6]);
  for (let week = 0; week < 16; week++) {
    application = advance(application);
    assert.equal(application.plans.at(-1).testWeek, false);
    record(application);
  }
});

test("2.2 verified zero recovery survives an intervening deload", () => {
  let application = advance(profile());
  record(application, { zeros: true });
  application = advance(application);
  record(application);
  application = advance(application);
  record(application);
  application.manualMaxima.push({ week: 3, key: "pulls", amount: 25, date: "2026-03-23T12:00:00Z" });
  application = advance(application);
  assert.equal(application.plans.at(-1).deloadWeek, true);
  assert.equal(dose(application, "pulls"), 0);
  record(application);
  application = advance(application);
  assert.ok(dose(application, "pulls") > 0);
});


function octoberRegressionProfile() {
  const application = profile();
  application.settings.startDate = "2026-10-01";
  const first = advance(application);
  record(first, { effort: 6 });
  assert.deepEqual(first.plans[0].adaptation.weeklyCeiling, { pulls: 75, pushes: 119, squats: 272 });
  return first;
}

test("2.2 October regression: late creation resumes the current week without backdated assignments", () => {
  const application = octoberRegressionProfile();
  const snapshot = canonicalJSON(application);
  const preview = previewSimpleWeek(application, { asOf: "2026-12-18" });
  assert.equal(preview.status, "preview");
  assert.equal(preview.missedWeeks, 10);
  assert.equal(preview.plan.weekNumber, 12);
  assert.equal(preview.plan.startDate, "2026-12-17");
  assert.deepEqual(preview.plan.days.filter(day => day.tasks.length).map(day => day.date), ["2026-12-19", "2026-12-22"]);
  assert.equal(preview.plan.days.flatMap(day => day.tasks).length, 6);
  const next = applyNextAdaptiveWeek(application, preview, "2026-12-18");
  assert.equal(canonicalJSON(application), snapshot);
  assert.deepEqual(next.plans[0], application.plans[0]);
  assert.deepEqual(next.logs, application.logs);
  assert.deepEqual(next.customSessions, application.customSessions);
  assert.deepEqual(next.plans.at(-1).maxima, application.baseline);
  for (const missed of next.plans.slice(1, -1)) {
    assert.ok(missed.rationale.startsWith("Календарный пропуск."));
    assert.equal(missed.days.flatMap(day => day.tasks).length, 0);
    assert.deepEqual(missed.adaptation.weeklyCeiling, { pulls: 0, pushes: 0, squats: 0 });
    assert.equal(missed.testWeek, false);
    assert.equal(missed.deloadWeek, false);
  }
  for (const exercise of ["pulls", "pushes", "squats"]) {
    assert.ok(dose(next, exercise) > 0);
    assert.ok(dose(next, exercise) <= preview.plan.adaptation.weeklyCeiling[exercise]);
    assert.ok(dose(next, exercise) < application.plans[0].adaptation.weeklyCeiling[exercise]);
  }
  assert.deepEqual(fromRecords(exportRecords(next), viewOf(next)), next);
  assert.throws(() => applyNextAdaptiveWeek(application, preview, "2026-12-19"));
});

test("2.2 October regression: already saved empty week is preserved during catch-up", () => {
  const application = octoberRegressionProfile();
  const old = previewSimpleWeek(application, { asOf: "2026-10-08" }).plan;
  for (const day of old.days) {
    day.tasks = [];
    day.role = null;
    day.kind = day.crossfit ? "crossfit" : day.index === 6 || day.index === 2 ? "rest" : "recovery";
  }
  application.plans.push(old);
  const preview = previewSimpleWeek(application, { asOf: "2026-12-18" });
  assert.equal(preview.missedWeeks, 9);
  assert.equal(preview.plan.weekNumber, 12);
  const next = applyNextAdaptiveWeek(application, preview, "2026-12-18");
  assert.deepEqual(next.plans.slice(0, 2), application.plans);
  assert.deepEqual(next.logs, application.logs);
  assert.equal(next.plans.at(-1).days.flatMap(day => day.tasks).length, 6);
});

test("2.2 October regression: calendar boundaries, actual cap and two easy exposures", () => {
  let application = octoberRegressionProfile();
  assert.equal(previewSimpleWeek(application, { asOf: "2026-10-07" }).status, "week-in-progress");
  const onTime = previewSimpleWeek(application, { asOf: "2026-10-08" });
  assert.equal(onTime.plan.days.flatMap(day => day.tasks).length, 9);
  assert.deepEqual(onTime.plan.adaptation.reference, { pulls: 82, pushes: 130, squats: 299 });
  assert.deepEqual(onTime.plan.adaptation.weeklyCeiling, { pulls: 75, pushes: 119, squats: 272 });
  const partial = previewSimpleWeek(application, { asOf: "2026-10-10" });
  assert.equal(partial.plan.days.flatMap(day => day.tasks).length, 6);
  assert.ok(partial.plan.days.filter(day => day.date < "2026-10-10").every(day => !day.tasks.length));
  const lastDay = previewSimpleWeek(application, { asOf: "2026-10-14" });
  assert.equal(lastDay.calendarLimited, true);
  assert.deepEqual(lastDay.plan.adaptation.weeklyCeiling, { pulls: 0, pushes: 0, squats: 0 });
  application = applyNextAdaptiveWeek(application, onTime, "2026-10-08");
  record(application, { effort: 6 });
  application = advance(application);
  for (const exercise of ["pulls", "pushes", "squats"]) {
    const prior = onTime.plan.adaptation.weeklyCeiling[exercise];
    assert.ok(dose(application, exercise) > prior);
    assert.ok(dose(application, exercise) <= Math.floor(prior * 1.1 + 1e-8));
  }
  assert.deepEqual(application.plans.at(-1).maxima, application.baseline);
});

test("2.2 catch-up does not erase pain or confirmed zero results", () => {
  const application = octoberRegressionProfile();
  record(application, { effort: 6, zeros: true });
  const day = application.plans[0].days.find(day => day.tasks.length);
  application.logs[`0-${day.index}`].pain = true;
  const preview = previewSimpleWeek(application, { asOf: "2026-12-18" });
  assert.equal(preview.status, "preview");
  assert.equal(preview.plan.days.flatMap(day => day.tasks).length, 0);
  assert.deepEqual(preview.candidate.logs, application.logs);
  const noPain = octoberRegressionProfile();
  record(noPain, { effort: 6, zeros: true });
  const zero = previewSimpleWeek(noPain, { asOf: "2026-12-18" });
  assert.ok(zero.plan.days.flatMap(day => day.tasks).length > 0);
  assert.equal(zero.plan.days.flatMap(day => day.tasks).filter(task => task.exercise === "pulls").length, 0);
});

test("2.2 catch-up cannot consume a completed 64-week calendar cycle", () => {
  const application = octoberRegressionProfile();
  const snapshot = canonicalJSON(application);
  assert.equal(previewSimpleWeek(application, { asOf: addDays(application.settings.startDate, 64 * 7) }).status, "cycle-expired");
  assert.equal(canonicalJSON(application), snapshot);
});
