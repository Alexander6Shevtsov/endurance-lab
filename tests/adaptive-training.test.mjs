import assert from "node:assert/strict";
import { test } from "node:test";
import { prescribeTask, prescribeWeek } from "../src/adaptive-training.mjs";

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
