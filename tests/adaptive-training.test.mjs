import assert from "node:assert/strict";
import { test } from "node:test";
import { prescribeTask, prescribeWeek, prescribeSimpleTask } from "../src/adaptive-training.mjs";

const maxima = { pulls: 25, pushes: 36, squats: 80 };
const input = { maxima, strictPulls: 20, technique: "butterfly", week: 0, crossfitSessions: 3 };
const taskFor = (plan, exercise, role) => plan.tasks.find(task => task.exercise === exercise && task.role === role);
const totalFor = (plan, exercise) => plan.tasks.filter(task => task.exercise === exercise).reduce((total, task) => total + task.total, 0);
const completed = (task, week, rpe = 5, extra = {}) => ({
  exercise: task.exercise, variant: task.variant, role: task.role, week, weekType: "work",
  status: "completed", setTargets: task.setTargets, actualSets: task.setTargets, rpe, ...extra
});
const strictTask = (overrides = {}) => prescribeTask({
  exercise: "pulls", variant: "strict", role: "strength", maximum: 20, week: 2, ...overrides
});

test("Calibration scales to maxima and separates strict from goal technique", () => {
  const plan = prescribeWeek(input);
  assert.deepEqual(taskFor(plan, "pulls", "strength").setTargets, [9, 9, 9]);
  assert.deepEqual(taskFor(plan, "pushes", "strength").setTargets, [16, 16, 16]);
  assert.deepEqual(taskFor(plan, "squats", "strength").setTargets, [36, 36, 36]);
  assert.deepEqual(taskFor(plan, "pulls", "long").setTargets, [17]);
  assert.deepEqual(taskFor(plan, "pushes", "long").setTargets, [25]);
  assert.deepEqual(taskFor(plan, "squats", "long").setTargets, [56]);
  assert.equal(taskFor(plan, "pulls", "strength").variant, "strict");
  assert.equal(taskFor(plan, "pulls", "long").variant, "butterfly");
  assert.equal(taskFor(prescribeWeek({ ...input, strictPulls: 0 }), "pulls", "strength").status, "calibration");
  assert.equal(taskFor(prescribeWeek({ ...input, technique: "strict" }), "pulls", "strength").maximum, 25);
});

test("A single easy exposure does not promote; two easy exposures do", () => {
  const old = { exercise: "pulls", variant: "strict", role: "strength", setTargets: [5, 5, 5] };
  assert.equal(strictTask({ history: [completed(old, 1, 3)] }).total, 15);
  const promoted = strictTask({ history: [completed(old, 0, 3), completed(old, 1, 3)] });
  assert.equal(promoted.total, 16);
  assert.deepEqual(promoted.setTargets, [6, 5, 5]);
  assert.equal(promoted.reason, "two-easy-exposures");
});

test("Missing or high RPE does not cause promotion, aggregate data progresses conservatively", () => {
  const old = { exercise: "pulls", variant: "strict", role: "strength", setTargets: [10, 10, 10] };
  const missing = [completed(old, 0, 3), completed(old, 1, undefined, { rpe: undefined })];
  assert.equal(strictTask({ history: missing }).total, 30);
  const aggregate = [0, 1].map(week => completed(old, week, 3, { actualSets: undefined, actualTotal: 30 }));
  assert.equal(strictTask({ history: aggregate }).total, 31);
  assert.equal(strictTask({ history: [completed(old, 1, 9)] }).total, 27);
  assert.equal(strictTask({ history: [completed(old, 1, 10)] }).total, 24);
});

test("Aggregate success cannot conceal a short final set when detailed data is present", () => {
  const old = { exercise: "pulls", variant: "strict", role: "strength", setTargets: [8, 8, 8] };
  const history = [completed(old, 0, 4), completed(old, 1, 4, { actualSets: [12, 8, 4] })];
  assert.equal(strictTask({ history }).total, 12);
  assert.equal(strictTask({ history }).reason, "underperformance-or-high-effort");
});

test("Skipped workouts are neutral and a long gap requires recalibration", () => {
  const old = { exercise: "pulls", variant: "strict", role: "strength", setTargets: [5, 5, 5] };
  const history = [completed(old, 0, 4), completed(old, 1, 4, { status: "skipped", actualSets: [] })];
  assert.equal(strictTask({ history }).total, 15);
  assert.equal(strictTask({ history }).reason, "skip-no-progression");
  assert.equal(strictTask({ week: 7, history }).total, 12);
});

test("Pain pauses only the affected movement and requires explicit clearance", () => {
  const previous = prescribeWeek(input);
  const history = [completed(taskFor(previous, "squats", "density"), 0, 8, { pain: true })];
  const next = prescribeWeek({ ...input, week: 1, history });
  assert.ok(next.tasks.filter(task => task.exercise === "squats").every(task => task.status === "paused" && task.total === 0));
  assert.ok(next.tasks.filter(task => task.exercise !== "squats").every(task => task.status === "planned"));
  assert.ok(prescribeWeek({ ...input, week: 1, history, painCleared: { squats: true } }).tasks.filter(task => task.exercise === "squats").every(task => task.status === "planned"));
});

test("Performance, recovery and technique are isolated; future records are ignored", () => {
  const previous = prescribeWeek(input);
  const history = [0, 1].flatMap(week => [
    completed(taskFor(previous, "pulls", "strength"), week, 3),
    completed(taskFor(previous, "pushes", "strength"), week, 9),
    completed(taskFor(previous, "squats", "strength"), week, 7)
  ]);
  history.push(completed(taskFor(previous, "pulls", "strength"), 3, 10));
  const next = prescribeWeek({ ...input, week: 2, history });
  assert.equal(taskFor(next, "pulls", "strength").total, 29);
  assert.equal(taskFor(next, "pulls", "long").total, 17);
  assert.equal(taskFor(next, "pushes", "strength").total, 43);
  assert.equal(taskFor(next, "squats", "strength").total, 108);
  const tired = prescribeWeek({ ...input, week: 2, history, readiness: { squats: .75 } });
  assert.equal(taskFor(tired, "squats", "strength").total, 81);
  assert.equal(taskFor(tired, "pulls", "strength").total, 29);
});

test("Weekly exposure ceiling prevents large jumps when transitioning from legacy targets", () => {
  const plan = prescribeWeek({ ...input, referenceVolume: { pulls: 30, pushes: 20, squats: 40 } });
  assert.equal(totalFor(plan, "pulls"), 33);
  assert.equal(totalFor(plan, "pushes"), 22);
  assert.equal(totalFor(plan, "squats"), 44);
  assert.equal(totalFor(prescribeWeek({ ...input, referenceVolume: { pushes: 0 } }), "pushes"), 0);
});

test("Deload reduces load without becoming the next work week baseline", () => {
  const previous = prescribeWeek(input);
  const history = previous.tasks.map(task => completed(task, 0, 7));
  const light = prescribeWeek({ ...input, week: 1, history, deload: true });
  assert.equal(taskFor(light, "squats", "long").total, 33);
  const lightHistory = light.tasks.map(task => completed(task, 1, 4, { weekType: "deload" }));
  const next = prescribeWeek({ ...input, week: 2, history: [...history, ...lightHistory] });
  assert.equal(taskFor(next, "squats", "long").total, 56);
});

test("Lower maximum caps working sets, no repetitions requires reassessment", () => {
  const old = { exercise: "pulls", variant: "strict", role: "strength", setTargets: [10, 10, 10] };
  const next = strictTask({ maximum: 8, history: [completed(old, 1, 7)] });
  assert.deepEqual(next.setTargets, [4, 4, 4]);
  assert.equal(strictTask({ history: [completed(old, 1, 10, { actualSets: [0, 0, 0], status: "partial" })] }).status, "calibration");
  assert.equal(strictTask({ maximum: 1 }).status, "calibration");
  assert.throws(() => strictTask({ maximum: -1 }), RangeError);
});

test("Simulation: 384 weeks across six synthetic training trajectories", () => {
  for (const crossfitSessions of [0, 3, 5]) {
    for (const technique of ["strict", "butterfly"]) {
      const history = [];
      let referenceVolume = {};
      for (let week = 0; week < 64; week++) {
        const deload = week % 4 === 3;
        const readiness = week % 7 === 5 ? { pushes: .75 } : {};
        const plan = prescribeWeek({ ...input, week, technique, crossfitSessions, history, readiness, deload, referenceVolume });
        assert.equal(plan.roles.length, crossfitSessions >= 4 ? 2 : 3);
        for (const task of plan.tasks) {
          assert.equal(task.total, task.setTargets.reduce((total, value) => total + value, 0));
          assert.ok(task.setTargets.every(value => Number.isInteger(value) && value >= 1 && value < task.maximum));
          if (task.role === "long") assert.ok(task.setTargets.length <= 1);
          if (task.status === "planned") {
            const rpe = week % 7 === 5 ? 9 : week % 3 === 0 ? 4 : 6;
            history.push(completed(task, week, rpe, { weekType: deload ? "deload" : "work" }));
          }
        }
        for (const exercise of Object.keys(maxima)) {
          if (Object.hasOwn(referenceVolume, exercise)) {
            const previous = referenceVolume[exercise];
            const limit = previous === 0 ? 0 : Math.max(previous + 1, Math.floor(previous * 1.10 + 1e-8));
            assert.ok(totalFor(plan, exercise) <= limit);
          }
        }
        if (!deload) referenceVolume = Object.fromEntries(Object.keys(maxima).map(exercise => [exercise, totalFor(plan, exercise)]));
      }
    }
  }
});


test("Rest progression holds repetitions constant and requires repeated verified easy sets", () => {
  const prior = { exercise: "pulls", variant: "strict", role: "strength", setTargets: [12, 12, 12] };
  const observations = [0, 1].map(week => completed(prior, week, 5, {
    uninterrupted: true, plannedRestSeconds: 150, restSeconds: 150
  }));
  const next = strictTask({ history: observations });
  assert.equal(next.total, 36);
  assert.equal(next.restSeconds, 135);
  assert.equal(next.pacingReason, "shorter-rest");
  const missing = strictTask({ history: observations.map(row => ({ ...row, restSeconds: undefined })) });
  assert.equal(missing.restSeconds, 150);
  const atFloor = strictTask({ history: observations.map(row => ({ ...row, plannedRestSeconds: 90, restSeconds: 90 })) });
  assert.equal(atFloor.restSeconds, 90);
  const difficult = strictTask({ history: [observations[0], { ...observations[1], rpe: 9 }] });
  assert.ok(difficult.total < 36);
  assert.equal(difficult.restSeconds, 165);
});

test("Repetition growth never simultaneously shortens rest", () => {
  const prior = { exercise: "pulls", variant: "strict", role: "strength", setTargets: [8, 8, 8] };
  const history = [0, 1].map(week => completed(prior, week, 3, {
    uninterrupted: true, plannedRestSeconds: 150, restSeconds: 150
  }));
  const next = strictTask({ history });
  assert.ok(next.total > 24);
  assert.equal(next.restSeconds, 150);
  assert.equal(next.pacingReason, "hold");
});

const squatLong = overrides => prescribeTask({
  exercise: "squats", variant: "bodyweight", role: "long", maximum: 80, week: 2, ...overrides
});
const longPrior = { exercise: "squats", variant: "bodyweight", role: "long", setTargets: [68] };
const timedLong = (week, extra = {}) => completed(longPrior, week, 5, {
  uninterrupted: true, activeSeconds: 120, ...extra
});

test("Cadence calibration requires explicit goal and two continuous timed sets", () => {
  const history = [timedLong(0), timedLong(1)];
  assert.equal(squatLong({ history }).targetCadence, null);
  const calibrated = squatLong({ history, cadenceGoal: 45 });
  assert.equal(calibrated.targetCadence, 34);
  assert.equal(calibrated.total, 68);
  assert.equal(calibrated.estimatedActiveSeconds, 120);
  assert.equal(calibrated.pacingReason, "cadence-calibration");
  assert.equal(squatLong({ history: [timedLong(1)], cadenceGoal: 45 }).targetCadence, null);
  assert.equal(squatLong({ history: [timedLong(0), timedLong(1, { uninterrupted: undefined })], cadenceGoal: 45 }).targetCadence, null);
  assert.equal(squatLong({ history: [timedLong(0), timedLong(1, { actualSets: undefined, actualTotal: 68 })], cadenceGoal: 45 }).targetCadence, null);
});

test("Cadence grows only after matching continuous work; fatigue and missed cadence ease it", () => {
  const history = [0, 1].map(week => timedLong(week, { plannedCadence: 34 }));
  const faster = squatLong({ history, cadenceGoal: 45 });
  assert.equal(faster.targetCadence, 35);
  assert.equal(faster.total, 68);
  assert.equal(faster.pacingReason, "faster-cadence");
  assert.equal(squatLong({ history, cadenceGoal: 34 }).targetCadence, 34);
  const slower = squatLong({ history: [history[0], timedLong(1, { plannedCadence: 34, activeSeconds: 150 })], cadenceGoal: 45 });
  assert.equal(slower.targetCadence, 27);
  assert.equal(slower.total, 68);
  const tired = squatLong({ history, readiness: .75, cadenceGoal: 45 });
  assert.equal(tired.targetCadence, 30);
  assert.equal(tired.total, 51);
  assert.equal(tired.pacingReason, "recovery");
  assert.equal(squatLong({ history, allowProgress: false, cadenceGoal: 45 }).targetCadence, 34);
});

test("Interrupted long set is not a successful continuous effort; unknown continuity prevents growth", () => {
  const prior = { ...longPrior, setTargets: [40] };
  const history = [0, 1].map(week => completed(prior, week, 3));
  assert.equal(squatLong({ history }).total, 40);
  const continuous = history.map(row => ({ ...row, uninterrupted: true }));
  assert.equal(squatLong({ history: continuous }).total, 44);
  const interrupted = squatLong({ history: [continuous[0], { ...continuous[1], uninterrupted: false }] });
  assert.equal(interrupted.total, 36);
  assert.equal(interrupted.reason, "underperformance-or-high-effort");
});

test("Weekly volume reservation recalculates estimated active time after allocation", () => {
  const history = [0, 1].map(week => timedLong(week, { plannedCadence: 34 }));
  const plan = prescribeWeek({ ...input, week: 2, history, cadenceGoals: { squats: 45 },
    referenceVolume: { squats: 100 }, reservedVolume: { squats: 80 } });
  const task = taskFor(plan, "squats", "long");
  assert.ok(task.total < 68);
  assert.equal(task.estimatedActiveSeconds, Math.ceil(task.total * 60 / task.targetCadence));
});


const simpleInput = { exercise: "pulls", variant: "butterfly", role: "density", maximum: 25, week: 2 };
const simpleHistory = { exercise: "pulls", variant: "butterfly", role: "density", week: 1,
  weekType: "work", setTargets: [3, 3, 3, 3], actualTotal: 50, status: "completed", rpe: 6 };

test("Aggregate-only prototype recalibrates an underprescribed session without claiming a new maximum", () => {
  const result = prescribeSimpleTask({ ...simpleInput, history: [simpleHistory] });
  assert.equal(result.total, 45);
  assert.deepEqual(result.setTargets, [12, 11, 11, 11]);
  assert.equal(result.maximum, 25);
  assert.equal(result.reason, "observed-volume-recalibration");
});

test("Simple prototype initializes from maxima and isolates the training technique", () => {
  assert.deepEqual(prescribeSimpleTask(simpleInput).setTargets, [8, 8, 8, 8]);
  assert.deepEqual(prescribeSimpleTask({ ...simpleInput, exercise: "pushes", variant: "bodyweight", maximum: 35 }).setTargets, [12, 12, 12, 12]);
  assert.deepEqual(prescribeSimpleTask({ ...simpleInput, exercise: "squats", variant: "bodyweight", maximum: 100 }).setTargets, [35, 35, 35, 35]);
  assert.equal(prescribeSimpleTask({ ...simpleInput, variant: "strict", maximum: 18, history: [simpleHistory] }).total, 24);
});

test("High or unknown effort, skips and pain cannot trigger aggregate recalibration", () => {
  const calculate = changes => prescribeSimpleTask({ ...simpleInput, history: [{ ...simpleHistory, ...changes }] });
  assert.equal(calculate({ rpe: 9 }).total, 9);
  assert.equal(calculate({ rpe: undefined }).total, 12);
  assert.equal(calculate({ status: "skipped", actualTotal: undefined }).total, 12);
  assert.equal(calculate({ phase: "after", adjusted: true }).total, 12);
  assert.equal(calculate({ pain: true }).status, "paused");
  assert.equal(calculate({ actualTotal: 0, status: "partial" }).status, "calibration");
});

test("Aggregate totals cannot inflate the long-set maximum or exceed the per-set cap", () => {
  const long = prescribeSimpleTask({ ...simpleInput, role: "long", history: [{ ...simpleHistory, role: "long", setTargets: [15] }] });
  assert.equal(long.total, 15);
  const excessive = prescribeSimpleTask({ ...simpleInput, history: [{ ...simpleHistory, actualTotal: 99999 }] });
  assert.equal(excessive.total, 12);
  assert.equal(prescribeSimpleTask({ ...simpleInput, history: [{ ...simpleHistory, actualTotal: 95 }] }).total, 52);
  assert.equal(prescribeSimpleTask({ ...simpleInput, week: 3, history: [simpleHistory] }).total, 12);
  assert.equal(prescribeSimpleTask({ ...simpleInput, deload: true, history: [simpleHistory] }).total, 7);
});
