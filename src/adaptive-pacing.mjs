const restLimits = { strength: { minimum: 90, maximum: 300, step: 15 }, density: { minimum: 30, maximum: 180, step: 5 } };

function integerBetween(value, minimum, maximum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function totalOf(values) {
  return values.reduce((total, value) => total + value, 0);
}

export function measuredCadence(record) {
  if (!record || record.uninterrupted !== true || record.status !== "completed" ||
      !Array.isArray(record.actualSets) || !record.actualSets.length ||
      !record.actualSets.every(value => integerBetween(value, 1, 9999)) ||
      !integerBetween(record.activeSeconds, 1, 86400)) return null;
  const cadence = totalOf(record.actualSets) * 60 / record.activeSeconds;
  return cadence >= 1 && cadence <= 300 ? cadence : null;
}

function sameTargets(first, second) {
  return Array.isArray(first) && Array.isArray(second) && first.length === second.length &&
    first.every((value, position) => value === second[position]);
}

function easyDetailed(record) {
  return record?.status === "completed" && !record.pain && !record.adjusted && record.phase !== "after" && record.uninterrupted === true &&
    integerBetween(record.rpe, 1, 6) && Array.isArray(record.setTargets) && record.setTargets.length > 0 &&
    Array.isArray(record.actualSets) && record.actualSets.length === record.setTargets.length &&
    record.setTargets.every((target, position) => integerBetween(record.actualSets[position], target, 9999));
}

export function adaptPacing({ role, setTargets, comparable, week, defaultRest, allowProgress, readiness, deload, cadenceGoal }) {
  if (cadenceGoal !== undefined && !integerBetween(cadenceGoal, 1, 300)) throw new RangeError("Invalid cadence goal");
  const latest = comparable.at(-1);
  const previous = comparable.at(-2);
  const limits = restLimits[role];
  const priorRest = limits && integerBetween(latest?.plannedRestSeconds, limits.minimum, limits.maximum) ? latest.plannedRestSeconds : defaultRest;
  const priorCadence = role === "long" && integerBetween(latest?.plannedCadence, 1, 300) ? latest.plannedCadence : null;
  let restSeconds = priorRest;
  let targetCadence = priorCadence;
  let pacingReason = "hold";
  const observed = latest?.adjusted || latest?.phase === "after" ? null : measuredCadence(latest);
  const recent = latest && latest.week >= week - 4;
  const difficult = recent && latest.status !== "unknown" && latest.status !== "skipped" &&
    (latest.status === "partial" || latest.rpe >= 9 || latest.uninterrupted === false);
  if (deload || readiness < 1 || difficult || (latest && !recent)) {
    if (limits) restSeconds = Math.min(limits.maximum, priorRest + limits.step);
    if (targetCadence !== null) targetCadence = Math.max(1, Math.floor(targetCadence * .9));
    pacingReason = "recovery";
  } else if (role === "long" && recent && targetCadence !== null && observed !== null && observed + .01 < targetCadence) {
    targetCadence = Math.max(1, Math.floor(observed));
    pacingReason = "cadence-recalibration";
  } else if (allowProgress && readiness === 1 && recent && previous && previous.week < latest.week &&
             previous.week >= week - 4 && easyDetailed(latest) && easyDetailed(previous) &&
             sameTargets(latest.setTargets, setTargets) && sameTargets(previous.setTargets, setTargets)) {
    if (limits && latest.plannedRestSeconds === priorRest && previous.plannedRestSeconds === priorRest &&
        integerBetween(latest.restSeconds, limits.minimum, priorRest) &&
        integerBetween(previous.restSeconds, limits.minimum, priorRest)) {
      restSeconds = Math.max(limits.minimum, priorRest - limits.step);
      if (restSeconds !== priorRest) pacingReason = "shorter-rest";
    } else if (role === "long" && cadenceGoal !== undefined) {
      const earlier = measuredCadence(previous);
      if (observed !== null && earlier !== null && latest.plannedCadence === previous.plannedCadence) {
        const supported = Math.floor(Math.min(observed, earlier));
        if (priorCadence === null) {
          targetCadence = Math.min(supported, cadenceGoal);
          pacingReason = "cadence-calibration";
        } else if (supported >= priorCadence && priorCadence < cadenceGoal) {
          targetCadence = Math.min(cadenceGoal, supported + 1, priorCadence + Math.max(1, Math.floor(priorCadence * .05)));
          if (targetCadence > priorCadence) pacingReason = "faster-cadence";
        }
      }
    }
  }
  if (targetCadence !== null && cadenceGoal !== undefined) targetCadence = Math.min(targetCadence, cadenceGoal);
  return { restSeconds, targetCadence, pacingReason, estimatedActiveSeconds: targetCadence && setTargets.length
    ? Math.ceil(totalOf(setTargets) * 60 / targetCadence) : null };
}
