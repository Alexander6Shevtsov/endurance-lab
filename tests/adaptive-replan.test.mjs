import assert from "node:assert/strict";
import { test } from "node:test";
import { initialApplication } from "../src/initial.mjs";
import { createTraining } from "../src/training.mjs";
import { canonicalJSON, exportRecords, fromRecords, validateBackup } from "../src/app-data.mjs";
import { previewRemainingWeek, applyRemainingWeek } from "../src/adaptive-replan.mjs";

function fixture({ weeks = 2, bandsEnabled = false, crossfitDays = [] } = {}) {
  const application = initialApplication();
  application.settings = { ...application.settings, startDate: "2026-03-02", bandsEnabled, crossfitDays, technique: "strict" };
  application.baseline = { pulls: 25, pushes: 36, squats: 80 };
  application.strictPulls = 25;
  const training = createTraining(() => application);
  for (let week = 0; week < weeks; week++) {
    const plan = training.generateWeek(week);
    application.plans.push(plan);
    if (week === weeks - 1) continue;
    for (const day of plan.days.filter(item => item.tasks.length)) recordDay(application, week, day);
  }
  application.viewWeek = weeks - 1;
  application.step = 3;
  return validateBackup(application);
}

function recordDay(application, week, day, extra = {}) {
  application.logs[`${week}-${day.index}`] = {
    saved: true, checks: Object.fromEntries(day.tasks.map(task => [task.taskId, true])),
    actual: Object.fromEntries(day.tasks.map(task => [task.taskId, task.test ? 20 : task.target])),
    exertion: 7, ...extra
  };
}

function options(asOf, reference = { pulls: 100, pushes: 100, squats: 100 }) {
  return { asOf, confirmedReferenceVolume: reference,
    remainingExternalVolume: { pulls: 0, pushes: 0, squats: 0 }, readiness: { pulls: .75, pushes: .75, squats: .75 } };
}

function profileDays(application) {
  return application.plans.at(-1).days.filter(day => day.tasks.length);
}

test("Remaining-week replan protects today, earlier plans and any recorded future day without mutation", () => {
  const application = fixture();
  const week = application.plans.at(-1);
  const [first, second, third] = profileDays(application);
  recordDay(application, week.index, first);
  recordDay(application, week.index, third, { notes: "Future entry" });
  const before = canonicalJSON(application);
  const preview = previewRemainingWeek(application, options(first.date));
  assert.equal(preview.status, "preview");
  assert.ok(preview.changes.length);
  assert.ok(preview.changes.every(change => change.day === second.index && change.after <= change.before));
  const result = applyRemainingWeek(application, preview, first.date);
  assert.equal(canonicalJSON(application), before);
  assert.deepEqual(result.plans[0], application.plans[0]);
  assert.deepEqual(result.logs, application.logs);
  assert.deepEqual(result.customSessions, application.customSessions);
  assert.deepEqual(result.plans[1].days.find(day => day.index === first.index), first);
  assert.deepEqual(result.plans[1].days.find(day => day.index === third.index), third);
  assert.deepEqual(fromRecords(exportRecords(result), { step: result.step, viewWeek: result.viewWeek, selectedDay: result.selectedDay }), result);
});

test("Replan protects additional exercise dates, even without a saved profile result", () => {
  const application = fixture();
  const [first, second, third] = profileDays(application);
  application.customSessions[`1-${second.index}`] = [{ id: "extra_pull", exercise: "pulls", label: "Подтягивания",
    sets: 2, reps: 6, bandCode: "off", exertion: 8, pain: false, createdAt: "2026-03-09T12:00:00.000Z" }];
  const preview = previewRemainingWeek(application, options(first.date));
  assert.equal(preview.status, "preview");
  assert.ok(preview.changes.every(change => change.day === third.index));
  assert.ok(preview.lockedDates.includes(second.date));
  assert.deepEqual(preview.candidate.customSessions, application.customSessions);
  assert.deepEqual(preview.candidate.plans[1].days.find(day => day.index === second.index), second);
  assert.ok(preview.summaries.pulls.spent >= first.tasks.find(task => task.exercise === "pulls").target + 12);
});

test("Known actual profile volume, additional WOD and reserved volume share one budget", () => {
  const application = fixture({ crossfitDays: [1, 3, 5] });
  const [first] = profileDays(application);
  assert.equal(first.crossfit, true);
  const logKey = `1-${first.index}`;
  recordDay(application, 1, first, { crossfit: { completed: true, rpe: 7,
    movements: { pulls: { repetitions: 0, effort: 0 }, pushes: { repetitions: 0, effort: 0 }, squats: { repetitions: 45, effort: 7 } } } });
  const squatTask = first.tasks.find(task => task.exercise === "squats");
  application.logs[logKey].actual[squatTask.taskId] = 60;
  const input = options(first.date, { pulls: 100, pushes: 100, squats: 120 });
  input.remainingExternalVolume.squats = 20;
  const preview = previewRemainingWeek(application, input);
  assert.equal(preview.status, "preview");
  assert.equal(preview.summaries.squats.spent, 105);
  assert.equal(preview.summaries.squats.ceiling, 132);
  assert.equal(preview.summaries.squats.external, 20);
  assert.ok(preview.summaries.squats.scheduled <= 7);
  assert.equal(preview.summaries.squats.overBudget, false);
  assert.deepEqual(preview.candidate.logs, application.logs);
});

test("Pain removes only eligible future affected movement, resistance stays unchanged otherwise", () => {
  const application = fixture({ bandsEnabled: true });
  const [first, second, third] = profileDays(application);
  const affected = first.tasks.find(task => task.exercise === "squats");
  recordDay(application, 1, first, { taskFeedback: { [affected.taskId]: { pain: true } } });
  const preview = previewRemainingWeek(application, options(first.date));
  assert.equal(preview.status, "preview");
  for (const day of [second, third]) {
    const updated = preview.candidate.plans[1].days.find(item => item.index === day.index);
    assert.ok(!updated.tasks.some(task => task.exercise === "squats"));
    assert.deepEqual(updated.tasks.find(task => task.exercise === "pushes"), day.tasks.find(task => task.exercise === "pushes"));
  }
  assert.equal(preview.summaries.pushes.incompatible, true);
  assert.equal(preview.summaries.squats.pain, true);
  assert.deepEqual(preview.candidate.plans[1].days.find(day => day.index === first.index), first);
});

test("Unknown profile work is reserved conservatively and exhausted budgets defer future days", () => {
  const application = fixture();
  const [first] = profileDays(application);
  const input = options(first.date, { pulls: 0, pushes: 0, squats: 0 });
  const preview = previewRemainingWeek(application, input);
  assert.equal(preview.status, "preview");
  for (const task of first.tasks) {
    assert.equal(preview.summaries[task.exercise].spent, task.target);
    assert.ok(preview.summaries[task.exercise].uncertainDates.includes(first.date));
    assert.equal(preview.summaries[task.exercise].scheduled, 0);
  }
  assert.ok(preview.candidate.plans[1].days.filter(day => day.date > first.date).every(day => !day.tasks.length && day.kind !== "training"));
});

test("Replanning is reduction-only per set and never shortens explicit rest or raises cadence", () => {
  const application = fixture();
  const [first, second, third] = profileDays(application);
  const density = second.tasks.find(task => task.exercise === "pulls");
  density.restSeconds = 210;
  const long = third.tasks.find(task => task.exercise === "squats");
  long.targetCadence = 34;
  const input = options(first.date, { pulls: 1000, pushes: 1000, squats: 1000 });
  input.readiness = { pulls: 1, pushes: 1, squats: 1 };
  const preview = previewRemainingWeek(application, input);
  assert.equal(preview.status, "preview");
  for (const day of [second, third]) {
    for (const task of preview.candidate.plans[1].days.find(entry => entry.index === day.index).tasks) {
      const prior = day.tasks.find(entry => entry.taskId === task.taskId);
      assert.ok(task.target <= prior.target && task.sets <= prior.sets);
      assert.ok(task.setTargets.every((value, position) => value <= (prior.setTargets?.[position] ?? prior.reps)));
      if (prior.restSeconds !== undefined) assert.ok(task.restSeconds >= prior.restSeconds);
      if (prior.targetCadence !== undefined) assert.ok(task.targetCadence <= prior.targetCadence);
      else assert.equal(task.targetCadence, undefined);
    }
  }
});

test("Missing calibration, invalid date, test week and expired plan are not silently recalculated", () => {
  const application = fixture();
  const [first] = profileDays(application);
  assert.equal(previewRemainingWeek(application, { asOf: first.date }).status, "needs-calibration");
  assert.equal(previewRemainingWeek(application, options("2026-04-01")).status, "unavailable");
  assert.throws(() => previewRemainingWeek(application, options("2026-02-31")), RangeError);
  const testWeek = fixture({ weeks: 8 });
  assert.equal(previewRemainingWeek(testWeek, options("2026-04-19")).status, "unavailable");
});

test("Applying a stale or tampered preview is refused, including new results and midnight", () => {
  const application = fixture();
  const [first, second] = profileDays(application);
  const preview = previewRemainingWeek(application, options(first.date));
  assert.equal(preview.status, "preview");
  const changed = structuredClone(application);
  recordDay(changed, 1, second);
  assert.throws(() => applyRemainingWeek(changed, preview, first.date));
  assert.throws(() => applyRemainingWeek(application, preview, second.date));
  const tampered = structuredClone(preview);
  tampered.candidate.plans[0].rationale = "Changed";
  assert.throws(() => applyRemainingWeek(application, tampered, first.date));
});
