import { adaptPacing, measuredCadence } from "./adaptive-pacing.mjs";

const exerciseNames = ["pulls", "pushes", "squats"];
const roleSettings = {
  strength: { sets: 3, ratio: .45, ceiling: .60, restSeconds: 150, targetRPE: 7 },
  density: { sets: 6, ratio: .20, ceiling: .30, restSeconds: 60, targetRPE: 7 },
  long: { sets: 1, ratio: .70, ceiling: .85, restSeconds: null, targetRPE: 7 }
};

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function validTargets(values) {
  return Array.isArray(values) && values.length > 0 && values.length <= 100 &&
    values.every(value => Number.isSafeInteger(value) && value > 0 && value <= 9999);
}

function distribute(total, count) {
  if (total <= 0) return [];
  const sets = Math.min(count, total);
  const quotient = Math.floor(total / sets);
  const remainder = total % sets;
  return Array.from({ length: sets }, (_, position) => quotient + Number(position < remainder));
}

function matchingVariant(exercise, variant) {
  return exercise === "pulls"
    ? ["strict", "kipping", "butterfly"].includes(variant)
    : variant === "bodyweight";
}

function measured(record) {
  if (!record || record.status === "skipped" || !validTargets(record.setTargets)) return null;
  const target = sum(record.setTargets);
  if (Array.isArray(record.actualSets)) {
    if (record.actualSets.length > record.setTargets.length ||
        record.actualSets.some(value => !Number.isSafeInteger(value) || value < 0 || value > 9999)) return null;
    const total = sum(record.actualSets);
    const complete = record.status === "completed" && record.uninterrupted !== false &&
      record.actualSets.length === record.setTargets.length &&
      record.setTargets.every((value, position) => record.actualSets[position] >= value);
    return { total, target, complete, detailed: true };
  }
  if (!Number.isSafeInteger(record.actualTotal) || record.actualTotal < 0 || record.actualTotal > 99999) return null;
  return { total: record.actualTotal, target, complete: record.status === "completed" && record.uninterrupted !== false && record.actualTotal >= target, detailed: false };
}

function easy(record) {
  const performance = measured(record);
  return Boolean(performance?.complete && !record.pain && !record.adjusted && record.phase !== "after" &&
    (record.role !== "long" || record.uninterrupted === true) &&
    (record.plannedCadence == null || (measuredCadence(record) ?? 0) >= record.plannedCadence) &&
    (record.plannedRestSeconds == null || (Number.isInteger(record.restSeconds) && record.restSeconds <= record.plannedRestSeconds)) &&
    Number.isInteger(record.rpe) && record.rpe >= 1 && record.rpe <= 6);
}

function taskResult(base, setTargets, reason, status = "planned") {
  return { ...base, status, setTargets, total: sum(setTargets), reason,
    ...(base.targetCadence != null ? { estimatedActiveSeconds: Math.ceil(sum(setTargets) * 60 / base.targetCadence) } : {}) };
}

export function prescribeTask({ exercise, variant, role, maximum, week, history = [], readiness = 1, deload = false, painCleared = false, allowProgress = true, cadenceGoal }) {
  const settings = roleSettings[role];
  if (!exerciseNames.includes(exercise) || !matchingVariant(exercise, variant) || !settings ||
      !Number.isSafeInteger(week) || week < 0 || !Number.isSafeInteger(maximum) || maximum < 0 || maximum > 9999 ||
      !Number.isFinite(readiness) || readiness < .5 || readiness > 1 || !Array.isArray(history)) {
    throw new RangeError("Invalid training input");
  }
  const base = { exercise, variant, role, maximum, restSeconds: settings.restSeconds, targetRPE: deload ? 5 : settings.targetRPE };
  const relevant = history.filter(record => record.exercise === exercise && Number.isSafeInteger(record.week) && record.week >= 0 && record.week < week);
  if (!painCleared && relevant.some(record => record.pain === true)) {
    return taskResult(base, [], "pain-review", "paused");
  }
  if (maximum < 2) return taskResult(base, [], "maximum-unknown-or-too-low", "calibration");
  const ratio = role === "density" && exercise === "pulls" ? .24 : settings.ratio;
  const baselineReps = Math.max(1, Math.floor(maximum * ratio));
  const ceiling = Math.max(1, Math.min(maximum - 1, Math.floor(maximum * settings.ceiling)));
  const comparable = relevant.filter(record => record.variant === variant && record.role === role &&
    record.weekType === "work" && (validTargets(record.setTargets) || record.status === "skipped" && validTargets(record.originalSetTargets))).sort((first, second) => first.week - second.week);
  const latest = comparable.at(-1);
  const performance = measured(latest);
  let count = settings.sets;
  let total = count * baselineReps;
  let reason = "initial-calibration";
  if (latest) {
    const originalTargets = validTargets(latest.originalSetTargets) ? latest.originalSetTargets : latest.setTargets;
    const previousTotal = sum(originalTargets);
    count = Math.min(settings.sets, originalTargets.length);
    total = previousTotal;
    reason = "hold";
    if (latest.week < week - 4) {
      total = Math.floor(previousTotal * .85);
      reason = "return-after-gap";
    } else if (latest.status === "skipped") {
      reason = "skip-no-progression";
    } else if (performance && performance.total === 0) {
      return taskResult(base, [], "no-repetitions-reassess", "calibration");
    } else if (latest.adjusted && performance?.complete && !(latest.rpe >= 9)) {
      reason = "hold-after-adjustment";
    } else if (performance && (!performance.complete || latest.rpe >= 9)) {
      const multiplier = latest.rpe === 10 || performance.total < performance.target * .8 ? .8 : .9;
      total = Math.min(Math.floor(previousTotal * multiplier), performance.total);
      if (!performance.complete && performance.detailed) {
        const shortest = Math.min(...performanceRecordSets(latest));
        if (shortest > 0) total = Math.min(total, shortest * count);
      }
      reason = "underperformance-or-high-effort";
    } else if (!deload && allowProgress && readiness === 1 && comparable.length >= 2 &&
               comparable.at(-2).week < latest.week && comparable.at(-2).week >= week - 4 && easy(latest) && easy(comparable.at(-2))) {
      const previous = comparable.at(-2);
      const detailed = performance.detailed && measured(previous).detailed;
      const multiplier = detailed && latest.rpe <= 4 && previous.rpe <= 4 ? 1.10 : 1.05;
      total = Math.max(previousTotal + 1, Math.floor(previousTotal * multiplier + 1e-8));
      reason = "two-easy-exposures";
      if (count < settings.sets && total >= count * baselineReps) count++;
    }
  }
  if (deload) {
    total = Math.floor(total * .60);
    reason = "deload";
  }
  if (readiness < 1) {
    total = Math.floor(total * readiness);
    reason = reason === "deload" ? "deload-with-fatigue" : "reduced-readiness";
  }
  total = Math.min(Math.max(1, total), settings.sets * ceiling);
  count = Math.min(settings.sets, Math.max(count, Math.ceil(total / ceiling)));
  const setTargets = distribute(total, count);
  const pacing = adaptPacing({ role, setTargets, comparable, week, defaultRest: settings.restSeconds,
    allowProgress, readiness, deload, cadenceGoal });
  return taskResult({ ...base, ...pacing }, setTargets, reason);
}

function performanceRecordSets(record) {
  return record.actualSets.length ? record.actualSets : [0];
}

function capExerciseVolume(tasks, previousVolume, reservedVolume = 0, exactCeiling) {
  if (!Number.isSafeInteger(previousVolume) || previousVolume < 0 || previousVolume > 999999) {
    throw new RangeError("Invalid reference volume");
  }
  if (!Number.isSafeInteger(reservedVolume) || reservedVolume < 0 || reservedVolume > 999999) throw new RangeError("Invalid reserved volume");
  const planned = tasks.filter(task => task.status === "planned");
  const requested = sum(planned.map(task => task.total));
  if (exactCeiling !== undefined && (!Number.isSafeInteger(exactCeiling) || exactCeiling < 0 || exactCeiling > 999999)) throw new RangeError("Invalid exact weekly ceiling");
  const ceiling = exactCeiling ?? (previousVolume === 0 ? 0 : Math.max(previousVolume + 1, Math.floor(previousVolume * 1.10 + 1e-8)));
  const budget = Math.max(0, ceiling - reservedVolume);
  if (requested <= budget) return tasks;
  const allocation = planned.map((task, position) => {
    const share = task.total * budget / requested;
    return { position, amount: Math.floor(share), remainder: share - Math.floor(share) };
  });
  let remaining = budget - sum(allocation.map(entry => entry.amount));
  for (const entry of [...allocation].sort((first, second) => second.remainder - first.remainder || first.position - second.position)) {
    if (remaining <= 0) break;
    entry.amount++;
    remaining--;
  }
  const allocations = new Map(planned.map((task, position) => [task, allocation[position].amount]));
  return tasks.map(task => {
    if (!allocations.has(task) || allocations.get(task) === task.total) return task;
    const total = allocations.get(task);
    return taskResult(task, distribute(total, task.setTargets.length), "weekly-volume-cap", total ? "planned" : "deferred");
  });
}

export function prescribeWeek({ maxima, strictPulls = 0, technique = "strict", week, history = [], crossfitSessions = 0,
  readiness = {}, deload = false, painCleared = {}, referenceVolume = {}, allowProgress = {}, reservedVolume = {}, cadenceGoals = {}, omitStrengthFor = [], weeklyCeiling = {} }) {
  if (!maxima || !["strict", "kipping", "butterfly"].includes(technique) ||
      !Number.isInteger(crossfitSessions) || crossfitSessions < 0 || crossfitSessions > 7) throw new RangeError("Invalid week input");
  const roles = crossfitSessions >= 4 ? ["strength", "long"] : ["strength", "density", "long"];
  const tasks = exerciseNames.flatMap(exercise => {
    const prescribed = roles.filter(role => role !== "strength" || !omitStrengthFor.includes(exercise)).map(role => {
      const variant = exercise === "pulls" ? (role === "strength" ? "strict" : technique) : "bodyweight";
      const maximum = exercise === "pulls" && variant === "strict" && technique !== "strict" ? strictPulls : maxima[exercise];
      return prescribeTask({ exercise, variant, role, maximum, week, history,
        readiness: readiness[exercise] ?? 1, deload, painCleared: painCleared[exercise] === true, allowProgress: allowProgress[exercise] !== false, cadenceGoal: role === "long" ? cadenceGoals[exercise] : undefined });
    });
    return Object.hasOwn(referenceVolume, exercise) ? capExerciseVolume(prescribed, referenceVolume[exercise], reservedVolume[exercise] ?? 0, weeklyCeiling[exercise]) : prescribed;
  });
  return { week, deload, roles, tasks };
}


export const simpleDosePolicy = Object.freeze({
  strength: Object.freeze({ sets: 3, ratio: .45, ceiling: .60, restSeconds: 150 }),
  density: Object.freeze({ sets: 4, ratio: .35, ceiling: .55, restSeconds: 90 }),
  long: Object.freeze({ sets: 1, ratio: .65, ceiling: .85, restSeconds: null }),
  easyIncrease: 1.05, reserveIncrease: 1.10, observedRebase: .90, hardReduction: .80,
  deload: .60
});

export function prescribeSimpleTask({ exercise, variant, role, maximum, week, history = [], deload = false, painCleared = false, goal, recalibrate = false, verifiedAfter = -1 }) {
  const settings = simpleDosePolicy[role];
  if (!["strength", "density", "long"].includes(role) || !matchingVariant(exercise, variant) ||
      !exerciseNames.includes(exercise) || !Number.isSafeInteger(maximum) || maximum < 0 || maximum > 9999 ||
      !Number.isSafeInteger(week) || week < 0 || !Array.isArray(history)) throw new RangeError("Invalid simple training input");
  const base = { exercise, variant, role, maximum, restSeconds: settings.restSeconds, targetRPE: deload ? 5 : 7 };
  const relevant = history.filter(row => row.exercise === exercise && Number.isSafeInteger(row.week) && row.week >= 0 && row.week < week);
  if (!painCleared && relevant.some(row => row.pain)) return taskResult(base, [], "pain-review", "paused");
  if (maximum < 2) return taskResult(base, [], "maximum-unknown-or-too-low", "calibration");
  const comparable = relevant.filter(row => row.role === role && row.variant === variant && row.weekType === "work" &&
    (row.bandCode === undefined || row.bandCode === "off") && validTargets(row.setTargets))
    .sort((first, second) => first.week - second.week);
  const latest = comparable.at(-1);
  const prior = comparable.at(-2);
  const goalAware = Number.isSafeInteger(goal) && goal > 0;
  const goalRatio = goalAware ? maximum / goal : 0;
  const ratio = goalAware && role === "long" ? goalRatio >= 1 ? .50 : goalRatio >= .60 ? .70 : settings.ratio : settings.ratio;
  const goalLimit = goalAware && role === "long" ? goal : maximum;
  const initial = Math.max(1, Math.min(goalLimit, Math.floor(maximum * ratio))) * settings.sets;
  const ceiling = Math.max(1, Math.min(goalLimit, maximum - 1, Math.floor(maximum * settings.ceiling))) * settings.sets;
  let total = initial;
  let reason = "initial-calibration";
  if (goalAware) {
    const zero = comparable.findLast(row => measured(row)?.total === 0);
    const confirmed = comparable.findLast(row => (measured(row)?.total ?? 0) > 0);
    if (zero && zero.week >= verifiedAfter && (!confirmed || confirmed.week <= zero.week))
      return taskResult(base, [], "no-repetitions-reassess", "calibration");
  }
  if (latest) {
    const prescribed = sum(latest.setTargets);
    const performance = measured(latest);
    const effort = latest.rpe;
    const validEffort = Number.isInteger(effort) && effort >= 1 && effort <= 10;
    total = prescribed;
    reason = "hold";
    const confirmed = comparable.findLast(row => (measured(row)?.total ?? 0) > 0);
    const gap = goalAware ? week - (confirmed?.week ?? comparable[0].week) > 4 : latest.week < week - 4;
    if (goalAware && recalibrate && (!performance || performance.total > 0 || verifiedAfter > latest.week)) {
      total = Math.min(initial, Math.max(prescribed + 1, Math.floor(prescribed * 1.10)));
      reason = "maximum-recalibration";
    } else if (gap) {
      const confirmedTotal = confirmed ? sum(confirmed.setTargets) : prescribed;
      total = Math.min(initial, prescribed, Math.floor(confirmedTotal * .85));
      reason = "return-after-gap";
    } else if (latest.status === "skipped" || !performance) {
      reason = "skip-no-progression";
    } else if (!performance.total) {
      return taskResult(base, [], "no-repetitions-reassess", "calibration");
    } else if (!performance.complete || validEffort && effort >= 9) {
      total = Math.min(Math.floor(prescribed * simpleDosePolicy.hardReduction), performance.total);
      reason = "underperformance-or-high-effort";
    } else if (performance.total > maximum * Math.max(settings.sets, latest.setTargets.length)) {
      reason = "hold";
    } else if (validEffort && effort <= 7 && !latest.adjusted && latest.phase !== "after" && !deload &&
        latest.week === week - 1 && role !== "long" && performance.total > prescribed) {
      total = Math.max(prescribed, Math.floor(performance.total * simpleDosePolicy.observedRebase));
      reason = total > prescribed ? "observed-volume-recalibration" : "hold";
    } else if (validEffort && effort <= 6 && !latest.adjusted && latest.phase !== "after" && !deload &&
        prior?.week === latest.week - 1 && latest.week === week - 1 && !prior.adjusted && prior.phase !== "after" &&
        measured(prior)?.complete && Number.isInteger(prior.rpe) && prior.rpe >= 1 && prior.rpe <= 6 &&
        (role !== "long" || latest.uninterrupted === true && prior.uninterrupted === true)) {
      const multiplier = effort <= 5 && prior.rpe <= 5 ? simpleDosePolicy.reserveIncrease : simpleDosePolicy.easyIncrease;
      total = Math.max(prescribed + 1, Math.floor(prescribed * multiplier + 1e-8));
      reason = "two-easy-exposures";
    }
  }
  if (goalAware && goalRatio >= 1 && role === "long") total = Math.min(total, initial);
  if (deload) {
    total = Math.floor(total * simpleDosePolicy.deload);
    reason = "deload";
  }
  total = Math.min(ceiling, Math.max(1, total));
  return taskResult(base, distribute(total, settings.sets), reason);
}
