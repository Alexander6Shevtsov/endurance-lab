import { canonicalJSON, validateBackup } from "./app-data.mjs";
import { createTraining } from "./training.mjs";
import { prescribeWeek } from "./adaptive-training.mjs";
import { assessWorkload } from "./adaptive-workload.mjs";

const exercises = ["pulls", "pushes", "squats"];
const workRoles = ["strength", "density", "long"];
const techniques = ["strict", "kipping", "butterfly"];

function reportedTask(plan, day, task, log, legacyTechnique) {
  const role = workRoles.includes(day.role) ? day.role : null;
  const variant = task.variant ?? (task.exercise === "pulls"
    ? task.taskId === "strength_strict" ? (task.description.includes("ассистированную") ? "unknown" : "strict") : legacyTechnique ?? "unknown"
    : task.strengthBand || task.bandCode !== "off" ? "resisted" : "bodyweight");
  const originalSetTargets = task.test ? [] : task.setTargets ?? Array.from({ length: task.sets }, () => task.reps);
  const prescription = log?.saved && log.checks?.[task.taskId] === true ? log.taskFeedback?.[task.taskId]?.dayPrescription : undefined;
  const setTargets = prescription?.setTargets ?? originalSetTargets;
  const target = setTargets.reduce((total, amount) => total + amount, 0);
  const checked = log?.saved === true && log.checks?.[task.taskId] === true;
  const observed = log?.actual?.[task.taskId];
  const known = checked && Number.isSafeInteger(observed) && observed >= 0;
  const skipped = log?.saved === true && log.checks?.[task.taskId] === false && observed === 0;
  const feedback = known ? log.taskFeedback?.[task.taskId] : undefined;
  const actualSets = feedback?.actualSets;
  const attained = feedback?.uninterrupted !== false && (actualSets && !task.test ? setTargets.every((amount, position) => actualSets[position] >= amount) : observed >= target);
  const status = known ? prescription?.phase === "pause" ? "skipped" : attained ? "completed" : "partial" : skipped ? "skipped" : "unknown";
  const rpe = log?.saved && known ? log.taskExertions?.[task.taskId] : undefined;
  return {
    key: `${plan.index}-${day.index}/${task.taskId}`,
    week: plan.index, day: day.index, exercise: task.exercise, variant, role, bandCode: task.bandCode,
    ...(plan.engine ? { engine: plan.engine } : {}),
    weekType: plan.testWeek ? "test" : plan.deloadWeek ? "deload" : "work",
    setTargets, status,
    ...(prescription ? { dayPrescription: prescription, originalSetTargets, adjusted: prescription.reason !== "hold", phase: prescription.phase } : {}),
    ...(known ? { actualTotal: observed } : {}),
    ...(actualSets ? { actualSets } : {}),
    ...(feedback?.restSeconds !== undefined ? { restSeconds: feedback.restSeconds } : {}),
    ...(feedback?.activeSeconds !== undefined ? { activeSeconds: feedback.activeSeconds } : {}),
    ...(feedback?.uninterrupted !== undefined ? { uninterrupted: feedback.uninterrupted } : {}),
    ...(task.restSeconds !== undefined ? { plannedRestSeconds: task.restSeconds } : {}),
    ...(task.targetCadence !== undefined ? { plannedCadence: task.targetCadence } : {}),
    ...(Number.isInteger(rpe) ? { rpe } : {}),
    pain: log?.saved === true && (log.pain === true || log.taskFeedback?.[task.taskId]?.pain === true),
    sessionRPE: log?.saved ? log.exertion ?? null : null
  };
}

function exposureFor(rows, additional, crossfit, exercise, week) {
  const planned = rows.filter(row => row.exercise === exercise && row.week === week);
  const extras = additional.filter(row => row.exercise === exercise && row.week === week);
  if (!planned.length || planned.some(row => row.weekType !== "work")) return null;
  const unknown = planned.filter(row => row.status === "unknown").length;
  const resisted = planned.some(row => row.variant === "resisted" || row.variant === "assisted") ||
    extras.some(row => row.bandCode !== "off");
  const extraReps = extras.reduce((total, row) => total + row.repetitions, 0);
  const repetitions = planned.reduce((total, row) => total + (row.actualTotal ?? 0), 0);
  const wod = crossfit.filter(row => row.week === week && row.completed !== false);
  const crossfitReps = wod.reduce((total, row) => total + (row.movements?.[exercise]?.repetitions ?? 0), 0);
  const crossfitUnknown = wod.some(row => row.completed !== true || !Number.isInteger(row.movements?.[exercise]?.repetitions));
  return { week, repetitions, unknown, resisted, extraReps, crossfitReps, crossfitUnknown,
    eligible: unknown === 0 && !resisted && extraReps === 0,
    combinedComparableTotal: unknown === 0 && !resisted && extraReps === 0 && !crossfitUnknown ? repetitions + crossfitReps : null };
}

export function inspectTrainingHistory(source, { week, legacyTechnique } = {}) {
  const application = validateBackup(source);
  const upcoming = week ?? application.plans.length;
  if (!Number.isSafeInteger(upcoming) || upcoming < 0 || upcoming > application.plans.length ||
      (legacyTechnique !== undefined && !techniques.includes(legacyTechnique))) {
    throw new RangeError("Invalid history selection");
  }
  const history = [];
  const additional = [];
  const crossfit = [];
  for (const plan of application.plans.slice(0, upcoming)) {
    for (const day of plan.days) {
      const key = `${plan.index}-${day.index}`;
      const log = application.logs[key];
      for (const task of day.tasks) history.push(reportedTask(plan, day, task, log, legacyTechnique));
      for (const entry of application.customSessions[key] ?? []) {
        additional.push({ key: `${key}/${entry.id}`, week: plan.index, day: day.index,
          exercise: entry.exercise, bandCode: entry.bandCode, repetitions: entry.sets * entry.reps,
          rpe: entry.exertion, pain: entry.pain });
      }
      if (day.crossfit) {
        const feedback = log?.crossfit;
        const legacyCompleted = day.kind === "crossfit" && log?.saved === true;
        crossfit.push({ week: plan.index, day: day.index,
          recordedDayRPE: log?.saved ? log.exertion ?? null : null,
          rpeScope: day.kind === "crossfit" ? "crossfit-day" : "profile-session",
          completed: feedback?.completed ?? (legacyCompleted ? true : null),
          ...(feedback?.completed ? feedback : legacyCompleted && !feedback ? { rpe: log.exertion, pain: log.pain === true } : {}),
          movementVolumeKnown: feedback?.completed === false || (feedback?.completed === true && exercises.every(exercise => Number.isInteger(feedback.movements?.[exercise]?.repetitions))) });
      }
    }
  }
  const exposures = Object.fromEntries(exercises.map(exercise => [exercise,
    Array.from({ length: Math.min(upcoming, 4) }, (_, offset) => upcoming - 1 - offset)
      .map(previous => exposureFor(history, additional, crossfit, exercise, previous)).filter(Boolean)
  ]));
  const referenceCandidates = {};
  for (const exercise of exercises) {
    const latest = exposures[exercise][0];
    if (latest?.eligible && latest.repetitions > 0) referenceCandidates[exercise] = latest.repetitions;
  }
  const painEvents = Object.fromEntries(exercises.map(exercise => {
    const profileEvents = history.filter(row => row.exercise === exercise && row.pain).map(row => {
      const taskId = row.key.split("/")[1];
      const log = application.logs[`${row.week}-${row.day}`];
      return { key: `profile/${row.key}`, fingerprint: canonicalJSON({
        updatedAt: log.updatedAt ?? null, pain: log.pain === true,
        feedback: log.taskFeedback?.[taskId] ?? null, actual: log.actual?.[taskId] ?? null
      }) };
    });
    const extraEvents = additional.filter(row => row.pain && (row.exercise === exercise || row.exercise === "other"))
      .map(row => ({ key: `extra/${row.key}`, fingerprint: canonicalJSON(row) }));
    const wodEvents = crossfit.filter(row => row.completed !== false && (row.pain || row.movements?.[exercise]?.pain))
      .map(row => ({ key: `crossfit/${row.week}-${row.day}`, fingerprint: canonicalJSON({
        updatedAt: application.logs[`${row.week}-${row.day}`]?.updatedAt ?? null,
        pain: row.pain === true, movement: row.movements?.[exercise] ?? null
      }) }));
    return [exercise, [...profileEvents, ...extraEvents, ...wodEvents].sort((first, second) => first.key.localeCompare(second.key))];
  }));
  const painMovements = exercises.filter(exercise => painEvents[exercise].length > 0);
  const adaptationHistory = history.filter(row => row.role && row.variant !== "unknown" &&
    row.variant !== "resisted" && row.variant !== "assisted");
  for (const exercise of painMovements) {
    adaptationHistory.push({ exercise, week: Math.max(0, upcoming - 1), pain: true });
  }
  const training = createTraining(() => application);
  return {
    week: upcoming, maxima: training.currentMaxima(upcoming), strictPulls: application.strictPulls,
    technique: application.settings.technique, crossfitSessions: application.settings.crossfitDays.length,
    history, adaptationHistory, additional, crossfit, exposures, referenceCandidates, painMovements, painEvents,
    workload: assessWorkload({ week: upcoming, history, additional, crossfit }),
    review: {
      unknownTaskCount: history.filter(row => row.status === "unknown").length,
      aggregateOnlyCount: history.filter(row => Object.hasOwn(row, "actualTotal") && !Object.hasOwn(row, "actualSets")).length,
      missingExerciseRPECount: history.filter(row => Object.hasOwn(row, "actualTotal") && !Object.hasOwn(row, "rpe")).length,
      unknownPullTechniqueCount: history.filter(row => row.variant === "unknown").length,
      crossfitVolumeUnknown: crossfit.some(row => !row.movementVolumeKnown),
      bandWorkNotComparable: history.some(row => row.variant === "resisted") ||
        additional.some(row => row.bandCode !== "off")
    }
  };
}

export function previewAdaptiveWeek(source, { confirmedReferenceVolume = {}, readiness = {},
  painCleared = {}, legacyTechnique, deload = false, forecastVolume = {}, cadenceGoals = {} } = {}) {
  const report = inspectTrainingHistory(source, { legacyTechnique });
  const missingReferences = exercises.filter(exercise => !Object.hasOwn(confirmedReferenceVolume, exercise));
  if (missingReferences.length) return { status: "needs-calibration", missingReferences, report, proposal: null };
  const workload = assessWorkload({ week: report.week, history: report.history, additional: report.additional, crossfit: report.crossfit, recovery: readiness });
  const calculatedReadiness = Object.fromEntries(exercises.map(exercise => [exercise, workload.movements[exercise].readiness]));
  const allowProgress = Object.fromEntries(exercises.map(exercise => [exercise, workload.movements[exercise].allowProgress]));
  const suggestedForecast = Object.fromEntries(exercises.filter(exercise =>
    report.crossfitSessions > 0 && report.crossfit.filter(row => row.week === report.week - 1).length === report.crossfitSessions &&
    !workload.movements[exercise].unknownVolume && !workload.movements[exercise].unknownExtra
  ).map(exercise => [exercise, workload.movements[exercise].additionalCrossfitReps]));
  const forecastUnknown = report.crossfitSessions > 0 ? exercises.filter(exercise => !Object.hasOwn(forecastVolume, exercise)) : [];
  for (const exercise of forecastUnknown) allowProgress[exercise] = false;
  const proposal = prescribeWeek({
    maxima: report.maxima, strictPulls: report.strictPulls, technique: report.technique,
    week: report.week, history: report.adaptationHistory, crossfitSessions: report.crossfitSessions,
    readiness: calculatedReadiness, allowProgress, deload, painCleared,
    referenceVolume: confirmedReferenceVolume, reservedVolume: forecastVolume, cadenceGoals
  });
  return { status: "preview-only", missingReferences, report, proposal, workload, forecastUnknown, suggestedForecast };
}
