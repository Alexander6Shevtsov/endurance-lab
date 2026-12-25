import { canonicalJSON, exportRecords, validateBackup } from "./app-data.mjs";
import { inspectTrainingHistory } from "./adaptive-history.mjs";
import { prescribeWeek, prescribeSimpleTask } from "./adaptive-training.mjs";
import { assessWorkload } from "./adaptive-workload.mjs";
import { assessDeload, deloadReasonLabel, estimateWeeklyVolume } from "./adaptive-weekly-volume.mjs";
import { createTraining } from "./training.mjs";
import { addDays, bandOptions, exerciseKeys, missedWeekRationale, validISODate, weekdayIndex } from "./shared.mjs";

const engine = "adaptive-v2";
const labels = { strength: "Силовая выносливость", density: "Плотность", long: "Непрерывный подход" };
const techniques = { strict: "Строгие", kipping: "Kipping", butterfly: "Butterfly", bodyweight: "Собственный вес", resisted: "С резинкой" };
const reasonLabels = {
  "pain-review": "Боль: движение приостановлено", "maximum-unknown-or-too-low": "Уточни максимум",
  "weekly-volume-cap": "Лимит недельного объёма", "initial-calibration": "Калибровка по максимуму",
  "two-easy-exposures": "Два лёгких выполнения", "observed-volume-recalibration": "Корректировка по фактическим повторениям", "reduced-readiness": "Снижение: восстановление или недостаток подтверждённых данных",
  "underperformance-or-high-effort": "Высокое усилие или недобор", "hold": "Закрепление нагрузки", "hold-after-adjustment": "Облегчённое задание выполнено: базовый объём сохранён",
  "deload": "Разгрузка", "deload-with-fatigue": "Разгрузка и усталость",
  "skip-no-progression": "После пропуска", "return-after-gap": "Возвращение после перерыва",
  "no-repetitions-reassess": "Требуется калибровка", "band-calibration": "Отдельная калибровка резинки",
  "band-hold": "Закрепление нагрузки с резинкой", "band-progress": "Прогрессия на том же сопротивлении",
  "band-recovery": "Облегчение работы с резинкой", "band-deferred": "Нет подтверждённого бюджета резинки",
  "expired-date": "Дата уже прошла", "clearance-return": "Возвращение после боли: остановись при симптомах, не увеличивай нагрузку",
  "maximum-recalibration": "Калибровка по новому проверенному максимуму"
};

export function adaptationReason(reason) {
  return reasonLabels[reason] ?? "Закрепление нагрузки";
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function validVolume(value, maximum = 999999) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function distribute(total, count) {
  if (!total) return [];
  const sets = Math.min(total, count);
  return Array.from({ length: sets }, (_, position) => Math.floor(total / sets) + Number(position < total % sets));
}

function sourceSignature(application) {
  return canonicalJSON(exportRecords(application));
}

function sameEvents(first, second) {
  return canonicalJSON(first ?? []) === canonicalJSON(second ?? []);
}

function bandExercise(application, exercise) {
  return exercise !== "pulls" && application.settings.bandsEnabled && application.settings.bands[exercise] !== "off";
}

function bandPrescription({ exercise, application, report, reference, readiness, allowProgress, deload, paused }) {
  const bandCode = application.settings.bands[exercise];
  const base = { exercise, variant: "resisted", bandCode, role: "strength", restSeconds: 180, targetRPE: deload ? 5 : 7 };
  const result = (setTargets, reason, status = "planned") => ({ ...base, setTargets, total: sum(setTargets), reason, status });
  if (paused) return result([], "pain-review", "paused");
  if (!reference) return result([], "band-deferred", "deferred");
  const rows = report.history.filter(row => row.exercise === exercise && row.role === "strength" &&
    row.variant === "resisted" && row.bandCode === bandCode && row.weekType === "work" &&
    row.week >= application.settings.bandOverrideWeek).sort((first, second) => first.week - second.week);
  const latest = rows.at(-1);
  const previous = rows.at(-2);
  const easy = row => row?.status === "completed" && !row.pain && row.rpe >= 1 && row.rpe <= 6 &&
    row.uninterrupted === true && Array.isArray(row.actualSets) && row.actualSets.length === row.setTargets.length &&
    row.setTargets.every((target, position) => row.actualSets[position] >= target);
  const ceiling = exercise === "pushes" ? 10 : 12;
  let total = latest ? sum(latest.setTargets) : Math.min(reference, 2 * (exercise === "pushes" ? 6 : 8));
  let count = latest ? Math.min(3, latest.setTargets.length) : 2;
  let reason = latest ? "band-hold" : "band-calibration";
  if (latest && (latest.status === "partial" || latest.rpe >= 9)) {
    total = Math.min(Math.floor(total * .8), latest.actualTotal ?? total);
    reason = "band-recovery";
  } else if (latest && latest.week < report.week - 4) {
    total = Math.floor(total * .8);
    reason = "band-recovery";
  } else if (allowProgress && !deload && readiness === 1 && latest?.week === report.week - 1 &&
      previous && previous.week < latest.week && previous.week >= report.week - 4 && easy(latest) && easy(previous)) {
    total += Math.max(1, Math.floor(total * .05));
    reason = "band-progress";
    if (total > count * ceiling) count = Math.min(3, count + 1);
  }
  if (deload || readiness < 1) {
    total = Math.floor(total * (deload ? .6 : 1) * readiness);
    reason = "band-recovery";
  }
  const limit = Math.max(reference + 1, Math.floor(reference * 1.1 + 1e-8));
  total = Math.min(total, limit, count * ceiling);
  return total > 0 ? result(distribute(total, count), reason) : result([], "band-deferred", "deferred");
}

function makeTask(prescription) {
  const resisted = prescription.variant === "resisted";
  return {
    taskId: `adaptive_${prescription.role}_${prescription.exercise}`,
    exercise: prescription.exercise, sets: prescription.setTargets.length, reps: prescription.setTargets[0],
    target: prescription.total, setTargets: prescription.setTargets, variant: prescription.variant,
    test: false, bandCode: resisted ? prescription.bandCode : "off", strengthBand: resisted,
    rangeMax: null, targetRPE: prescription.targetRPE, tag: labels[prescription.role],
    description: `${techniques[prescription.variant]}. ${prescription.role === "long" ? "Один непрерывный подход." : "Контролируй амплитуду."} Без отказа. Целевой RPE ${prescription.targetRPE}. ${adaptationReason(prescription.reason)}.`,
    ...(prescription.restSeconds == null ? {} : { restSeconds: prescription.restSeconds }),
    ...(prescription.targetCadence == null ? {} : { targetCadence: prescription.targetCadence })
  };
}

export function previewNextAdaptiveWeek(source, options = {}) {
  if (options.simple === true) return previewSimpleWeek(source, options);
  const application = validateBackup(source);
  const { asOf, reference = {}, forecast = {}, readiness = {}, bandReference = {}, cadenceGoals = {}, painClearance = {}, deloadRequested = false, automaticVolume } = options;
  if (automaticVolume !== undefined && typeof automaticVolume !== "boolean") throw new RangeError("Invalid weekly volume policy");
  if (!validISODate(asOf)) throw new RangeError("Invalid local date");
  if (!application.plans.length || application.plans.length >= 64) return { status: "unavailable" };
  const report = inspectTrainingHistory(application);
  const previous = application.plans.at(-1);
  const bands = exerciseKeys.filter(exercise => bandExercise(application, exercise));
  const missing = exerciseKeys.filter(exercise => !Object.hasOwn(reference, exercise) || !Object.hasOwn(forecast, exercise) ||
    !Object.hasOwn(readiness, exercise) || bands.includes(exercise) && !Object.hasOwn(bandReference, exercise));
  if (missing.length) return { status: "needs-calibration", missing };
  for (const exercise of exerciseKeys) {
    if (!validVolume(reference[exercise]) || !validVolume(forecast[exercise]) ||
        !Number.isFinite(readiness[exercise]) || readiness[exercise] < .5 || readiness[exercise] > 1 ||
        bands.includes(exercise) && !validVolume(bandReference[exercise], 9999) ||
        cadenceGoals[exercise] !== undefined && (!validVolume(cadenceGoals[exercise], 300) || !cadenceGoals[exercise])) throw new RangeError("Invalid adaptive calibration");
  }
  const cleared = {};
  const clearance = {};
  for (const exercise of exerciseKeys) {
    const events = report.painEvents[exercise];
    if (events.length && sameEvents(events, painClearance[exercise])) {
      cleared[exercise] = true;
      clearance[exercise] = events;
    }
  }
  const workload = assessWorkload({ week: report.week, history: report.history, crossfit: report.crossfit,
    additional: report.additional, recovery: readiness });
  const effective = {};
  const allowProgress = {};
  for (const exercise of exerciseKeys) {
    const recent = report.history.filter(row => row.week === report.week - 1 && row.exercise === exercise);
    const hard = recent.some(row => row.status === "partial" || row.rpe >= 9);
    const unrecorded = recent.some(row => row.status === "unknown" || row.status === "skipped");
    const justCleared = cleared[exercise] && !sameEvents(previous.adaptation?.painClearance?.[exercise], clearance[exercise]);
    effective[exercise] = Math.min(workload.movements[exercise].readiness, hard ? .9 : 1, unrecorded ? .9 : 1, justCleared ? .5 : 1);
    allowProgress[exercise] = workload.movements[exercise].allowProgress && !hard && !unrecorded && !justCleared &&
      (!previous.engine || previous.deloadWeek || recent.some(row => row.engine === engine && row.status === "completed"));
  }
  const scheduledDeload = report.week % 16 === 3 || report.week % 16 === 11;
  const weekFinished = previous.days.at(-1).date < asOf;
  const completedWorkWeeks = weekFinished && application.plans.length >= 2 &&
    application.plans.slice(-2).every(plan => !plan.testWeek && !plan.deloadWeek);
  const deloadAssessment = assessDeload({ report,
    readiness: Object.fromEntries(exerciseKeys.map(exercise => [exercise, workload.movements[exercise].readiness])),
    requested: deloadRequested, scheduled: scheduledDeload, completedWorkWeeks });
  const deload = automaticVolume === undefined
    ? Boolean(deloadRequested || scheduledDeload || exerciseKeys.filter(exercise => effective[exercise] <= .75).length >= 2)
    : deloadAssessment.deload;
  const volume = automaticVolume === undefined ? null : Object.fromEntries(exerciseKeys.map(exercise => [exercise,
    estimateWeeklyVolume({ report, exercise, baseline: reference[exercise], readiness: readiness[exercise],
      automatic: automaticVolume, weekFinished, deload,
      paused: report.painMovements.includes(exercise) && !cleared[exercise],
      returning: cleared[exercise] && !sameEvents(previous.adaptation?.painClearance?.[exercise], clearance[exercise]) })
  ]));
  const nextReference = volume ? Object.fromEntries(exerciseKeys.map(exercise => [exercise, volume[exercise].reference])) : reference;
  const weeklyCeiling = volume ? Object.fromEntries(exerciseKeys.map(exercise => [exercise, volume[exercise].ceiling])) : undefined;
  // Legacy task doses and their timing are not treated as equivalent V2 role prescriptions.
  const history = report.adaptationHistory.filter(row => row.engine === engine || row.pain);
  const proposal = prescribeWeek({ maxima: report.maxima, strictPulls: report.strictPulls, technique: report.technique,
    week: report.week, history, crossfitSessions: report.crossfitSessions, readiness: effective, allowProgress,
    deload, painCleared: cleared, referenceVolume: nextReference, reservedVolume: forecast, cadenceGoals, omitStrengthFor: bands, weeklyCeiling });
  for (const exercise of bands) proposal.tasks.push(bandPrescription({ exercise, application, report, reference: bandReference[exercise],
    readiness: effective[exercise], allowProgress: allowProgress[exercise], deload,
    paused: report.painMovements.includes(exercise) && !cleared[exercise] }));
  const training = createTraining(() => application);
  const calendar = training.generateWeek(report.week, 1, "Adaptive Training Engine 2.0", report.maxima);
  const slots = calendar.days.filter(day => day.role).sort((first, second) => first.date.localeCompare(second.date));
  const chosen = proposal.roles.length === 2 && slots.length === 3 ? [slots[0], slots[2]] : slots;
  for (const day of calendar.days) {
    day.tasks = [];
    day.role = null;
    day.kind = day.crossfit ? "crossfit" : day.index === 6 || day.index === 2 ? "rest" : "recovery";
  }
  for (const [position, role] of proposal.roles.entries()) {
    const day = chosen[position];
    if (!day) throw new Error("Missing calendar slot");
    const tasks = proposal.tasks.filter(task => task.role === role);
    for (const task of tasks) {
      task.date = day.date;
      if (day.date < asOf && task.status === "planned") Object.assign(task, { status: "deferred", reason: "expired-date", setTargets: [], total: 0 });
    }
    day.tasks = tasks.filter(task => task.status === "planned").map(makeTask);
    if (day.tasks.length) { day.role = role; day.kind = "training"; }
  }
  const plan = { ...calendar, engine, testWeek: false, deloadWeek: deload, crossfitFactor: 1,
    rationale: "Индивидуальная дозировка по максимумам, результатам, восстановлению и недельному бюджету." +
      (automaticVolume !== undefined && deload ? ` ${deloadReasonLabel(deloadAssessment.reason)}.` : ""),
    adaptation: { reference: nextReference, ...(weeklyCeiling ? { weeklyCeiling } : {}), forecast, readiness, bandReference: Object.fromEntries(bands.map(exercise => [exercise, bandReference[exercise]])),
      cadenceGoals, painClearance: clearance } };
  const candidate = structuredClone(application);
  candidate.plans.push(plan);
  candidate.viewWeek = plan.index;
  candidate.selectedDay = weekdayIndex(plan.startDate);
  candidate.step = 3;
  const validated = validateBackup(candidate);
  return { status: "preview", options: structuredClone(options), signature: sourceSignature(application), asOf, report, proposal,
    effective, allowProgress, bands, volume, deloadAssessment: automaticVolume === undefined ? null : deloadAssessment,
    candidate: validated, plan: validated.plans.at(-1) };
}

export function applyNextAdaptiveWeek(source, preview, asOf) {
  const application = validateBackup(source);
  if (preview?.status !== "preview" || asOf !== preview.asOf || preview.signature !== sourceSignature(application))
    throw new Error("Данные изменились. Сформируй новый предпросмотр.");
  const next = previewNextAdaptiveWeek(application, preview.options);
  if (next.status !== "preview" || canonicalJSON(next.plan) !== canonicalJSON(preview.plan) ||
      canonicalJSON(next.candidate.plans) !== canonicalJSON(preview.candidate?.plans)) throw new Error("Предпросмотр больше не актуален.");
  return next.candidate;
}


function simpleBandPrescription({ exercise, application, report, readiness, allowProgress, deload, paused }) {
  const available = bandOptions.filter(option => option.code !== "off").map(option => option.code);
  const range = exercise === "pushes" ? { minimum: 6, maximum: 10 } : { minimum: 8, maximum: 12 };
  const rows = report.history.filter(row => row.exercise === exercise && row.role === "strength" &&
    row.variant === "resisted" && available.includes(row.bandCode) && row.weekType === "work" &&
    row.week >= application.settings.bandOverrideWeek).sort((first, second) => first.week - second.week);
  const latest = rows.at(-1);
  const prior = rows.at(-2);
  let bandCode = latest?.bandCode ?? application.settings.bands[exercise];
  if (!available.includes(bandCode)) bandCode = available[0];
  let total = latest ? sum(latest.setTargets) : 3 * range.minimum;
  let reason = latest ? "band-hold" : "band-calibration";
  const easy = row => row?.status === "completed" && !row.pain && Number.isInteger(row.rpe) &&
    row.rpe >= 1 && row.rpe <= 7 && Number.isSafeInteger(row.actualTotal) &&
    row.actualTotal >= sum(row.setTargets) && row.actualTotal <= 3 * range.maximum * 2;
  const completed = latest?.week === report.week - 1 && easy(latest);
  const confirmed = rows.findLast(row => (row.actualTotal ?? 0) > 0);
  const zero = rows.findLast(row => row.status !== "skipped" && row.actualTotal === 0);
  const requiresCalibration = Boolean(zero && (!confirmed || confirmed.week <= zero.week));
  if (latest && (latest.status === "partial" || latest.rpe >= 9)) {
    total = Math.min(Math.floor(total * .8), latest.actualTotal ?? total);
    if (total < 3 * range.minimum && available.indexOf(bandCode) > 0) {
      bandCode = available[available.indexOf(bandCode) - 1];
      total = Math.min(3 * range.minimum, latest.actualTotal ?? total);
    }
    reason = "band-recovery";
  } else if (latest && (confirmed?.week ?? rows[0].week) < report.week - 4) {
    total = Math.min(total, Math.floor((confirmed ? sum(confirmed.setTargets) : 3 * range.minimum) * .8));
    reason = "band-recovery";
  } else if (allowProgress && !deload && readiness === 1 && completed) {
    const upper = 3 * range.maximum;
    if (total >= upper && prior?.week === latest.week - 1 && prior.bandCode === bandCode &&
        sum(prior.setTargets) >= upper && easy(prior) && available.indexOf(bandCode) < available.length - 1) {
      bandCode = available[available.indexOf(bandCode) + 1];
      total = 3 * range.minimum;
      reason = "band-progress";
    } else if (total < upper && latest.actualTotal > total) {
      total = Math.min(upper, Math.max(total, Math.floor(latest.actualTotal * .9)));
      reason = "band-progress";
    } else if (total < upper && prior?.week === latest.week - 1 && prior.bandCode === bandCode && easy(prior)) {
      total = Math.min(upper, total + Math.max(1, Math.floor(total * .05)));
      reason = "band-progress";
    }
  }
  if (deload || readiness < 1) {
    total = Math.floor(total * (deload ? .6 : 1) * readiness);
    reason = "band-recovery";
  }
  total = Math.min(3 * range.maximum, Math.max(0, total));
  const setTargets = paused || requiresCalibration ? [] : distribute(total, 3);
  return { exercise, variant: "resisted", bandCode, role: "strength", restSeconds: 180,
    targetRPE: deload ? 5 : 7, setTargets, total: sum(setTargets), reason: paused ? "pain-review" : requiresCalibration ? "no-repetitions-reassess" : reason,
    status: paused ? "paused" : requiresCalibration ? "calibration" : setTargets.length ? "planned" : "deferred" };
}

function capSimpleTasks(tasks, ceiling) {
  const planned = tasks.filter(task => task.status === "planned" && task.variant !== "resisted");
  const requested = sum(planned.map(task => task.total));
  if (requested <= ceiling) return;
  const shares = planned.map((task, position) => ({
    task, position, amount: Math.floor(task.total * ceiling / requested),
    remainder: (task.total * ceiling) % requested
  }));
  let remaining = ceiling - sum(shares.map(share => share.amount));
  for (const share of [...shares].sort((first, second) => second.remainder - first.remainder || first.position - second.position)) {
    if (remaining <= 0) break;
    share.amount++;
    remaining--;
  }
  for (const { task, amount } of shares) {
    Object.assign(task, { total: amount, setTargets: distribute(amount, task.setTargets.length),
      status: amount ? "planned" : "deferred", reason: "weekly-volume-cap" });
  }
}

// Profile repetitions are a distinct training exposure. Unrecorded WOD is not
// assumed to be zero physiological load or used as evidence of recovery.
export function previewSimpleWeek(source, options = {}) {
  const application = validateBackup(source);
  const { asOf } = options;
  if (!validISODate(asOf)) throw new RangeError("Invalid local date");
  if (application.plans.length >= 64) return { status: "unavailable" };
  const nextStart = addDays(application.settings.startDate, application.plans.length * 7);
  if (application.plans.length && addDays(nextStart, 6) < asOf) {
    if (addDays(application.settings.startDate, 64 * 7) <= asOf)
      return { status: "cycle-expired" };
    let working = application;
    let missedWeeks = 0;
    while (addDays(working.settings.startDate, working.plans.length * 7 + 6) < asOf) {
      const preview = previewSingleSimpleWeek(working, options);
      if (preview.status !== "preview") return preview;
      const missed = preview.candidate.plans.at(-1);
      missed.rationale = missedWeekRationale;
      missed.testWeek = false;
      missed.deloadWeek = false;
      missed.adaptation.weeklyCeiling = Object.fromEntries(exerciseKeys.map(exercise => [exercise, 0]));
      missed.adaptation.painClearance = structuredClone(working.plans.at(-1).adaptation?.painClearance ?? {});
      delete missed.adaptation.painRecovery;
      if (working.plans.at(-1).adaptation?.painRecovery) missed.adaptation.painRecovery = structuredClone(working.plans.at(-1).adaptation.painRecovery);
      working = validateBackup(preview.candidate);
      missedWeeks++;
    }
    const preview = previewSingleSimpleWeek(working, options);
    if (preview.status !== "preview") return preview;
    const upcoming = preview.plan.days.find(day => day.date >= asOf && day.tasks.length) ??
      preview.plan.days.find(day => day.date >= asOf);
    if (upcoming) preview.candidate.selectedDay = upcoming.index;
    return { ...preview, signature: sourceSignature(application), missedWeeks };
  }
  return previewSingleSimpleWeek(application, options);
}

function previewSingleSimpleWeek(source, options = {}) {
  const application = validateBackup(source);
  const { asOf, painClearance = {}, deloadRequested = false } = options;
  if (!validISODate(asOf)) throw new RangeError("Invalid local date");
  if (application.plans.length >= 64 || !application.plans.length && options.firstWeek !== true) return { status: "unavailable" };
  const report = inspectTrainingHistory(application);
  const previous = application.plans.at(-1);
  const weekFinished = Boolean(previous && previous.days.at(-1).date < asOf);
  if (previous && !weekFinished) return { status: "week-in-progress", availableFrom: addDays(previous.days.at(-1).date, 1) };
  const lastControl = application.plans.findLast(plan => plan.testWeek);
  const controlDue = report.week >= 7 && (!lastControl || report.week - lastControl.index >= 8);
  const latestVerified = exercise => Math.max(-1,
    ...application.manualMaxima.filter(entry => entry.key === exercise && entry.week <= report.week).map(entry => entry.week),
    ...report.history.filter(row => row.exercise === exercise && row.weekType === "test" && row.status === "completed" &&
      row.uninterrupted === true && !row.pain && row.actualTotal > 0 && row.actualTotal <= 9999 &&
      row.variant === (exercise === "pulls" ? report.technique : "bodyweight")).map(row => row.week + 1));
  const cleared = {};
  const clearance = {};
  for (const exercise of exerciseKeys) {
    const events = report.painEvents[exercise];
    const explicitClearance = Object.hasOwn(painClearance, exercise) && sameEvents(events, painClearance[exercise]);
    const retainedClearance = Boolean(previous?.adaptation?.painRecovery?.[exercise]) &&
      sameEvents(events, previous?.adaptation?.painClearance?.[exercise]);
    if (events.length && (explicitClearance || retainedClearance)) {
      cleared[exercise] = true;
      clearance[exercise] = events;
    }
  }
  // A clearance is an acknowledgement of specific immutable pain-event fingerprints, not
  // proof of capacity. Three distinct low-effort, completed sessions across two weeks
  // are a deliberately conservative product heuristic, not a medical clearance.
  const painRecovery = {};
  for (const exercise of exerciseKeys) {
    if (!cleared[exercise]) continue;
    const previousRecovery = previous?.adaptation?.painRecovery?.[exercise];
    const sameClearance = sameEvents(previous?.adaptation?.painClearance?.[exercise], clearance[exercise]);
    const safeRows = report.history.filter(row => row.exercise === exercise && row.weekType === "work" &&
      !row.pain && row.status === "completed" && Number.isSafeInteger(row.actualTotal) && row.actualTotal > 0 &&
      Number.isInteger(row.rpe) && row.rpe >= 1 && row.rpe <= 7 && (row.sessionRPE ?? row.rpe) <= 7 &&
      !row.adjusted && row.variant !== "unknown" && row.variant !== "resisted" && row.variant !== "assisted" &&
      row.actualTotal <= sum(row.setTargets) && !application.plans[row.week]?.adaptation?.painRecovery?.[exercise]?.returning &&
      !report.additional.some(extra => extra.week === row.week && extra.exercise === exercise && (extra.pain || extra.repetitions > 0)));
    // Use observed comparable pain-free work, never extrapolate from painful or unrecorded work.
    const latestSafeWeek = Math.max(-1, ...safeRows.map(row => row.week));
    const observedSafe = sum(safeRows.filter(row => row.week === latestSafeWeek).map(row => row.actualTotal));
    const baseline = Math.min(previous?.adaptation?.reference?.[exercise] ?? observedSafe, observedSafe);
    const recovery = sameClearance && previousRecovery
      ? { ...previousRecovery } : { startWeek: report.week, baseline, returning: true };
    if (recovery.returning) {
      const safeDays = new Map();
      for (const row of report.history.filter(row => row.exercise === exercise && row.week >= recovery.startWeek && row.weekType !== "test")) {
        const key = `${row.week}-${row.day}`;
        const plannedRecovery = application.plans[row.week]?.adaptation?.painRecovery?.[exercise]?.returning === true;
        if (!plannedRecovery) continue;
        const extraLoad = report.additional.some(extra => extra.week === row.week && extra.day === row.day &&
          extra.exercise === exercise && (extra.pain || extra.repetitions > 0));
        const safe = row.status === "completed" && !row.pain && !extraLoad && row.actualTotal > 0 &&
          Number.isInteger(row.rpe) && row.rpe >= 1 && row.rpe <= 5 &&
          Number.isInteger(row.sessionRPE) && row.sessionRPE >= 1 && row.sessionRPE <= 5 &&
          row.variant !== "resisted" && row.variant !== "assisted" && !row.adjusted &&
          row.actualTotal === sum(row.setTargets) && (row.role !== "long" || row.uninterrupted === true);
        safeDays.set(key, { week: row.week, safe: (safeDays.get(key)?.safe ?? true) && safe });
      }
      // Only count consecutive confirmed sessions; missed/high-effort/unknown reset evidence.
      let verified = [];
      for (const day of safeDays.values()) {
        if (!day.safe || verified.length && day.week > verified.at(-1) + 1) verified = [];
        if (day.safe) verified.push(day.week);
      }
      if (verified.length >= 3 && new Set(verified).size >= 2 && verified.at(-1) === report.week - 1) recovery.returning = false;
    }
    painRecovery[exercise] = recovery;
  }
  const history = report.adaptationHistory.filter(row => row.engine === engine || row.pain || row.actualTotal === 0 && row.status === "partial" ||
    row.week === report.week - 1 && row.status === "completed" && Number.isInteger(row.rpe) &&
    row.rpe >= 1 && row.rpe <= 7 && Number.isSafeInteger(row.actualTotal) &&
    row.actualTotal > sum(row.setTargets));
  const roles = report.crossfitSessions >= 4 ? ["strength", "long"] : ["strength", "density", "long"];
  const bands = exerciseKeys.filter(exercise => bandExercise(application, exercise));
  const readiness = Object.fromEntries(exerciseKeys.map(exercise => [exercise, 1]));
  const profileReport = { ...report, crossfit: [], additional: report.additional };
  const assessment = assessDeload({ report: profileReport, readiness, requested: deloadRequested,
    scheduled: !previous?.deloadWeek && (report.week % 16 === 3 || report.week % 16 === 11),
    completedWorkWeeks: weekFinished && application.plans.length >= 2 &&
      application.plans.slice(-2).every(plan => !plan.testWeek && !plan.deloadWeek) });
  const deload = assessment.deload;
  const recentRows = report.history.filter(row => row.week === report.week - 1);
  const controlExercises = controlDue && !deload ? exerciseKeys.filter(exercise =>
    (!report.painMovements.includes(exercise) || cleared[exercise]) &&
    !painRecovery[exercise]?.returning &&
    recentRows.some(row => row.exercise === exercise && row.variant === (exercise === "pulls" ? report.technique : "bodyweight") &&
      row.status === "completed" && row.actualTotal > 0 && (row.rpe ?? row.sessionRPE) <= 7 && (row.rpe ?? row.sessionRPE) >= 1) &&
    !recentRows.some(row => row.exercise === exercise && (row.pain || row.status !== "completed" ||
      (row.rpe ?? row.sessionRPE ?? 10) >= 8 || (row.sessionRPE ?? 0) >= 8)) &&
    !report.additional.some(row => row.week === report.week - 1 && (row.exercise === exercise || row.exercise === "other") && row.repetitions > 0 && row.rpe >= 8)
  ) : [];
  const reassess = [];
  const tasks = [];
  const reference = {};
  const weeklyCeiling = {};
  const forecast = {};
  const bandReference = {};
  for (const exercise of exerciseKeys) {
    const paused = report.painMovements.includes(exercise) && !cleared[exercise];
    const returning = painRecovery[exercise]?.returning === true;
    const lastRecoveryPlan = returning && application.plans.findLast(plan =>
      plan.adaptation?.painRecovery?.[exercise]?.returning &&
      plan.adaptation.painRecovery[exercise].startWeek === painRecovery[exercise].startWeek &&
      plan.days.some(day => day.tasks.some(task => task.exercise === exercise)));
    const lastRecoveryTasks = lastRecoveryPlan ? lastRecoveryPlan.days.flatMap(day => day.tasks).filter(task => task.exercise === exercise) : [];
    const recent = history.filter(row => row.exercise === exercise && row.week === report.week - 1 && row.weekType === "work");
    const recentProfile = recentRows.filter(row => row.exercise === exercise && row.weekType === "work");
    const hard = recentProfile.some(row => row.status === "partial" || Math.max(row.rpe ?? 0, row.sessionRPE ?? 0) >= 9);
    const unknown = recentProfile.some(row => row.status === "unknown" || row.status === "skipped" ||
      !Number.isInteger(row.rpe));
    const incomplete = !weekFinished || unknown || hard;
    const movementHistory = incomplete ? history.map(row => row.exercise === exercise && row.week === report.week - 1
      ? { ...row, rpe: (row.rpe ?? row.sessionRPE) >= 9 ? row.rpe ?? row.sessionRPE : undefined } : row) : history;
    const movement = roles.filter(role => role !== "strength" || !bands.includes(exercise)).map(role => {
      const variant = exercise === "pulls" ? role === "strength" ? "strict" : report.technique : "bodyweight";
      const maximum = exercise === "pulls" && variant === "strict" && report.technique !== "strict"
        ? report.strictPulls : report.maxima[exercise];
      const strict = exercise === "pulls" && variant === "strict" && report.technique !== "strict";
      const previousMaximum = strict ? previous?.adaptation?.strictMaximum : previous?.maxima?.[exercise];
      const verifiedAfter = strict ? Math.max(-1, ...application.manualMaxima.filter(entry => entry.key === "pulls").map(entry => entry.week)) : latestVerified(exercise);
      const matchedHistory = movementHistory.filter(row => row.exercise === exercise && row.variant === variant && row.role === role);
      const lastZero = matchedHistory.findLast(row => row.actualTotal === 0 && row.status !== "skipped");
      const lastPositive = matchedHistory.findLast(row => row.actualTotal > 0);
      const verifiedReturn = lastZero && lastZero.week < verifiedAfter && (!lastPositive || lastPositive.week <= lastZero.week);
      const recalibrate = !hard && !paused && !returning && !deload &&
        (previousMaximum !== undefined && previousMaximum !== maximum || verifiedReturn);
      const task = prescribeSimpleTask({ exercise, variant, role, maximum, week: report.week,
        history: movementHistory, deload, painCleared: cleared[exercise] === true,
        goal: application.settings.goals[exercise], recalibrate, verifiedAfter: strict && previousMaximum !== undefined && previousMaximum !== maximum ? report.week : verifiedAfter });
      if (returning && task.status === "planned") {
        const previousRecoveryTask = lastRecoveryTasks.find(item => item.taskId === `adaptive_${role}_${exercise}`);
        const setLimit = Math.floor(maximum * .4);
        const targets = task.setTargets.map((amount, position) => Math.min(amount, setLimit,
          previousRecoveryTask?.setTargets?.[position] ?? amount)).filter(amount => amount > 0);
        Object.assign(task, { setTargets: targets, total: sum(targets), targetRPE: 5,
          reason: "clearance-return", status: targets.length ? "planned" : "deferred" });
      }
      return task;
    });
    if (movement.some(task => task.reason === "no-repetitions-reassess")) reassess.push(exercise);
    const requested = sum(movement.map(task => task.total));
    const previousTasks = (previous?.days ?? []).flatMap(day => day.tasks).filter(task =>
      task.exercise === exercise && !task.test && !task.strengthBand && task.bandCode === "off");
    const previousPlanned = sum(previousTasks.map(task => task.target));
    const comparableWeek = weekFinished && !hard && !unknown && previous?.engine === engine && recent.length > 0 && recent.every(row =>
      row.status === "completed" && Number.isSafeInteger(row.actualTotal) && row.actualTotal >= 0 &&
      Number.isInteger(row.rpe) && !row.pain && !row.adjusted && row.phase !== "after" &&
      row.actualTotal <= (exercise === "pulls" && row.variant === "strict" && report.technique !== "strict"
        ? report.strictPulls : report.maxima[exercise]) * row.setTargets.length);
    const observed = comparableWeek ? sum(recent.map(row => row.actualTotal)) : 0;
    const priorReference = previous?.adaptation?.reference?.[exercise];
    const initial = previous?.engine ? priorReference ?? previousPlanned : requested;
    const verifiedNow = latestVerified(exercise) === report.week && report.week > 0;
    const changedMaximum = previous && previous.maxima[exercise] !== report.maxima[exercise];
    const changedStrict = exercise === "pulls" && previous?.adaptation?.strictMaximum !== undefined &&
      previous.adaptation.strictMaximum !== report.strictPulls;
    const recalibrating = !paused && !returning && !hard && !deload && (verifiedNow || changedMaximum || changedStrict ||
      movement.some(task => task.reason === "maximum-recalibration"));
    // A recorded exposure can correct a stale planned ceiling, but growth beyond
    // that exposure is bounded. Missing records never establish a zero capacity.
    let referenceValue = comparableWeek && observed > 0 ? Math.max(1, Math.floor(observed * 1.1 + 1e-8)) : initial;
    if (recalibrating) {
      const bound = initial > 0 ? Math.max(initial + 1, Math.floor(initial * 1.1 + 1e-8)) : Math.max(1, Math.floor(requested * .5));
      referenceValue = Math.max(referenceValue, Math.min(requested, bound));
    }
    reference[exercise] = Math.min(999999, Math.max(0, returning ? painRecovery[exercise].baseline : referenceValue));
    if (returning || paused) readiness[exercise] = .5;
    const customReps = sum(report.additional.filter(row => row.week === report.week - 1 &&
      row.exercise === exercise && row.bandCode === "off").map(row => row.repetitions));
    const factor = paused ? 0 : returning ? .5 : hard ? .8 : 1;
    const recoveryFactor = returning && hard ? .4 : factor;
    const returnBudget = Math.min(Math.floor(reference[exercise] * recoveryFactor),
      returning && lastRecoveryTasks.length ? sum(lastRecoveryTasks.map(task => task.target)) : Infinity);
    const ceiling = Math.max(0, Math.min(requested, returnBudget, (returning ? returnBudget : reference[exercise]) - customReps));
    weeklyCeiling[exercise] = ceiling;
    forecast[exercise] = 0;
    capSimpleTasks(movement, ceiling);
    if (returning) for (const task of movement) if (task.status === "planned") {
      task.reason = "clearance-return";
      task.targetRPE = 5;
    }
    tasks.push(...movement);
    if (bands.includes(exercise)) {
      bandReference[exercise] = exercise === "pushes" ? 30 : 36;
      const bandTask = simpleBandPrescription({ exercise, application, report,
        readiness: paused ? .5 : returning ? .5 : hard ? .8 : 1, allowProgress: !incomplete && !returning,
        deload, paused: paused || returning });
      if (bandTask.reason === "no-repetitions-reassess" && !reassess.includes(exercise)) reassess.push(exercise);
      tasks.push(bandTask);
    }
  }
  const calendar = createTraining(() => application).generateWeek(report.week, 1, "План по фактическим результатам", report.maxima);
  const slots = calendar.days.filter(day => day.role).sort((first, second) => first.date.localeCompare(second.date));
  const chosen = roles.length === 2 && slots.length === 3 ? [slots[0], slots[2]] : slots;
  for (const day of calendar.days) {
    day.tasks = [];
    day.role = null;
    day.kind = day.crossfit ? "crossfit" : day.index === 6 || day.index === 2 ? "rest" : "recovery";
  }
  for (const [position, role] of roles.entries()) {
    const day = chosen[position];
    if (!day) throw new Error("Missing calendar slot");
    const session = tasks.filter(task => task.role === role);
    for (const task of session) {
      task.date = day.date;
      if (day.date < asOf && task.status === "planned") Object.assign(task, { status: "deferred", reason: "expired-date", setTargets: [], total: 0 });
    }
    day.tasks = session.filter(task => task.status === "planned").map(makeTask);
    if (day.tasks.length) { day.role = role; day.kind = "training"; }
  }
  const calendarLimited = tasks.some(task => task.reason === "expired-date") && !calendar.days.some(day => day.tasks.length);
  const controlSlots = calendar.days.filter(day => !day.crossfit && day.date >= asOf);
  const eligibleControls = controlExercises.filter(exercise => !reassess.includes(exercise));
  const control = eligibleControls.length > 0 && controlSlots.length >= eligibleControls.length;
  if (control) {
    for (const day of calendar.days) {
      day.tasks = [];
      day.role = null;
      day.kind = day.crossfit ? "crossfit" : "rest";
    }
    for (const [position, exercise] of eligibleControls.entries()) {
      const day = controlSlots[position];
      const variant = exercise === "pulls" ? report.technique : "bodyweight";
      day.role = { pulls: "testPulls", pushes: "testPushes", squats: "testSquats" }[exercise];
      day.kind = "training";
      day.tasks = [{ taskId: `test_${exercise}`, exercise, variant, test: true, sets: 1, reps: 0, target: 0,
        bandCode: "off", strengthBand: false, tag: "Контроль",
        description: "После разминки и только при полном восстановлении. Один непрерывный подход без резинки; остановись при ухудшении техники или боли. Пропусти при усталости. Сохрани фактические повторения." }];
    }
    for (const exercise of exerciseKeys) {
      weeklyCeiling[exercise] = 0;
      reference[exercise] = previous?.adaptation?.reference?.[exercise] ?? reference[exercise];
    }
  }
  if (calendarLimited && !control) {
    for (const exercise of exerciseKeys) weeklyCeiling[exercise] = 0;
  }
  const plan = { ...calendar, engine, testWeek: control, deloadWeek: deload, crossfitFactor: 1,
    rationale: (control ? "Контрольные замеры вместо обычной нагрузки." : "Нагрузка по целям, текущим максимумам, профильным повторениям и RPE.") +
      (deload ? " " + deloadReasonLabel(assessment.reason) + "." : "") +
      (calendarLimited && !control ? " Все доступные профильные дни этой недели уже прошли; нагрузка не переносится на оставшиеся дни." : "") +
      (reassess.length ? " Есть движения без повторений: уточни проверенные максимумы или сопротивление резинки перед возвращением нагрузки." : "") +
      (Object.values(painRecovery).some(recovery => recovery.returning && recovery.baseline === 0) ? " Нет подтверждённого безболезненного объёма: возвращение нагрузки отложено, нужна отдельная оценка." : ""),
    adaptation: { revision: 22, strictMaximum: report.strictPulls, reference, weeklyCeiling, forecast, readiness, bandReference, cadenceGoals: {}, painClearance: clearance, ...(Object.keys(painRecovery).length ? { painRecovery } : {}) } };
  const candidate = structuredClone(application);
  candidate.plans.push(plan);
  candidate.viewWeek = plan.index;
  candidate.selectedDay = weekdayIndex(plan.startDate);
  candidate.step = 3;
  const validated = validateBackup(candidate);
  return { status: "preview", options: structuredClone({ ...options, simple: true }), signature: sourceSignature(application),
    asOf, report, calendarLimited: calendarLimited && !control, proposal: { roles, tasks: control ? [] : tasks, week: report.week, deload, control }, candidate: validated,
    plan: validated.plans.at(-1), deloadAssessment: assessment };
}
