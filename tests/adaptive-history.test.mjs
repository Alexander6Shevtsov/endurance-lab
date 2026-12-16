import assert from "node:assert/strict";
import { test } from "node:test";
import { initialApplication } from "../src/initial.mjs";
import { createTraining } from "../src/training.mjs";
import { canonicalJSON, exportRecords, fromRecords, validateBackup } from "../src/app-data.mjs";
import { inspectTrainingHistory, previewAdaptiveWeek } from "../src/adaptive-history.mjs";
import { prescribeTask } from "../src/adaptive-training.mjs";

function fixture(weeks = 1, bandsEnabled = false) {
  const application = initialApplication();
  application.settings = { ...application.settings, startDate: "2026-03-02", bandsEnabled };
  application.baseline = { pulls: 25, pushes: 36, squats: 80 };
  application.strictPulls = 20;
  const training = createTraining(() => application);
  for (let week = 0; week < weeks; week++) {
    const plan = training.generateWeek(week);
    application.plans.push(plan);
    for (const day of plan.days.filter(item => item.tasks.length)) {
      application.logs[`${week}-${day.index}`] = {
        saved: true,
        checks: Object.fromEntries(day.tasks.map(task => [task.taskId, true])),
        actual: Object.fromEntries(day.tasks.map(task => [task.taskId, task.test ? 20 : task.target])),
        exertion: 8, pain: false
      };
    }
  }
  return application;
}

function strengthDay(application, week = 0) {
  return application.plans[week].days.find(day => day.role === "strength");
}

test("Legacy totals and session RPE remain distinct from exercise RPE and actual sets", () => {
  const application = fixture();
  const day = strengthDay(application);
  const log = application.logs[`0-${day.index}`];
  log.taskExertions = { strength_strict: 5 };
  const report = inspectTrainingHistory(application);
  const strict = report.history.find(row => row.role === "strength" && row.exercise === "pulls");
  assert.equal(strict.variant, "strict");
  assert.equal(strict.rpe, 5);
  assert.equal(strict.sessionRPE, 8);
  assert.equal(strict.actualTotal, day.tasks[0].target);
  assert.equal(Object.hasOwn(strict, "actualSets"), false);
  assert.equal(report.history.find(row => row.exercise === "pushes").rpe, undefined);
  assert.ok(report.history.some(row => row.exercise === "pulls" && row.role === "long" && row.variant === "unknown"));
  assert.ok(report.review.missingExerciseRPECount > 0);
  assert.ok(report.review.crossfitVolumeUnknown);
  assert.ok(report.crossfit.every(row => row.movementVolumeKnown === false));
  assert.ok(report.crossfit.some(row => row.rpeScope === "profile-session"));
});

test("Unchecked and missing records never become successful exposure", () => {
  const application = fixture();
  const day = strengthDay(application);
  const log = application.logs[`0-${day.index}`];
  log.checks.strength_pushes = false;
  log.actual.strength_pushes = 20;
  log.checks.strength_squats = false;
  log.actual.strength_squats = 0;
  delete log.actual.strength_strict;
  const report = inspectTrainingHistory(application);
  const pushes = report.history.find(row => row.key.endsWith("/strength_pushes"));
  const squats = report.history.find(row => row.key.endsWith("/strength_squats"));
  const pulls = report.history.find(row => row.key.endsWith("/strength_strict"));
  assert.equal(pushes.status, "unknown");
  assert.equal(Object.hasOwn(pushes, "actualTotal"), false);
  assert.equal(squats.status, "skipped");
  assert.equal(pulls.status, "unknown");
  assert.equal(Object.hasOwn(report.referenceCandidates, "pushes"), false);
  assert.equal(Object.hasOwn(report.referenceCandidates, "pulls"), false);
  assert.ok(report.referenceCandidates.squats > 0);
});

test("Band work and additional exercise are reported separately, not merged into bodyweight exposure", () => {
  const application = fixture(1, true);
  const day = strengthDay(application);
  application.customSessions[`0-${day.index}`] = [{
    id: "extra_pulls", exercise: "pulls", label: "Подтягивания",
    sets: 3, reps: 10, bandCode: "off", exertion: 8, pain: false, createdAt: "2026-03-03T12:00:00.000Z"
  }];
  const report = inspectTrainingHistory(application);
  assert.equal(report.history.find(row => row.role === "strength" && row.exercise === "pushes").variant, "resisted");
  assert.equal(report.additional[0].repetitions, 30);
  assert.equal(report.exposures.pulls[0].extraReps, 30);
  assert.deepEqual(report.referenceCandidates, {});
  assert.ok(report.review.bandWorkNotComparable);
});

test("Pain with no exercise identifier is attributed conservatively to the session movements", () => {
  const application = fixture();
  const day = strengthDay(application);
  application.logs[`0-${day.index}`].pain = true;
  const result = previewAdaptiveWeek(application, { confirmedReferenceVolume: { pulls: 40, pushes: 50, squats: 100 } });
  assert.deepEqual(result.report.painMovements, ["pulls", "pushes", "squats"]);
  assert.ok(result.proposal.tasks.every(task => task.status === "paused"));
});

test("Preview requires explicit reference volumes and respects manual maxima", () => {
  const application = fixture();
  application.manualMaxima.push({ week: 1, key: "pushes", amount: 44, date: "2026-03-09T12:00:00.000Z" });
  const blocked = previewAdaptiveWeek(application);
  assert.equal(blocked.status, "needs-calibration");
  assert.equal(blocked.proposal, null);
  const reference = { pulls: 40, pushes: 60, squats: 100 };
  const result = previewAdaptiveWeek(application, { confirmedReferenceVolume: reference, legacyTechnique: "butterfly" });
  assert.equal(result.status, "preview-only");
  assert.equal(result.report.maxima.pushes, 44);
  assert.ok(result.report.history.some(row => row.exercise === "pulls" && row.role === "long" && row.variant === "butterfly"));
  for (const exercise of Object.keys(reference)) {
    const total = result.proposal.tasks.filter(task => task.exercise === exercise).reduce((sum, task) => sum + task.total, 0);
    assert.ok(total <= Math.floor(reference[exercise] * 1.10 + 1e-8));
  }
});

test("History inspection is read only and works after JSON and Firestore record round trips", () => {
  const application = fixture(5);
  const before = canonicalJSON(application);
  const normalized = validateBackup(JSON.parse(JSON.stringify(application)));
  const restored = fromRecords(exportRecords(normalized));
  const result = inspectTrainingHistory(application, { week: 4 });
  assert.deepEqual(result, inspectTrainingHistory(restored, { week: 4 }));
  assert.ok(result.history.every(row => row.week < 4));
  assert.ok(Object.values(result.exposures).flat().every(row => row.week !== 3));
  assert.equal(canonicalJSON(application), before);
  assert.throws(() => inspectTrainingHistory(application, { week: 6 }), RangeError);
});

test("Duplicate easy records from the same week cannot trigger progression", () => {
  const row = { exercise: "pulls", variant: "strict", role: "strength", week: 1, weekType: "work",
    status: "completed", setTargets: [5, 5, 5], actualSets: [5, 5, 5], rpe: 3 };
  const result = prescribeTask({ exercise: "pulls", variant: "strict", role: "strength", maximum: 20,
    week: 2, history: [row, { ...row }] });
  assert.equal(result.total, 15);
  assert.equal(result.reason, "hold");
});

test("Unknown recent feedback blocks promotion even after two easy older weeks", () => {
  const application = fixture(3);
  for (const week of [0, 1]) {
    const day = strengthDay(application, week);
    application.logs[`${week}-${day.index}`].taskExertions = { strength_strict: 5 };
  }
  const recent = strengthDay(application, 2);
  delete application.logs[`2-${recent.index}`];
  const report = inspectTrainingHistory(application, { legacyTechnique: "butterfly" });
  const result = prescribeTask({ exercise: "pulls", variant: "strict", role: "strength", maximum: 20,
    week: 3, history: report.adaptationHistory });
  assert.equal(result.reason, "hold");
  assert.equal(result.total, recent.tasks[0].target);
});


test("New feedback distinguishes incomplete sets, movement pain and actual technique", () => {
  const application = fixture();
  const day = strengthDay(application);
  const task = day.tasks[0];
  Object.assign(task, { sets: 3, reps: 6, target: 16, setTargets: [6, 5, 5], variant: "strict" });
  const log = application.logs[`0-${day.index}`];
  log.actual[task.taskId] = 16;
  log.taskExertions = { [task.taskId]: 3 };
  log.taskFeedback = { [task.taskId]: { actualSets: [8, 5, 3], restSeconds: 100, activeSeconds: 40, pain: true } };
  const report = inspectTrainingHistory(application);
  const row = report.history.find(entry => entry.key.endsWith("/strength_strict"));
  assert.deepEqual(row.actualSets, [8, 5, 3]);
  assert.deepEqual(row.setTargets, [6, 5, 5]);
  assert.equal(row.status, "partial");
  assert.equal(row.rpe, 3);
  assert.equal(row.restSeconds, 100);
  assert.equal(row.activeSeconds, 40);
  assert.deepEqual(report.painMovements, ["pulls"]);
  assert.ok(report.history.some(entry => entry.exercise === "pushes" && !entry.pain));
});


function wodFeedback(overrides = {}) {
  return { completed: true, minutes: 45, rpe: 7, pain: false,
    movements: { pulls: { repetitions: 0, effort: 0 }, pushes: { repetitions: 0, effort: 0 },
      squats: { repetitions: 120, effort: 9 } }, ...overrides };
}

test("CrossFit local fatigue and forecast reserve affect only the recorded movement", () => {
  const application = fixture(2);
  for (const plan of application.plans) {
    for (const day of plan.days) {
      const key = `${plan.index}-${day.index}`;
      const log = application.logs[key];
      if (log) log.taskExertions = Object.fromEntries(day.tasks.map(task => [task.taskId, 5]));
      if (day.crossfit) application.logs[key] = { ...log, saved: log?.saved ?? true, crossfit: { completed: false } };
    }
  }
  const plan = application.plans[1];
  const day = plan.days.find(entry => entry.crossfit && entry.kind === "training");
  assert.ok(day);
  const key = `1-${day.index}`;
  application.logs[key].crossfit = wodFeedback();
  const options = { confirmedReferenceVolume: { pulls: 100, pushes: 150, squats: 200 },
    legacyTechnique: "butterfly", forecastVolume: { pulls: 0, pushes: 0, squats: 120 } };
  const result = previewAdaptiveWeek(application, options);
  assert.equal(result.workload.sessionLoad, 315);
  assert.equal(result.workload.completedSessions, 1);
  assert.equal(result.workload.movements.squats.additionalCrossfitReps, 120);
  assert.equal(result.workload.movements.squats.readiness, .75);
  assert.equal(result.workload.movements.squats.allowProgress, false);
  assert.equal(result.workload.movements.pulls.readiness, 1);
  assert.equal(result.workload.movements.pulls.allowProgress, true);
  assert.equal(result.workload.movements.pushes.allowProgress, true);
  assert.equal(result.report.review.crossfitVolumeUnknown, false);
  assert.deepEqual(result.forecastUnknown, []);
  assert.deepEqual(result.suggestedForecast, { pulls: 0, pushes: 0, squats: 120 });
  const exposure = result.report.exposures.squats.find(row => row.week === 1);
  assert.equal(exposure.combinedComparableTotal, exposure.repetitions + 120);
  const unreserved = previewAdaptiveWeek(application, { ...options, forecastVolume: { pulls: 0, pushes: 0, squats: 0 } });
  const sum = (proposal, exercise) => proposal.tasks.filter(task => task.exercise === exercise).reduce((total, task) => total + task.total, 0);
  assert.ok(sum(result.proposal, "squats") <= 100);
  assert.equal(sum(result.proposal, "pulls"), sum(unreserved.proposal, "pulls"));
  assert.equal(sum(result.proposal, "pushes"), sum(unreserved.proposal, "pushes"));
  const exhausted = previewAdaptiveWeek(application, { ...options, forecastVolume: { pulls: 110, pushes: 0, squats: 220 } });
  assert.equal(sum(exhausted.proposal, "pulls"), 0);
  assert.equal(sum(exhausted.proposal, "squats"), 0);
  assert.ok(exhausted.proposal.tasks.filter(task => task.exercise === "pulls").every(task => task.status === "deferred"));
});

test("Missing CrossFit workload blocks progression without imposing an arbitrary readiness penalty", () => {
  const application = fixture();
  const result = previewAdaptiveWeek(application, { confirmedReferenceVolume: { pulls: 100, pushes: 100, squats: 200 } });
  assert.ok(result.workload.unknownSessions > 0);
  assert.deepEqual(result.forecastUnknown, ["pulls", "pushes", "squats"]);
  for (const movement of Object.values(result.workload.movements)) {
    assert.equal(movement.readiness, 1);
    assert.equal(movement.allowProgress, false);
    assert.equal(movement.unknownVolume, true);
  }
  const day = application.plans[0].days.find(entry => entry.crossfit);
  const key = `0-${day.index}`;
  application.logs[key] = { ...application.logs[key], saved: true, crossfit: wodFeedback({
    movements: { pulls: { repetitions: 0, effort: 0 }, pushes: { effort: 0 }, squats: { pain: true } }
  }) };
  const report = inspectTrainingHistory(application);
  assert.deepEqual(report.painMovements, ["squats"]);
  const paused = previewAdaptiveWeek(application, { confirmedReferenceVolume: { pulls: 100, pushes: 100, squats: 200 } });
  assert.ok(paused.proposal.tasks.filter(task => task.exercise === "squats").every(task => task.status === "paused"));
});

test("CrossFit fields survive backup and record round trips, reject invalid values", () => {
  const application = fixture();
  const day = application.plans[0].days.find(entry => entry.crossfit && entry.kind === "training");
  const key = `0-${day.index}`;
  application.logs[key].crossfit = wodFeedback();
  const normalized = validateBackup(application);
  assert.deepEqual(fromRecords(exportRecords(normalized)).logs[key].crossfit, application.logs[key].crossfit);
  assert.deepEqual(inspectTrainingHistory(normalized).workload, inspectTrainingHistory(application).workload);
  const invalid = structuredClone(application);
  invalid.logs[key].crossfit.movements.pulls.repetitions = -1;
  assert.throws(() => validateBackup(invalid));
  const other = structuredClone(application);
  other.logs[key].crossfit.movements.unknown = { effort: 10 };
  assert.throws(() => validateBackup(other));
  const badDay = application.plans[0].days.find(entry => !entry.crossfit);
  application.logs[`0-${badDay.index}`] = { saved: true, crossfit: wodFeedback() };
  assert.throws(() => validateBackup(application));
});

test("Workload assessment separates systemic fatigue, explicit recovery and unrelated local stress", () => {
  const application = fixture();
  const days = application.plans[0].days.filter(entry => entry.crossfit);
  for (const day of days) {
    const key = `0-${day.index}`;
    application.logs[key] = { ...application.logs[key], saved: true, crossfit: wodFeedback({
      rpe: 9, movements: { pulls: { repetitions: 0, effort: 0 }, pushes: { repetitions: 0, effort: 0 }, squats: { repetitions: 20, effort: 7 } }
    }) };
  }
  const result = previewAdaptiveWeek(application, { confirmedReferenceVolume: { pulls: 100, pushes: 100, squats: 200 },
    forecastVolume: { pulls: 0, pushes: 0, squats: 60 }, readiness: { pushes: .5 } });
  assert.equal(result.workload.heavySessions, days.length);
  assert.equal(result.workload.movements.pulls.readiness, .9);
  assert.equal(result.workload.movements.pushes.readiness, .5);
  assert.equal(result.workload.movements.squats.readiness, .9);
  assert.ok(Object.values(result.workload.movements).every(movement => !movement.allowProgress));
});


test("Continuous effort and prescribed pacing survive record round trips without inventing legacy evidence", () => {
  const application = fixture();
  const day = application.plans[0].days.find(entry => entry.role === "long");
  const task = day.tasks.find(entry => entry.exercise === "squats");
  task.variant = "bodyweight";
  task.targetCadence = 34;
  const key = `0-${day.index}`;
  const log = application.logs[key];
  log.taskExertions = { [task.taskId]: 5 };
  log.taskFeedback = { [task.taskId]: { actualSets: [task.target], activeSeconds: 100, uninterrupted: false } };
  const restored = fromRecords(exportRecords(validateBackup(application)));
  const report = inspectTrainingHistory(restored);
  const row = report.history.find(entry => entry.key.endsWith("/" + task.taskId));
  assert.equal(row.plannedCadence, 34);
  assert.equal(row.uninterrupted, false);
  assert.equal(row.status, "partial");
  assert.equal(row.activeSeconds, 100);
  assert.ok(report.history.some(entry => entry.exercise === "pushes" && !Object.hasOwn(entry, "uninterrupted")));
  assert.throws(() => validateBackup({ ...application, logs: { ...application.logs, [key]: {
    ...log, taskFeedback: { [task.taskId]: { uninterrupted: "yes" } }
  } } }));
  task.targetCadence = 301;
  assert.throws(() => validateBackup(application));
});
