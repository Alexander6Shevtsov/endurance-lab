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
