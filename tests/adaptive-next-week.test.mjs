import assert from "node:assert/strict";
import { test } from "node:test";
import { initialApplication } from "../src/initial.mjs";
import { createTraining } from "../src/training.mjs";
import { canonicalJSON, exportRecords, fromRecords, validateBackup } from "../src/app-data.mjs";
import { inspectTrainingHistory } from "../src/adaptive-history.mjs";
import { previewNextAdaptiveWeek, applyNextAdaptiveWeek } from "../src/adaptive-next-week.mjs";
import { addDays } from "../src/shared.mjs";
import { adviseCrossfitDay } from "../src/adaptive-crossfit-day.mjs";
import { prescribeTask } from "../src/adaptive-training.mjs";
import { assessDeload, estimateWeeklyVolume } from "../src/adaptive-weekly-volume.mjs";
import { inspectProgressForecast, projectMaximum } from "../src/progress-forecast.mjs";

function fixture({ bands = false, weeks = 1, crossfitDays = [] } = {}) {
  const application = initialApplication();
  application.settings = { ...application.settings, startDate: "2026-03-02", technique: "butterfly",
    bandsEnabled: bands, crossfitDays };
  application.baseline = { pulls: 25, pushes: 36, squats: 80 };
  application.strictPulls = 20;
  for (let week = 0; week < weeks; week++) {
    const plan = createTraining(() => application).generateWeek(week);
    application.plans.push(plan);
    recordWeek(application, plan);
  }
  application.step = 3;
  application.viewWeek = weeks - 1;
  return validateBackup(application);
}

function recordWeek(application, plan, effort = 5) {
  for (const day of plan.days) {
    const tasks = day.tasks;
    if (!tasks.length && !day.crossfit) continue;
    application.logs[`${plan.index}-${day.index}`] = { saved: true,
      checks: Object.fromEntries(tasks.map(task => [task.taskId, true])),
      actual: Object.fromEntries(tasks.map(task => [task.taskId, task.test ? 20 : task.target])),
      taskExertions: Object.fromEntries(tasks.map(task => [task.taskId, effort])),
      taskFeedback: Object.fromEntries(tasks.filter(task => !task.test).map(task => [task.taskId, {
        actualSets: task.setTargets ?? Array(task.sets).fill(task.reps), uninterrupted: true,
        ...(task.restSeconds !== undefined ? { restSeconds: task.restSeconds } : {})
      }])),
      exertion: effort,
      ...(day.crossfit ? { crossfit: { completed: false } } : {})
    };
  }
}

function options(application, overrides = {}) {
  return { asOf: "2026-03-02", reference: { pulls: 100, pushes: 150, squats: 300 },
    forecast: { pulls: 0, pushes: 0, squats: 0 }, readiness: { pulls: 1, pushes: 1, squats: 1 },
    bandReference: { pushes: 30, squats: 40 }, ...overrides };
}

function tasksOf(preview, exercise, variant) {
  return preview.plan.days.flatMap(day => day.tasks).filter(task => task.exercise === exercise &&
    (variant === undefined || task.variant === variant));
}

test("Activation creates a new adaptive week without modifying old plans or records", () => {
  const application = fixture();
  const before = canonicalJSON(application);
  const input = options(application);
  const preview = previewNextAdaptiveWeek(application, input);
  assert.equal(preview.status, "preview");
  assert.equal(preview.plan.engine, "adaptive-v2");
  assert.equal(preview.plan.index, 1);
  assert.equal(preview.plan.crossfitFactor, 1);
  assert.deepEqual(tasksOf(preview, "pulls", "strict")[0].setTargets, [9, 9, 9]);
  assert.deepEqual(tasksOf(preview, "pushes")[0].setTargets, [16, 16, 16]);
  assert.ok(tasksOf(preview, "squats").some(task => task.setTargets.length === 1 && task.target === 56));
  const next = applyNextAdaptiveWeek(application, preview, input.asOf);
  assert.equal(canonicalJSON(application), before);
  assert.deepEqual(next.plans[0], application.plans[0]);
  assert.deepEqual(next.logs, application.logs);
  assert.deepEqual(next.manualMaxima, application.manualMaxima);
  assert.deepEqual(fromRecords(exportRecords(next), { step: next.step, viewWeek: next.viewWeek, selectedDay: next.selectedDay }), next);
});

test("Confirmed forecasts reserve weekly bodyweight budget while bands are independent", () => {
  const application = fixture({ bands: true, crossfitDays: [1, 3, 5] });
  const input = options(application, { reference: { pulls: 30, pushes: 50, squats: 100 },
    forecast: { pulls: 10, pushes: 20, squats: 70 } });
  const preview = previewNextAdaptiveWeek(application, input);
  assert.equal(preview.status, "preview");
  for (const exercise of ["pulls", "pushes", "squats"]) {
    const total = tasksOf(preview, exercise).filter(task => task.variant !== "resisted").reduce((sum, task) => sum + task.target, 0);
    assert.ok(total + input.forecast[exercise] <= Math.floor(input.reference[exercise] * 1.1 + 1e-8));
  }
  const band = tasksOf(preview, "pushes", "resisted")[0];
  assert.equal(band.bandCode, application.settings.bands.pushes);
  assert.ok(band.target <= 33);
  assert.equal(tasksOf(preview, "pushes", "bodyweight").some(task => task.taskId.includes("strength")), false);
  assert.equal(preview.plan.adaptation.bandReference.pushes, 30);
  const deferred = previewNextAdaptiveWeek(application, { ...input, bandReference: { pushes: 0, squats: 0 } });
  assert.equal(tasksOf(deferred, "pushes", "resisted").length, 0);
});

test("Missing references, readiness or enabled band budget prevent generation", () => {
  const application = fixture({ bands: true });
  assert.equal(previewNextAdaptiveWeek(application, { asOf: "2026-03-02" }).status, "needs-calibration");
  assert.equal(previewNextAdaptiveWeek(application, options(application, { bandReference: {} })).status, "needs-calibration");
  assert.throws(() => previewNextAdaptiveWeek(application, options(application, { forecast: { pulls: -1, pushes: 0, squats: 0 } })), RangeError);
});

test("Pain pauses only the affected movement; exact clearance eases return and new pain invalidates it", () => {
  const application = fixture({ bands: true });
  const day = application.plans[0].days.find(entry => entry.role === "strength");
  const task = day.tasks.find(entry => entry.exercise === "pushes");
  application.logs[`0-${day.index}`].taskFeedback[task.taskId].pain = true;
  const paused = previewNextAdaptiveWeek(application, options(application));
  assert.equal(tasksOf(paused, "pushes").length, 0);
  assert.ok(tasksOf(paused, "pulls").length);
  const clearance = inspectTrainingHistory(application).painEvents.pushes;
  const input = options(application, { painClearance: { pushes: clearance } });
  const cleared = previewNextAdaptiveWeek(application, input);
  assert.equal(cleared.effective.pushes, .5);
  assert.ok(tasksOf(cleared, "pushes").length);
  assert.deepEqual(cleared.plan.adaptation.painClearance.pushes, clearance);
  const next = applyNextAdaptiveWeek(application, cleared, input.asOf);
  recordWeek(next, next.plans.at(-1));
  const nextDay = next.plans.at(-1).days.find(entry => entry.tasks.some(item => item.exercise === "pushes"));
  const nextTask = nextDay.tasks.find(item => item.exercise === "pushes");
  next.logs[`1-${nextDay.index}`].taskFeedback[nextTask.taskId].pain = true;
  const changed = previewNextAdaptiveWeek(next, options(next, { painClearance: { pushes: clearance } }));
  assert.equal(tasksOf(changed, "pushes").length, 0);
});

test("Next-week generation never fills expired dates or silently prescribes a maximum test", () => {
  const application = fixture({ weeks: 7, crossfitDays: [0, 1, 2, 4, 6] });
  const preview = previewNextAdaptiveWeek(application, options(application, { asOf: "2026-04-23" }));
  assert.equal(preview.plan.testWeek, false);
  assert.ok(preview.plan.days.filter(day => day.date < "2026-04-23").every(day => day.tasks.length === 0));
  assert.ok(preview.plan.days.flatMap(day => day.tasks).every(task => !task.test));
  assert.ok(preview.plan.days.filter(day => day.tasks.length).length <= 2);
});

test("Stale or tampered next-week previews are refused", () => {
  const application = fixture();
  const input = options(application);
  const preview = previewNextAdaptiveWeek(application, input);
  const changed = structuredClone(application);
  changed.baseline.pulls++;
  assert.throws(() => applyNextAdaptiveWeek(changed, preview, input.asOf));
  assert.throws(() => applyNextAdaptiveWeek(application, preview, "2026-03-03"));
  const tampered = structuredClone(preview);
  tampered.candidate.plans[0].rationale = "Changed";
  assert.throws(() => applyNextAdaptiveWeek(application, tampered, input.asOf));
});

test("After two adaptive exposures resistance progresses only on the same chosen band", () => {
  let application = fixture({ bands: true });
  for (let count = 0; count < 4; count++) {
    const input = options(application);
    const preview = previewNextAdaptiveWeek(application, input);
    application = applyNextAdaptiveWeek(application, preview, input.asOf);
    recordWeek(application, application.plans.at(-1), 3);
  }
  const before = previewNextAdaptiveWeek(application, options(application));
  const band = tasksOf(before, "pushes", "resisted")[0];
  assert.equal(band.bandCode, "light");
  application.settings.bands.pushes = "mediumLight";
  application.settings.bandOverrideWeek = application.plans.length;
  const changed = previewNextAdaptiveWeek(application, options(application));
  const changedBand = tasksOf(changed, "pushes", "resisted")[0];
  assert.equal(changedBand.bandCode, "mediumLight");
  assert.equal(changedBand.target, 12);
});

test("Low readiness produces a deload and preserves independent movement budgets", () => {
  const application = fixture();
  const preview = previewNextAdaptiveWeek(application, options(application, { readiness: { pulls: .75, pushes: .5, squats: 1 } }));
  assert.equal(preview.plan.deloadWeek, true);
  assert.equal(preview.effective.pushes, .5);
  assert.ok(preview.plan.days.flatMap(day => day.tasks).every(task => task.targetRPE === 5));
});


test("Interrupted and painful maximum attempts do not replace verified maxima", () => {
  const application = fixture({ weeks: 8 });
  const plan = application.plans.at(-1);
  assert.equal(plan.testWeek, true);
  for (const day of plan.days.filter(entry => entry.tasks.length)) {
    const task = day.tasks[0];
    const log = application.logs[`7-${day.index}`];
    log.actual[task.taskId] = 100;
    log.taskFeedback = { [task.taskId]: task.exercise === "pulls" ? { uninterrupted: false } :
      task.exercise === "pushes" ? { pain: true } : { uninterrupted: true } };
  }
  const normalized = validateBackup(application);
  const training = createTraining(() => normalized);
  assert.deepEqual(training.currentMaxima(), { pulls: 25, pushes: 36, squats: 100 });
  assert.deepEqual(training.maximumHistory().at(-1).maxima, { pulls: 25, pushes: 36, squats: 100 });
  assert.equal(training.summaryForWeek(7).sessionsWithPain, 1);
});


test("Integrated adaptive calendar and persistence: 384 weeks across six trajectories", () => {
  let totalWeeks = 0;
  for (const crossfitDays of [[], [1, 3, 5], [0, 1, 2, 4, 6]]) {
    for (const bands of [false, true]) {
      let application = fixture({ bands, crossfitDays });
      totalWeeks++;
      for (let week = 1; week < 64; week++) {
        const previous = application.plans.at(-1);
        const asOf = addDays(previous.startDate, 7);
        const input = options(application, {
          asOf,
          reference: { pulls: 100, pushes: 150, squats: 300 },
          forecast: { pulls: 10, pushes: 20, squats: 40 },
          readiness: week % 7 === 0 ? { pulls: .75, pushes: .5, squats: 1 } : { pulls: 1, pushes: 1, squats: 1 },
          bandReference: { pushes: week % 11 === 0 ? 0 : 30, squats: 40 },
          cadenceGoals: { squats: 45 }
        });
        if (week % 9 === 0) {
          input.painClearance = inspectTrainingHistory(application).painEvents;
        }
        const preview = previewNextAdaptiveWeek(application, input);
        assert.equal(preview.status, "preview");
        assert.equal(preview.plan.startDate, asOf);
        assert.equal(preview.plan.engine, "adaptive-v2");
        assert.ok(preview.plan.days.filter(day => day.tasks.length).length <= (crossfitDays.length >= 4 ? 2 : 3));
        for (const exercise of ["pulls", "pushes", "squats"]) {
          const tasks = tasksOf(preview, exercise);
          const unresisted = tasks.filter(task => task.variant !== "resisted");
          const resisted = tasks.filter(task => task.variant === "resisted");
          assert.ok(unresisted.reduce((sum, task) => sum + task.target, 0) + input.forecast[exercise] <= Math.floor(input.reference[exercise] * 1.1 + 1e-8));
          if (resisted.length) assert.ok(bands && resisted.every(task => task.bandCode === application.settings.bands[exercise]));
          for (const task of tasks) {
            assert.equal(task.setTargets.length, task.sets);
            assert.equal(task.setTargets.reduce((sum, count) => sum + count, 0), task.target);
            assert.ok(task.setTargets.every(count => Number.isSafeInteger(count) && count > 0));
          }
        }
        const before = canonicalJSON(exportRecords(application));
        const next = applyNextAdaptiveWeek(application, preview, asOf);
        assert.equal(canonicalJSON(exportRecords(application)), before);
        assert.deepEqual(next.plans.slice(0, -1), application.plans);
        assert.deepEqual(next.logs, application.logs);
        assert.deepEqual(next.customSessions, application.customSessions);
        application = next;
        recordWeek(application, application.plans.at(-1), week % 5 === 0 ? 9 : 5);
        if (week % 13 === 0) {
          const day = application.plans.at(-1).days.find(entry => entry.tasks.some(task => task.exercise === "squats"));
          if (day) {
            const task = day.tasks.find(entry => entry.exercise === "squats");
            application.logs[`${week}-${day.index}`].taskFeedback[task.taskId].pain = true;
          }
        }
        totalWeeks++;
      }
      assert.equal(previewNextAdaptiveWeek(application, options(application)).status, "unavailable");
    }
  }
  assert.equal(totalWeeks, 384);
});


function crossfitDayFixture() {
  const legacy = fixture({ crossfitDays: [1, 3, 5] });
  const input = options(legacy, { reference: { pulls: 150, pushes: 200, squats: 400 } });
  const application = applyNextAdaptiveWeek(legacy, previewNextAdaptiveWeek(legacy, input), input.asOf);
  const plan = application.plans.at(-1);
  const day = plan.days.find(entry => entry.crossfit && entry.tasks.length);
  assert.ok(day);
  return { application, plan, day, input: { week: plan.index, day: day.index, overlap: { pulls: true, pushes: false, squats: true } } };
}

function wodFeedback(overrides = {}) {
  return { completed: true, rpe: 7, movements: {
    pulls: { repetitions: 20, effort: 5 }, pushes: { repetitions: 0, effort: 0 },
    squats: { repetitions: 40, effort: 8 }, ...overrides
  } };
}

test("CrossFit day advice separates before and after without writing plans or records", () => {
  const { application, input } = crossfitDayFixture();
  const original = canonicalJSON(application);
  const advice = adviseCrossfitDay(application, input);
  assert.equal(advice.find(entry => entry.exercise === "pushes").phase, "before");
  assert.equal(advice.find(entry => entry.exercise === "pulls").reason, "await-wod");
  assert.equal(advice.find(entry => entry.exercise === "squats").total, 0);
  assert.equal(canonicalJSON(application), original);
});

test("Actual CrossFit effort reduces remaining tasks independently, never increasing a set", () => {
  const { application, input } = crossfitDayFixture();
  const advice = adviseCrossfitDay(application, { ...input, crossfit: wodFeedback() });
  const pulls = advice.find(entry => entry.exercise === "pulls");
  const pushes = advice.find(entry => entry.exercise === "pushes");
  const squats = advice.find(entry => entry.exercise === "squats");
  assert.equal(pulls.phase, "after");
  assert.equal(pulls.reason, "reduced");
  assert.equal(pushes.reason, "hold");
  assert.equal(squats.reason, "reduced");
  assert.ok(squats.total <= squats.original.reduce((total, amount) => total + amount, 0) * .5);
  for (const entry of advice) assert.ok(entry.setTargets.every((amount, position) => amount <= entry.original[position]));
});

test("Unknown, painful, extremely demanding and over-budget movements never receive extra work", () => {
  const { application, input } = crossfitDayFixture();
  const advice = adviseCrossfitDay(application, { ...input, crossfit: wodFeedback({
    pulls: { repetitions: 30 }, pushes: { repetitions: 10, effort: 9 }, squats: { repetitions: 20, effort: 5, pain: true }
  }) });
  assert.deepEqual(advice.map(entry => entry.reason), ["unknown-wod", "high-effort", "pain"]);
  assert.ok(advice.every(entry => entry.total === 0));
  const excessive = adviseCrossfitDay(application, { ...input, crossfit: wodFeedback({ pulls: { repetitions: 999, effort: 4 } }) });
  assert.equal(excessive[0].reason, "budget");
  const heavy = adviseCrossfitDay(application, { ...input, crossfit: { ...wodFeedback(), rpe: 9 } });
  assert.ok(heavy.every(entry => entry.reason === "high-effort" && entry.total === 0));
});

test("Entered profile results remain protected and forecast is not charged twice", () => {
  const { application, input, plan, day } = crossfitDayFixture();
  const task = day.tasks.find(entry => entry.exercise === "pulls");
  const adjusted = structuredClone(application);
  adjusted.plans[plan.index].adaptation.forecast.pulls = 40;
  const before = adviseCrossfitDay(adjusted, { ...input, crossfit: wodFeedback() });
  const within = adviseCrossfitDay(adjusted, { ...input, crossfit: wodFeedback({ pulls: { repetitions: 40, effort: 5 } }) });
  assert.equal(before[0].total, within[0].total);
  const recorded = adviseCrossfitDay(adjusted, { ...input, crossfit: wodFeedback(), recorded: { [task.taskId]: 0 } });
  assert.equal(recorded[0].phase, "recorded");
  assert.equal(recorded[0].total, 0);
  assert.equal(adviseCrossfitDay(adjusted, { ...input, overlap: {} })[0].reason, "choose-overlap");
});

test("Confirmed reduced and paused daily prescriptions round-trip without misclassifying performance", () => {
  const { application, plan, day, input } = crossfitDayFixture();
  const crossfit = wodFeedback({ squats: { repetitions: 40, effort: 9 } });
  const advice = adviseCrossfitDay(application, { ...input, crossfit });
  const pulls = advice.find(entry => entry.exercise === "pulls");
  const squats = advice.find(entry => entry.exercise === "squats");
  const original = canonicalJSON(application.plans);
  const key = `${plan.index}-${day.index}`;
  application.logs[key] = { saved: true, checks: { [pulls.taskId]: true, [squats.taskId]: true },
    actual: { [pulls.taskId]: pulls.total, [squats.taskId]: 0 }, crossfit, exertion: 5,
    taskExertions: { [pulls.taskId]: 5 },
    taskFeedback: { [pulls.taskId]: { actualSets: pulls.setTargets, uninterrupted: true,
      dayPrescription: { phase: pulls.phase, reason: pulls.reason, setTargets: pulls.setTargets } },
      [squats.taskId]: { dayPrescription: { phase: squats.phase, reason: squats.reason, setTargets: [] } } } };
  const clean = validateBackup(application);
  assert.deepEqual(fromRecords(exportRecords(clean)).logs, clean.logs);
  assert.equal(canonicalJSON(clean.plans), original);
  const rows = inspectTrainingHistory(clean).history.filter(row => row.week === plan.index && row.day === day.index);
  const completed = rows.find(row => row.exercise === "pulls");
  const paused = rows.find(row => row.exercise === "squats");
  assert.equal(completed.status, "completed");
  assert.equal(completed.adjusted, true);
  assert.deepEqual(completed.originalSetTargets, pulls.original);
  assert.equal(paused.status, "skipped");
  assert.equal(paused.actualTotal, 0);
  const summary = createTraining(() => clean).summaryForWeek(plan.index);
  assert.equal(summary.adjustedCount, 1);
  assert.equal(summary.pausedCount, 1);
  assert.equal(summary.checkedCount, 1);
  assert.equal(summary.finished, 1);
  const prescription = prescribeTask({ exercise: "pulls", variant: completed.variant, role: completed.role, maximum: 25,
    week: plan.index + 1, history: [completed] });
  assert.equal(prescription.reason, "hold-after-adjustment");
  assert.equal(prescription.total, pulls.original.reduce((total, amount) => total + amount, 0));
  const excessive = structuredClone(clean);
  excessive.logs[key].taskFeedback[pulls.taskId].dayPrescription.setTargets = [pulls.original[0] + 1];
  assert.throws(() => validateBackup(excessive));
  const incorrect = structuredClone(clean);
  incorrect.logs[key].actual[squats.taskId] = 1;
  assert.throws(() => validateBackup(incorrect));
  const missing = structuredClone(clean);
  delete missing.logs[key].crossfit;
  assert.throws(() => validateBackup(missing));
});

test("Accepted recommendations remain reserved during subsequent same-day calculations", () => {
  const { application, input } = crossfitDayFixture();
  const before = adviseCrossfitDay(application, input);
  const pushes = before.find(entry => entry.exercise === "pushes");
  const after = adviseCrossfitDay(application, { ...input, crossfit: wodFeedback(),
    accepted: { [pushes.taskId]: { phase: pushes.phase, reason: pushes.reason, setTargets: pushes.setTargets } } });
  assert.equal(after.find(entry => entry.taskId === pushes.taskId).reason, "recorded");
});

test("Exact weekly volume reserves forecast without a second ten-percent increase and survives records", () => {
  const application = fixture({ crossfitDays: [1, 3, 5] });
  const input = options(application, { automaticVolume: true, reference: { pulls: 30, pushes: 50, squats: 100 },
    forecast: { pulls: 10, pushes: 20, squats: 70 } });
  const preview = previewNextAdaptiveWeek(application, input);
  assert.equal(preview.status, "preview");
  assert.deepEqual(preview.plan.adaptation.weeklyCeiling, input.reference);
  for (const exercise of ["pulls", "pushes", "squats"]) {
    const total = tasksOf(preview, exercise).filter(task => task.variant !== "resisted").reduce((sum, task) => sum + task.target, 0);
    assert.ok(total + input.forecast[exercise] <= input.reference[exercise]);
  }
  const next = applyNextAdaptiveWeek(application, preview, input.asOf);
  assert.deepEqual(fromRecords(exportRecords(next), { step: next.step, viewWeek: next.viewWeek, selectedDay: next.selectedDay }), next);
  assert.throws(() => applyNextAdaptiveWeek(next, preview, input.asOf));
});

test("Weekly recovery reduces the exact ceiling but preserves the confirmed baseline", () => {
  const application = fixture();
  const input = options(application, { automaticVolume: true, readiness: { pulls: .75, pushes: .9, squats: 1 } });
  const preview = previewNextAdaptiveWeek(application, input);
  assert.deepEqual(preview.plan.adaptation.reference, input.reference);
  assert.deepEqual(preview.plan.adaptation.weeklyCeiling, { pulls: 80, pushes: 135, squats: 300 });
});

function volumeReport(effort = 6) {
  return { week: 2, technique: "strict", additional: [], crossfit: [],
    history: [0, 1].map(week => ({ week, exercise: "pulls", variant: "strict", weekType: "work",
      status: "completed", actualTotal: 100, rpe: effort, uninterrupted: true })) };
}
function volumeEstimate(report, options = {}) {
  return estimateWeeklyVolume({ report, exercise: "pulls", baseline: 100, weekFinished: true, ...options });
}
test("Two easy comparable weeks permit five percent and two low RPE weeks ten percent", () => {
  assert.equal(volumeEstimate(volumeReport()).ceiling, 105);
  assert.equal(volumeEstimate(volumeReport(5)).ceiling, 110);
});
test("Unknown, adjusted, mixed technique, missed, or unfinished observations never increase volume", () => {
  for (const change of [{ status: "unknown" }, { status: "skipped" }, { adjusted: true },
    { phase: "after" }, { variant: "butterfly" }, { rpe: undefined }]) {
    const report = volumeReport();
    Object.assign(report.history[1], change);
    assert.equal(volumeEstimate(report).ceiling, 100);
  }
  assert.equal(volumeEstimate(volumeReport(), { weekFinished: false }).ceiling, 100);
});
test("Fatigue, deload and pain reduce the ceiling without losing the baseline", () => {
  const report = volumeReport();
  for (const [options, expected] of [[{ readiness: .9 }, 90], [{ readiness: .75 }, 80],
    [{ deload: true }, 60], [{ paused: true }, 0], [{ returning: true }, 50]]) {
    const result = volumeEstimate(report, options);
    assert.equal(result.reference, 100);
    assert.equal(result.ceiling, expected);
  }
});
test("CrossFit pull-ups without technique confirmation and separate resisted work prevent increases", () => {
  const report = volumeReport();
  report.crossfit.push({ week: 1, completed: true, rpe: 5, movements: { pulls: { repetitions: 20, effort: 3 } } });
  assert.equal(volumeEstimate(report).ceiling, 100);
  report.crossfit = [];
  report.additional.push({ week: 1, exercise: "pulls", bandCode: "red", repetitions: 20, rpe: 4 });
  assert.equal(volumeEstimate(report).ceiling, 100);
});

test("Persisted exact weekly ceilings cannot exceed their confirmed references", () => {
  const application = fixture();
  const input = options(application, { automaticVolume: true });
  const preview = previewNextAdaptiveWeek(application, input);
  const next = applyNextAdaptiveWeek(application, preview, input.asOf);
  assert.deepEqual(validateBackup(next).plans.at(-1).adaptation.weeklyCeiling, input.reference);
  for (const exercise of ["pulls", "pushes", "squats"]) {
    const tampered = structuredClone(next);
    const adaptation = tampered.plans.at(-1).adaptation;
    adaptation.weeklyCeiling[exercise] = adaptation.reference[exercise] + 1;
    assert.throws(() => validateBackup(tampered));
  }
});

test("Automatic weekly budgets remain bounded over 72 adaptive weeks with CrossFit and resistance", () => {
  let totalWeeks = 0;
  const exercises = ["pulls", "pushes", "squats"];
  for (const crossfitDays of [[], [1, 3, 5], [0, 1, 2, 4, 6]]) {
    for (const bands of [false, true]) {
      let application = fixture({ bands, crossfitDays });
      application.settings.technique = "strict";
      for (let week = 1; week <= 12; week++) {
        const previous = application.plans.at(-1);
        const asOf = addDays(previous.startDate, 7);
        const reference = previous.adaptation?.reference ?? { pulls: 45, pushes: 70, squats: 140 };
        const input = options(application, {
          asOf, automaticVolume: true, reference,
          forecast: week % 6 === 0 ? { pulls: 999, pushes: 999, squats: 999 } :
            crossfitDays.length ? { pulls: 5, pushes: 10, squats: 20 } : { pulls: 0, pushes: 0, squats: 0 },
          readiness: week % 5 === 0 ? { pulls: .75, pushes: .9, squats: 1 } : { pulls: 1, pushes: 1, squats: 1 }
        });
        const before = canonicalJSON(exportRecords(application));
        const preview = previewNextAdaptiveWeek(application, input);
        assert.equal(preview.status, "preview");
        const repeated = previewNextAdaptiveWeek(application, input);
        assert.deepEqual(repeated.plan, preview.plan);
        for (const exercise of exercises) {
          const result = preview.volume[exercise];
          const adaptation = preview.plan.adaptation;
          const total = tasksOf(preview, exercise).filter(task => task.variant !== "resisted")
            .reduce((sum, task) => sum + task.target, 0);
          assert.equal(result.baseline, reference[exercise]);
          assert.equal(adaptation.reference[exercise], result.reference);
          assert.equal(adaptation.weeklyCeiling[exercise], result.ceiling);
          assert.ok(result.reference >= reference[exercise]);
          assert.ok(result.reference <= Math.floor(reference[exercise] * 1.1 + 1e-8));
          assert.ok(result.ceiling <= result.reference);
          assert.ok(total <= Math.max(0, result.ceiling - input.forecast[exercise]));
        }
        const next = applyNextAdaptiveWeek(application, preview, asOf);
        assert.equal(canonicalJSON(exportRecords(application)), before);
        assert.deepEqual(next.plans.slice(0, -1), application.plans);
        assert.deepEqual(next.logs, application.logs);
        assert.deepEqual(next.customSessions, application.customSessions);
        assert.throws(() => applyNextAdaptiveWeek(next, preview, asOf));
        application = fromRecords(exportRecords(next), {
          step: next.step, viewWeek: next.viewWeek, selectedDay: next.selectedDay
        });
        assert.deepEqual(application.plans.at(-1).adaptation, next.plans.at(-1).adaptation);
        recordWeek(application, application.plans.at(-1), week % 7 === 0 ? 9 : 5);
        totalWeeks++;
      }
    }
  }
  assert.equal(totalWeeks, 72);
});

function fatigueReport() {
  return { week: 2, history: [0, 1].flatMap(week => ["pulls", "pushes"].map(exercise => ({
    week, exercise, weekType: "work", status: "completed", actualTotal: 20, rpe: 9
  }))), crossfit: [], additional: [] };
}

function deloadFor(report, overrides = {}) {
  return assessDeload({ report, readiness: { pulls: 1, pushes: 1, squats: 1 },
    completedWorkWeeks: true, ...overrides });
}

test("Recurring measured fatigue in two movements triggers deload without a calendar trigger", () => {
  const result = deloadFor(fatigueReport());
  assert.equal(result.deload, true);
  assert.equal(result.reason, "accumulated-fatigue");
  assert.deepEqual(result.movements, ["pulls", "pushes"]);
});

test("Missing, skipped, paused and merely adjusted work cannot manufacture accumulating fatigue", () => {
  for (const change of [{ status: "unknown" }, { status: "skipped" },
    { phase: "pause", actualTotal: 0 }, { rpe: 5, adjusted: true },
    { rpe: undefined }]) {
    const report = fatigueReport();
    Object.assign(report.history[3], change);
    assert.equal(deloadFor(report).deload, false);
  }
  assert.equal(deloadFor(fatigueReport(), { completedWorkWeeks: false }).deload, false);
});

test("Repeated high systemic WOD effort is independent of movement counts and ignores uncompleted sessions", () => {
  const report = { week: 2, history: [], additional: [],
    crossfit: [0, 1].flatMap(week => [1, 3].map(day => ({ week, day, completed: true, rpe: 9 }))) };
  assert.equal(deloadFor(report).reason, "accumulated-fatigue");
  report.crossfit[3].completed = false;
  assert.equal(deloadFor(report).deload, false);
});

test("Current severe readiness, requested and calendar deloads have explicit reasons", () => {
  const report = { week: 2, history: [], crossfit: [], additional: [] };
  assert.equal(deloadFor(report, { readiness: { pulls: .75, pushes: .5, squats: 1 } }).reason, "severe-readiness");
  assert.equal(deloadFor(report, { readiness: { pulls: .75, pushes: 1, squats: 1 } }).reason, "none");
  assert.equal(deloadFor(report, { requested: true, scheduled: true }).reason, "requested");
  assert.equal(deloadFor(report, { scheduled: true }).reason, "scheduled");
});

test("Integrated accumulated-fatigue deload stores its explanation and protects the baseline and history", () => {
  const application = fixture({ weeks: 2 });
  for (const plan of application.plans) recordWeek(application, plan, 9);
  const input = options(application, { automaticVolume: true, asOf: addDays(application.plans.at(-1).startDate, 7) });
  const preview = previewNextAdaptiveWeek(application, input);
  assert.equal(preview.status, "preview");
  assert.equal(preview.deloadAssessment.reason, "accumulated-fatigue");
  assert.equal(preview.plan.deloadWeek, true);
  assert.deepEqual(preview.plan.adaptation.reference, input.reference);
  assert.deepEqual(preview.plan.adaptation.weeklyCeiling, { pulls: 60, pushes: 90, squats: 180 });
  assert.match(preview.plan.rationale, /две рабочие недели/);
  assert.ok(preview.plan.days.flatMap(day => day.tasks).every(task => task.targetRPE === 5));
  const next = applyNextAdaptiveWeek(application, preview, input.asOf);
  assert.deepEqual(next.plans.slice(0, -1), application.plans);
  assert.deepEqual(next.logs, application.logs);
  assert.equal(fromRecords(exportRecords(next)).plans.at(-1).rationale, preview.plan.rationale);
  recordWeek(next, next.plans.at(-1), 5);
  const later = previewNextAdaptiveWeek(next, { ...input, asOf: addDays(next.plans.at(-1).startDate, 7) });
  assert.notEqual(later.deloadAssessment.reason, "accumulated-fatigue");
});

function forecastMeasurements(amounts) {
  return amounts.map((amount, index) => ({ amount, date: addDays("2026-03-02", index * 14) }));
}

test("Maximum forecast is bounded by the horizon and uses only distinct past measurement dates", () => {
  const measurements = forecastMeasurements([20, 24, 28]);
  const result = projectMaximum([...measurements, { date: "2026-04-15", amount: 999 },
    { date: "2026-03-30", amount: 100 }], 100, "2026-03-30");
  assert.equal(result.status, "scenario");
  assert.equal(result.observations, 3);
  assert.deepEqual(result.checkpoints, [{ weeks: 4, low: 36, high: 36 },
    { weeks: 8, low: 44, high: 44 }, { weeks: 12, low: 52, high: 52 }]);
  assert.equal(result.goalWindow, null);
  const close = projectMaximum(measurements, 40, "2026-03-30");
  assert.deepEqual(close.goalWindow, { earliest: 6, latest: 6 });
  assert.equal(projectMaximum(measurements, 28, "2026-03-30").status, "reached");
});

test("Forecast refuses sparse, stale, too closely spaced or nonincreasing measurements", () => {
  const asOf = "2026-03-30";
  assert.equal(projectMaximum([], 100, asOf).status, "insufficient");
  assert.equal(projectMaximum(forecastMeasurements([20, 24]), 100, asOf).status, "insufficient");
  assert.equal(projectMaximum(forecastMeasurements([20, 24, 28]), 100, "2026-05-01").status, "stale");
  assert.equal(projectMaximum(forecastMeasurements([20, 28, 27]), 100, asOf).status, "no-positive-trend");
  assert.equal(projectMaximum(forecastMeasurements([20, 20, 20]), 100, asOf).status, "no-positive-trend");
  assert.equal(projectMaximum([0, 1, 2].map(position => ({
    date: addDays("2026-03-02", position), amount: 20 + position
  })), 100, asOf).status, "insufficient");
});

test("Progress forecast is read-only and isolates exercise history, selected pull technique and ordinary work", () => {
  const application = fixture({ weeks: 1 });
  application.manualMaxima = [
    { week: 0, key: "pushes", amount: 20, date: "2026-03-02T12:00:00.000Z" },
    { week: 1, key: "pushes", amount: 24, date: "2026-03-16T12:00:00.000Z" }
  ];
  const before = canonicalJSON(application);
  const forecast = inspectProgressForecast(application, "2026-03-30");
  assert.equal(canonicalJSON(application), before);
  assert.equal(forecast.technique, "butterfly");
  assert.equal(forecast.strictPulls, 20);
  assert.equal(forecast.movements.pulls.observations, 0);
  assert.equal(forecast.movements.pushes.observations, 2);
  assert.equal(forecast.movements.squats.observations, 0);
  assert.equal(forecast.movements.pushes.status, "insufficient");
});

test("Only explicit uninterrupted painless control sets enter the forecast; unknown pull variant is excluded", () => {
  const application = fixture({ weeks: 8 });
  const plan = application.plans.at(-1);
  for (const day of plan.days.filter(entry => entry.tasks.length)) {
    const task = day.tasks[0];
    const log = application.logs[`7-${day.index}`];
    log.actual[task.taskId] = 40;
    log.taskFeedback = { [task.taskId]: { uninterrupted: true } };
    if (task.exercise === "pushes") log.pain = true;
  }
  const asOf = addDays(plan.startDate, 7);
  const forecast = inspectProgressForecast(application, asOf);
  assert.equal(forecast.movements.pulls.observations, 0);
  assert.equal(forecast.movements.pushes.observations, 0);
  assert.equal(forecast.movements.squats.latest.amount, 40);
  const squatDay = plan.days.find(day => day.tasks.some(task => task.exercise === "squats"));
  application.logs[`7-${squatDay.index}`].taskFeedback[squatDay.tasks[0].taskId].uninterrupted = false;
  assert.equal(inspectProgressForecast(application, asOf).movements.squats.observations, 0);
});

test("Exact weekly plans reject inconsistent targets and retain forecast reservations on import", () => {
  const application = fixture();
  const input = options(application, { automaticVolume: true, reference: { pulls: 30, pushes: 50, squats: 100 },
    forecast: { pulls: 10, pushes: 20, squats: 70 } });
  const preview = previewNextAdaptiveWeek(application, input);
  const next = applyNextAdaptiveWeek(application, preview, input.asOf);
  for (const exercise of ["pulls", "pushes", "squats"]) {
    const tampered = structuredClone(next);
    const plan = tampered.plans.at(-1);
    const task = plan.days.flatMap(day => day.tasks).find(item => item.exercise === exercise);
    assert.ok(task);
    const amount = input.reference[exercise] + 1;
    Object.assign(task, { sets: 1, reps: amount, target: amount, setTargets: [amount] });
    assert.throws(() => validateBackup(tampered));
    const reserved = structuredClone(next);
    reserved.plans.at(-1).adaptation.forecast[exercise] = input.reference[exercise];
    assert.throws(() => validateBackup(reserved));
  }
  const missing = structuredClone(next);
  delete missing.plans.at(-1).days.flatMap(day => day.tasks)[0].setTargets;
  assert.throws(() => validateBackup(missing));
  assert.deepEqual(fromRecords(exportRecords(next)).plans, next.plans);
});

test("Editing a historical control result does not make an old maximum appear recent", () => {
  const application = fixture({ weeks: 8 });
  const plan = application.plans.at(-1);
  const day = plan.days.find(entry => entry.tasks.some(task => task.exercise === "squats"));
  const task = day.tasks[0];
  const log = application.logs[`7-${day.index}`];
  log.actual[task.taskId] = 40;
  log.taskFeedback = { [task.taskId]: { uninterrupted: true } };
  const asOf = addDays(day.date, 42);
  log.updatedAt = asOf + "T12:00:00.000Z";
  const result = inspectProgressForecast(application, asOf).movements.squats;
  assert.equal(result.latest.date, day.date);
  assert.equal(result.status, "stale");
});

test("Pain takes priority over manual resistance review in same-day CrossFit guidance", () => {
  const legacy = fixture({ bands: true, crossfitDays: [1, 3, 5] });
  const input = options(legacy, { automaticVolume: true });
  const application = applyNextAdaptiveWeek(legacy, previewNextAdaptiveWeek(legacy, input), input.asOf);
  const plan = application.plans.at(-1);
  const day = plan.days.find(entry => entry.crossfit && entry.tasks.some(task => task.variant === "resisted"));
  assert.ok(day);
  const task = day.tasks.find(entry => entry.variant === "resisted");
  const overlap = { pulls: true, pushes: true, squats: true };
  const ordinary = adviseCrossfitDay(application, { week: plan.index, day: day.index, overlap, crossfit: wodFeedback() });
  assert.equal(ordinary.find(entry => entry.taskId === task.taskId).reason, "resistance-review");
  const crossfit = wodFeedback({ [task.exercise]: { repetitions: 0, effort: 5, pain: true } });
  const painful = adviseCrossfitDay(application, { week: plan.index, day: day.index, overlap, crossfit });
  const warning = painful.find(entry => entry.taskId === task.taskId);
  assert.equal(warning.reason, "resistance-pain");
  assert.equal(warning.phase, "pause");
  assert.equal(warning.total, 0);
});

function butterflyVolumeReport(effort = 6) {
  const report = volumeReport(effort);
  report.technique = "butterfly";
  report.history = [0, 1].flatMap(week => [
    { week, exercise: "pulls", variant: "strict", weekType: "work", status: "completed", actualTotal: 20, rpe: effort, uninterrupted: true, bandCode: "off" },
    { week, exercise: "pulls", variant: "butterfly", weekType: "work", status: "completed", actualTotal: 80, rpe: effort, uninterrupted: true, bandCode: "off" }
  ]);
  return report;
}

test("Butterfly goals can progress after two comparable mixed strict and Butterfly weeks", () => {
  assert.equal(volumeEstimate(butterflyVolumeReport()).ceiling, 105);
  assert.equal(volumeEstimate(butterflyVolumeReport(5)).ceiling, 110);
});

test("Butterfly weekly progress rejects technique substitution, unexplained WOD pull-ups and unsafe work", () => {
  for (const change of [{ variant: "kipping" }, { variant: "unknown" }, { bandCode: "light" },
    { status: "skipped" }, { adjusted: true }, { rpe: undefined }]) {
    const report = butterflyVolumeReport();
    Object.assign(report.history[3], change);
    assert.equal(volumeEstimate(report).ceiling, 100);
  }
  const substituted = butterflyVolumeReport();
  substituted.history[2].actualTotal = 40;
  substituted.history[3].actualTotal = 60;
  assert.equal(volumeEstimate(substituted).ceiling, 100);
  const external = butterflyVolumeReport();
  external.crossfit.push({ week: 1, completed: true, rpe: 5, movements: { pulls: { repetitions: 20, effort: 3 } } });
  assert.equal(volumeEstimate(external).ceiling, 100);
  const fatigue = butterflyVolumeReport();
  fatigue.history[2].rpe = 9;
  assert.equal(volumeEstimate(fatigue).ceiling, 90);
  assert.equal(volumeEstimate(butterflyVolumeReport(), { paused: true }).ceiling, 0);
});

test("End-to-end Butterfly progression resumes after deload without changing historical records", () => {
  let application = fixture({ bands: false, crossfitDays: [] });
  let reference = { pulls: 30, pushes: 40, squats: 80 };
  const volumes = [];
  for (let index = 0; index < 10; index++) {
    const previous = application.plans.at(-1);
    recordWeek(application, previous, 5);
    const input = options(application, { asOf: addDays(previous.startDate, 7), automaticVolume: true, reference });
    const preview = previewNextAdaptiveWeek(application, input);
    const tasks = tasksOf(preview, "pulls");
    assert.ok(tasks.every(task => ["strict", "butterfly"].includes(task.variant)));
    assert.ok(tasks.reduce((total, task) => total + task.target, 0) <= preview.volume.pulls.ceiling);
    const next = applyNextAdaptiveWeek(application, preview, input.asOf);
    assert.deepEqual(next.plans.slice(0, -1), application.plans);
    assert.deepEqual(next.logs, application.logs);
    volumes.push(preview.volume.pulls);
    reference = next.plans.at(-1).adaptation.reference;
    application = validateBackup(next);
  }
  assert.equal(volumes[2].reason, "deload");
  assert.equal(volumes[2].ceiling, 18);
  assert.equal(volumes[5].reason, "reserve-increase");
  assert.equal(volumes[5].reference, 33);
  assert.ok(reference.pulls > 33);
});


test("Simple weekly preview requires no manual calibration or WOD and preserves previous records", () => {
  const application = fixture({ crossfitDays: [1, 3, 5] });
  const before = canonicalJSON(application);
  const preview = previewNextAdaptiveWeek(application, { simple: true, asOf: "2026-03-09" });
  assert.equal(preview.status, "preview");
  assert.equal(preview.plan.index, 1);
  assert.equal(preview.plan.crossfitFactor, 1);
  assert.deepEqual(tasksOf(preview, "pulls", "butterfly").find(task => task.taskId.includes("density")).setTargets, [8, 8, 8, 8]);
  assert.deepEqual(tasksOf(preview, "pushes").find(task => task.taskId.includes("density")).setTargets, [12, 12, 12, 12]);
  assert.deepEqual(preview.plan.adaptation.forecast, { pulls: 0, pushes: 0, squats: 0 });
  const next = applyNextAdaptiveWeek(application, preview, "2026-03-09");
  assert.equal(canonicalJSON(application), before);
  assert.deepEqual(next.plans[0], application.plans[0]);
  assert.deepEqual(next.logs, application.logs);
  assert.deepEqual(fromRecords(exportRecords(next), { step: next.step, viewWeek: next.viewWeek, selectedDay: next.selectedDay }), next);
});

test("Simple planner uses completed aggregate profile repetitions even when WOD details are absent", () => {
  let application = fixture({ crossfitDays: [1, 3, 5] });
  const first = previewNextAdaptiveWeek(application, { simple: true, asOf: "2026-03-09" });
  application = applyNextAdaptiveWeek(application, first, "2026-03-09");
  recordWeek(application, first.plan, 6);
  for (const day of first.plan.days) {
    const log = application.logs[`${first.plan.index}-${day.index}`];
    if (!log) continue;
    delete log.crossfit;
    delete log.taskFeedback;
    if (day.role === "density") {
      const task = day.tasks.find(item => item.exercise === "pulls");
      log.actual[task.taskId] = 50;
    }
  }
  const preview = previewNextAdaptiveWeek(application, { simple: true, asOf: "2026-03-16" });
  const density = tasksOf(preview, "pulls", "butterfly").find(task => task.taskId.includes("density"));
  assert.equal(density.target, 45);
  assert.equal(preview.plan.maxima.pulls, 25);
  assert.ok(tasksOf(preview, "pulls").reduce((total, task) => total + task.target, 0) <= preview.plan.adaptation.weeklyCeiling.pulls);
  assert.equal(preview.report.review.crossfitVolumeUnknown, true);
});

test("Simple planner protects historical pain and skips expired dates", () => {
  const application = fixture({ bands: true });
  const day = application.plans[0].days.find(entry => entry.tasks.length);
  application.logs[`0-${day.index}`].pain = true;
  const preview = previewNextAdaptiveWeek(application, { simple: true, asOf: "2026-03-12" });
  assert.equal(preview.status, "preview");
  assert.ok(preview.plan.days.filter(entry => entry.date < "2026-03-12").every(entry => entry.tasks.length === 0));
  assert.equal(preview.plan.days.flatMap(entry => entry.tasks).length, 0);
  const clearance = inspectTrainingHistory(application).painEvents;
  const returning = previewNextAdaptiveWeek(application, { simple: true, asOf: "2026-03-09", painClearance: clearance });
  assert.ok(returning.plan.days.flatMap(entry => entry.tasks).length > 0);
  assert.ok(returning.plan.adaptation.weeklyCeiling.pulls <= Math.floor(returning.plan.adaptation.reference.pulls * .5));
});


test("Simple initial week is generated from maxima with light bands and no WOD input", () => {
  const application = initialApplication();
  application.settings.startDate = "2026-03-02";
  application.baseline = { pulls: 25, pushes: 35, squats: 100 };
  application.strictPulls = 18;
  const options = { asOf: "2026-03-02", simple: true, firstWeek: true };
  const preview = previewNextAdaptiveWeek(application, options);
  assert.equal(preview.status, "preview");
  assert.equal(preview.plan.index, 0);
  assert.deepEqual(tasksOf(preview, "pulls", "butterfly").find(task => task.taskId.includes("density")).setTargets, [8, 8, 8, 8]);
  assert.deepEqual(tasksOf(preview, "pushes", "bodyweight").find(task => task.taskId.includes("density")).setTargets, [12, 12, 12, 12]);
  assert.deepEqual(tasksOf(preview, "squats", "bodyweight").find(task => task.taskId.includes("density")).setTargets, [35, 35, 35, 35]);
  assert.ok(preview.plan.days.flatMap(day => day.tasks).filter(task => task.variant === "resisted").every(task => task.bandCode === "light"));
  const next = applyNextAdaptiveWeek(application, preview, options.asOf);
  assert.equal(next.plans.length, 1);
  assert.equal(application.plans.length, 0);
  assert.deepEqual(next.logs, {});
});


test("Simple resistance prescription progresses from aggregate repetitions without detailed set records", () => {
  let application = initialApplication();
  application.settings.startDate = "2026-03-02";
  application.baseline = { pulls: 25, pushes: 35, squats: 100 };
  application.strictPulls = 18;
  const options = { simple: true, firstWeek: true, asOf: "2026-03-02" };
  const first = previewNextAdaptiveWeek(application, options);
  application = applyNextAdaptiveWeek(application, first, options.asOf);
  recordWeek(application, first.plan, 6);
  for (const day of first.plan.days) {
    const log = application.logs[`0-${day.index}`];
    if (!log) continue;
    delete log.taskFeedback;
    delete log.crossfit;
    const band = day.tasks.find(task => task.exercise === "pushes" && task.variant === "resisted");
    if (band) log.actual[band.taskId] = 34;
  }
  const next = previewNextAdaptiveWeek(application, { simple: true, asOf: "2026-03-09" });
  const band = tasksOf(next, "pushes", "resisted")[0];
  assert.equal(band.bandCode, "light");
  assert.equal(band.target, 30);
  assert.equal(band.targetRPE, 7);
  assert.ok(band.setTargets.every(amount => amount <= 10));
});
