const exercises = ["pulls", "pushes", "squats"];

function recentRows(rows, week) {
  return rows.filter(row => row.week === week - 1);
}

function localReadiness(effort) {
  return effort >= 9 ? .75 : effort >= 8 ? .9 : 1;
}

export function assessWorkload({ week, crossfit = [], additional = [], history = [], recovery = {} }) {
  if (!Number.isSafeInteger(week) || week < 0) throw new RangeError("Invalid assessment week");
  const sessions = recentRows(crossfit, week);
  const extras = recentRows(additional, week);
  const profile = recentRows(history, week);
  const completed = sessions.filter(row => row.completed === true);
  const unknownSessions = sessions.filter(row => row.completed !== true && row.completed !== false).length;
  const knownDuration = completed.filter(row => Number.isInteger(row.minutes) && Number.isInteger(row.rpe));
  const sessionLoad = knownDuration.reduce((total, row) => total + row.minutes * row.rpe, 0);
  const heavySessions = completed.filter(row => row.rpe >= 9).length;
  const systemicFatigue = heavySessions >= 2 ? .9 : 1;
  const movements = Object.fromEntries(exercises.map(exercise => {
    const known = completed.filter(row => Number.isInteger(row.movements?.[exercise]?.repetitions));
    const localEfforts = completed.map(row => row.movements?.[exercise]?.effort);
    const localExtra = extras.filter(row => row.exercise === exercise);
    const movementPain = sessions.some(row => row.completed !== false && (row.pain || row.movements?.[exercise]?.pain)) ||
      extras.some(row => row.pain && (row.exercise === exercise || row.exercise === "other")) ||
      profile.some(row => row.exercise === exercise && row.pain);
    const unknownVolume = unknownSessions > 0 || known.length !== completed.length;
    const unknownEffort = unknownSessions > 0 || localEfforts.some(value => !Number.isInteger(value));
    const localPeak = Math.max(0, ...localEfforts.filter(Number.isInteger), ...localExtra.map(row => row.rpe).filter(Number.isInteger));
    const repetitions = known.reduce((total, row) => total + row.movements[exercise].repetitions, 0);
    const reported = recovery[exercise] ?? 1;
    if (!Number.isFinite(reported) || reported < .5 || reported > 1) throw new RangeError("Invalid recovery input");
    const readiness = Math.min(reported, systemicFatigue, localReadiness(localPeak));
    const unknownExtra = extras.some(row => row.exercise === "other" || row.exercise === exercise && row.bandCode !== "off");
    return [exercise, {
      additionalCrossfitReps: repetitions, unknownVolume, unknownEffort, unknownExtra,
      localPeak, readiness, pain: movementPain,
      allowProgress: !movementPain && !unknownVolume && !unknownEffort && !unknownExtra && readiness === 1
    }];
  }));
  return {
    week: week - 1, completedSessions: completed.length, skippedSessions: sessions.filter(row => row.completed === false).length,
    unknownSessions, sessionLoad, knownDurationSessions: knownDuration.length,
    heavySessions, movements
  };
}
