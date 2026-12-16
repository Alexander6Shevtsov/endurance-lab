import { canonicalJSON, exportRecords, validateBackup } from "./app-data.mjs";
import { inspectTrainingHistory } from "./adaptive-history.mjs";
import { prescribeWeek } from "./adaptive-training.mjs";
import { assessWorkload } from "./adaptive-workload.mjs";
import { assessDeload, deloadReasonLabel, estimateWeeklyVolume } from "./adaptive-weekly-volume.mjs";
import { createTraining } from "./training.mjs";
import { exerciseKeys, validISODate, weekdayIndex } from "./shared.mjs";

const engine = "adaptive-v2";
const labels = { strength: "Силовая выносливость", density: "Плотность", long: "Непрерывный подход" };
const techniques = { strict: "Строгие", kipping: "Kipping", butterfly: "Butterfly", bodyweight: "Собственный вес", resisted: "С резинкой" };
const reasonLabels = {
  "pain-review": "Боль: движение приостановлено", "maximum-unknown-or-too-low": "Уточни максимум",
  "weekly-volume-cap": "Лимит недельного объёма", "initial-calibration": "Калибровка по максимуму",
  "two-easy-exposures": "Два лёгких выполнения", "reduced-readiness": "Снижение: восстановление или недостаток подтверждённых данных",
  "underperformance-or-high-effort": "Высокое усилие или недобор", "hold": "Закрепление нагрузки", "hold-after-adjustment": "Облегчённое задание выполнено: базовый объём сохранён",
  "deload": "Разгрузка", "deload-with-fatigue": "Разгрузка и усталость",
  "skip-no-progression": "После пропуска", "return-after-gap": "Возвращение после перерыва",
  "no-repetitions-reassess": "Требуется калибровка", "band-calibration": "Отдельная калибровка резинки",
  "band-hold": "Закрепление нагрузки с резинкой", "band-progress": "Прогрессия на том же сопротивлении",
  "band-recovery": "Облегчение работы с резинкой", "band-deferred": "Нет подтверждённого бюджета резинки",
  "expired-date": "Дата уже прошла", "clearance-return": "Возвращение после боли"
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
