import { canonicalJSON, validateBackup } from "./app-data.mjs";
import { inspectTrainingHistory } from "./adaptive-history.mjs";
import { exerciseKeys } from "./shared.mjs";

const sum = values => values.reduce((total, value) => total + value, 0);
const validReps = value => Number.isSafeInteger(value) && value >= 0 && value <= 99999;
const validEffort = value => Number.isInteger(value) && value >= 0 && value <= 10;

function comparable(task) {
  return !task.test && !task.strengthBand && task.bandCode === "off" &&
    task.variant !== "assisted" && task.variant !== "resisted";
}

function targetsFor(task, factor, budget) {
  const original = task.setTargets ?? Array.from({ length: task.sets }, () => task.reps);
  const reduced = original.map(amount => Math.floor(amount * factor));
  let remaining = budget;
  const targets = [];
  for (const amount of reduced) {
    const allowed = Math.min(amount, remaining);
    if (!allowed) break;
    targets.push(allowed);
    remaining -= allowed;
  }
  return targets;
}

export function adviseCrossfitDay(source, { week, day, overlap = {}, crossfit, recorded = {}, accepted = {} } = {}) {
  const application = validateBackup(source);
  const plan = application.plans[week];
  const selected = plan?.days.find(entry => entry.index === day);
  if (!selected?.crossfit || !selected.tasks.length || plan.engine !== "adaptive-v2" || plan.testWeek) return null;
  const report = inspectTrainingHistory(application);
  const currentLog = application.logs[`${week}-${day}`];
  const currentWod = crossfit === undefined ? currentLog?.crossfit : crossfit;
  const advice = [];
  for (const exercise of exerciseKeys) {
    const tasks = selected.tasks.filter(task => task.exercise === exercise);
    const external = report.crossfit.filter(row => row.week === week && row.day !== day && row.completed === true)
      .reduce((total, row) => total + (row.movements?.[exercise]?.repetitions ?? 0), 0);
    const movement = currentWod?.movements?.[exercise];
    const currentExternal = currentWod?.completed === true && validReps(movement?.repetitions) ? movement.repetitions : 0;
    const custom = report.additional.filter(row => row.week === week && row.exercise === exercise && row.bandCode === "off");
    const reference = plan.adaptation.reference[exercise];
    const ceiling = plan.adaptation.weeklyCeiling?.[exercise] ?? (reference ? Math.max(reference + 1, Math.floor(reference * 1.1 + 1e-8)) : 0);
    const externalReserve = Math.max(plan.adaptation.forecast[exercise], external + currentExternal + sum(custom.map(row => row.repetitions)));
    let budget = Math.max(0, ceiling - externalReserve);
    for (const otherDay of plan.days) {
      const log = application.logs[`${week}-${otherDay.index}`];
      for (const task of otherDay.tasks.filter(entry => entry.exercise === exercise && comparable(entry))) {
        if (otherDay.index === day && !Object.hasOwn(recorded, task.taskId) && !Object.hasOwn(accepted, task.taskId) && log?.checks?.[task.taskId] !== true) continue;
        const actual = otherDay.index === day && validReps(recorded[task.taskId]) ? recorded[task.taskId] : log?.checks?.[task.taskId] === true && validReps(log.actual?.[task.taskId]) ? log.actual[task.taskId] : task.target;
        budget = Math.max(0, budget - Math.max(actual, task.target));
      }
    }
    const pain = report.painMovements.includes(exercise) && (plan.adaptation?.revision === 22 && !plan.adaptation.painRecovery?.[exercise] || canonicalJSON(report.painEvents[exercise]) !== canonicalJSON(plan.adaptation.painClearance?.[exercise] ?? []));
    const currentPain = currentWod?.completed === true && (currentWod.pain || movement?.pain);
    const unclearEarlier = report.crossfit.some(row => row.week === week && row.day !== day &&
      plan.days.find(entry => entry.index === row.day)?.date < selected.date && row.completed !== false &&
      (row.completed !== true || !validReps(row.movements?.[exercise]?.repetitions)));
    for (const task of tasks) {
      const original = task.setTargets ?? Array.from({ length: task.sets }, () => task.reps);
      const result = (phase, reason, setTargets = []) => ({ taskId: task.taskId, exercise, phase, reason, original, setTargets, total: sum(setTargets) });
      if (currentLog?.checks?.[task.taskId] === true || Object.hasOwn(recorded, task.taskId) || Object.hasOwn(accepted, task.taskId)) { advice.push(result("recorded", "recorded")); continue; }
      if (pain || currentPain) {
        advice.push(comparable(task) ? result("pause", "pain") : result("pause", "resistance-pain"));
        continue;
      }
      if (!comparable(task)) { advice.push(result("review", "resistance-review")); continue; }
      if (overlap[exercise] !== true && overlap[exercise] !== false) { advice.push(result("review", "choose-overlap")); continue; }
      const after = overlap[exercise] || currentWod?.completed === true;
      if (after && currentWod?.completed !== true && currentWod?.completed !== false) { advice.push(result("after", "await-wod")); continue; }
      if (currentWod?.completed === true && (!validEffort(currentWod.rpe) || currentWod.rpe === 0 || !validEffort(movement?.effort) || !validReps(movement?.repetitions))) { advice.push(result("review", "unknown-wod")); continue; }
      const effort = currentWod?.completed === true ? movement.effort : 0;
      if (effort >= 9 || currentWod?.completed === true && currentWod.rpe >= 9) { advice.push(result("pause", "high-effort")); continue; }
      const factor = Math.min(unclearEarlier ? .75 : 1, effort >= 7 ? .5 : effort >= 5 ? .75 : 1, currentWod?.completed === true && currentWod.rpe >= 8 ? .75 : 1);
      const targets = targetsFor(task, factor, budget);
      budget -= sum(targets);
      advice.push(result(targets.length ? after ? "after" : "before" : "pause",
        !targets.length ? "budget" : sum(targets) < sum(original) ? "reduced" : "hold", targets));
    }
  }
  return advice;
}
