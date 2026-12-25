import { initialApplication } from "./initial.mjs";
import { addDays, daysInfo, exerciseKeys, validISODate, weekdayIndex } from "./shared.mjs";

export const collections = ["profile", "plans", "results", "exercises", "maxima"];
export const backupLimit = 8_000_000;
const recordPayloadLimit = 192_000;
const encoder = new TextEncoder();

export function recordPayload(value) {
  const payload = JSON.stringify(value);
  if (encoder.encode(payload).length > recordPayloadLimit) invalid();
  return payload;
}

export function parseRecordPayload(payload) {
  if (typeof payload !== "string" || encoder.encode(payload).length > recordPayloadLimit) invalid();
  return JSON.parse(payload);
}
const dayKeyPattern = /^(0|[1-9][0-9]?)-([0-6])$/;
const safeId = /^[a-zA-Z0-9_-]{1,100}$/;
const bands = ["off", "light", "mediumLight", "mediumHeavy", "heavy", "medium", "extra"];
const roles = ["strength", "density", "long", "testPulls", "testPushes", "testSquats"];

function invalid() {
  throw new Error("Некорректные данные Endurance Lab");
}

function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value;
}

function integer(value, minimum, maximum) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) invalid();
  return value;
}

function number(value, minimum, maximum) {
  if (!Number.isFinite(value) || value < minimum || value > maximum) invalid();
  return value;
}

function text(value, maximum) {
  if (typeof value !== "string" || value.length > maximum) invalid();
  return value;
}

function flag(value) {
  if (typeof value !== "boolean") invalid();
  return value;
}

function choice(value, options) {
  if (!options.includes(value)) invalid();
  return value;
}

function date(value) {
  if (typeof value !== "string" || !validISODate(value)) invalid();
  return value;
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) invalid();
  return value;
}

function identifier(value) {
  if (typeof value !== "string" || !safeId.test(value) || Object.hasOwn(Object.prototype, value)) invalid();
  return value;
}

function array(value, limit, normalize) {
  if (!Array.isArray(value) || value.length > limit) invalid();
  return value.map(normalize);
}

function exerciseNumbers(source, minimum) {
  object(source);
  return Object.fromEntries(exerciseKeys.map(exercise => [exercise, integer(source[exercise], minimum, 9999)]));
}

function band(value) {
  const validated = choice(value, bands);
  if (validated === "medium") return "mediumLight";
  if (validated === "extra") return "heavy";
  return validated;
}

function weekDays(value) {
  return [...new Set(array(value, 7, item => integer(item, 0, 6)))].sort((first, second) => first - second);
}

function settings(value) {
  object(value);
  const defaults = initialApplication().settings;
  const sourceBands = value.bands === undefined ? defaults.bands : object(value.bands);
  const normalizedBands = { pushes: band(sourceBands.pushes ?? defaults.bands.pushes), squats: band(sourceBands.squats ?? defaults.bands.squats) };
  return {
    technique: choice(value.technique ?? defaults.technique, ["strict", "kipping", "butterfly"]),
    bandsEnabled: value.bandsEnabled === undefined ? Object.values(normalizedBands).some(level => level !== "off") : flag(value.bandsEnabled),
    bands: normalizedBands,
    bandOverrideWeek: integer(value.bandOverrideWeek ?? 0, 0, 64),
    crossfitDays: weekDays(value.crossfitDays ?? defaults.crossfitDays),
    startDate: date(value.startDate ?? defaults.startDate)
  };
}

function task(value) {
  object(value);
  const test = flag(value.test ?? false);
  const sets = integer(value.sets, 1, 100);
  const reps = integer(value.reps, test ? 0 : 1, 9999);
  const target = integer(value.target ?? (test ? 0 : sets * reps), 0, 99999);
  const setTargets = value.setTargets === undefined ? undefined : array(value.setTargets, 100, amount => integer(amount, 1, 9999));
  if (setTargets && (test || setTargets.length !== sets || setTargets[0] !== reps || setTargets.reduce((total, amount) => total + amount, 0) !== target)) invalid();
  const variant = value.variant === undefined ? undefined : choice(value.variant, value.exercise === "pulls" ? ["strict", "kipping", "butterfly", "assisted"] : ["bodyweight", "resisted"]);
  return {
    taskId: identifier(value.taskId),
    exercise: choice(value.exercise, exerciseKeys),
    sets, reps, test,
    target,
    ...(setTargets ? { setTargets } : {}),
    ...(variant !== undefined ? { variant } : {}),
    ...(value.restSeconds !== undefined ? { restSeconds: integer(value.restSeconds, 0, 3600) } : {}),
    ...(value.targetCadence !== undefined ? { targetCadence: integer(value.targetCadence, 1, 300) } : {}),
    description: text(value.description ?? "", 2500),
    tag: text(value.tag ?? "", 300),
    bandCode: band(value.bandCode ?? "off"),
    strengthBand: flag(value.strengthBand ?? false),
    targetRPE: value.targetRPE == null ? null : integer(value.targetRPE, 1, 10),
    rangeMax: value.rangeMax == null ? null : integer(value.rangeMax, 1, 9999)
  };
}

function adaptiveMetadata(value) {
  object(value);
  const movementMap = (source, normalize, required = true) => {
    object(source);
    if (Object.keys(source).some(exercise => !exerciseKeys.includes(exercise))) invalid();
    if (required && exerciseKeys.some(exercise => !Object.hasOwn(source, exercise))) invalid();
    return Object.fromEntries(Object.entries(source).map(([exercise, entry]) => [exercise, normalize(entry)]));
  };
  const reference = movementMap(value.reference, amount => integer(amount, 0, 999999));
  const weeklyCeiling = value.weeklyCeiling === undefined ? undefined : movementMap(value.weeklyCeiling, amount => integer(amount, 0, 999999));
  if (weeklyCeiling && exerciseKeys.some(exercise => weeklyCeiling[exercise] > reference[exercise])) invalid();
  return {
    reference,
    ...(value.revision !== undefined ? { revision: integer(value.revision, 22, 22) } : {}),
    ...(value.strictMaximum !== undefined ? { strictMaximum: integer(value.strictMaximum, 0, 9999) } : {}),
    ...(weeklyCeiling !== undefined ? { weeklyCeiling } : {}),
    forecast: movementMap(value.forecast, amount => integer(amount, 0, 999999)),
    readiness: movementMap(value.readiness, amount => number(amount, .5, 1)),
    cadenceGoals: movementMap(value.cadenceGoals ?? {}, amount => integer(amount, 1, 300), false),
    bandReference: movementMap(value.bandReference ?? {}, amount => integer(amount, 0, 9999), false),
    ...(value.painRecovery !== undefined ? { painRecovery: movementMap(value.painRecovery, entry => {
      object(entry);
      return { startWeek: integer(entry.startWeek, 0, 63), baseline: integer(entry.baseline, 0, 999999), returning: flag(entry.returning) };
    }, false) } : {}),
    painClearance: movementMap(value.painClearance ?? {}, events => array(events, 3000, event => {
      object(event);
      return { key: text(event.key, 250), fingerprint: text(event.fingerprint, 32000) };
    }), false)
  };
}

function plan(value) {
  object(value);
  const index = integer(value.index, 0, 63);
  const startDate = date(value.startDate);
  const days = array(value.days, 7, (rawDay, offset) => {
    object(rawDay);
    const dayIndex = integer(rawDay.index, 0, 6);
    const dayDate = date(rawDay.date);
    if (dayDate !== addDays(startDate, offset) || weekdayIndex(dayDate) !== dayIndex) invalid();
    const tasks = array(rawDay.tasks, 30, task);
    if (new Set(tasks.map(item => item.taskId)).size !== tasks.length) invalid();
    return {
      ...daysInfo[dayIndex], index: dayIndex, date: dayDate,
      kind: choice(rawDay.kind, ["training", "recovery", "rest", "crossfit"]),
      role: rawDay.role == null ? null : choice(rawDay.role, roles),
      crossfit: flag(rawDay.crossfit ?? false), tasks
    };
  });
  if (days.length !== 7) invalid();
  const adaptation = value.engine !== undefined ? adaptiveMetadata(value.adaptation) : undefined;
  if (adaptation?.weeklyCeiling) {
    for (const exercise of exerciseKeys) {
      const tasks = days.flatMap(day => day.tasks).filter(item => item.exercise === exercise);
      if (tasks.some(item => item.test
        ? adaptation.revision !== 22 || value.testWeek !== true || item.bandCode !== "off" || item.strengthBand ||
          item.sets !== 1 || item.reps !== 0 || item.target !== 0 || !item.variant ||
          ["assisted", "resisted"].includes(item.variant)
        : value.testWeek === true || !item.setTargets || !item.variant)) invalid();
      const recovery = adaptation.painRecovery?.[exercise];
      if (recovery && (recovery.startWeek > index || !adaptation.painClearance?.[exercise]?.length ||
          recovery.returning && (adaptation.weeklyCeiling[exercise] > Math.floor(recovery.baseline / 2) ||
          tasks.some(item => item.test || item.targetRPE == null || item.targetRPE > 5 || item.strengthBand || item.bandCode !== "off")))) invalid();
      const scheduled = tasks.filter(item => item.variant !== "resisted" && item.variant !== "assisted")
        .reduce((total, item) => total + item.target, 0);
      if (scheduled > Math.max(0, adaptation.weeklyCeiling[exercise] - adaptation.forecast[exercise])) invalid();
    }
  }
  return {
    index, weekNumber: integer(value.weekNumber ?? index + 1, index + 1, index + 1), startDate,
    ...(value.engine !== undefined ? { engine: choice(value.engine, ["adaptive-v2"]), adaptation } : {}),
    maxima: exerciseNumbers(value.maxima, 1),
    adjustment: number(value.adjustment, 0.1, 5),
    rationale: text(value.rationale ?? "", 2500),
    testWeek: flag(value.testWeek ?? false), deloadWeek: flag(value.deloadWeek ?? false),
    crossfitDays: weekDays(value.crossfitDays ?? []),
    crossfitFactor: number(value.crossfitFactor ?? 1, 0.1, 1), days
  };
}

function taskValues(source, normalize) {
  const entries = Object.entries(object(source));
  if (entries.length > 30) invalid();
  return Object.fromEntries(entries.map(([name, value]) => [identifier(name), normalize(value)]));
}

function taskFeedback(value) {
  object(value);
  const clean = {};
  if (value.actualSets !== undefined) {
    clean.actualSets = array(value.actualSets, 100, amount => integer(amount, 0, 9999));
    if (!clean.actualSets.length || clean.actualSets.reduce((total, amount) => total + amount, 0) > 99999) invalid();
  }
  if (value.dayPrescription !== undefined) {
    const prescription = object(value.dayPrescription);
    const phase = choice(prescription.phase, ["before", "after", "pause"]);
    const setTargets = array(prescription.setTargets, 100, amount => integer(amount, 1, 9999));
    const reason = choice(prescription.reason, ["hold", "reduced", "budget", "pain", "high-effort"]);
    if ((phase === "pause") !== !setTargets.length || (phase === "pause" ? !["budget", "pain", "high-effort"].includes(reason) : !["hold", "reduced"].includes(reason))) invalid();
    clean.dayPrescription = { phase, setTargets, reason };
  }
  if (value.restSeconds !== undefined) clean.restSeconds = integer(value.restSeconds, 0, 3600);
  if (value.activeSeconds !== undefined) clean.activeSeconds = integer(value.activeSeconds, 1, 86400);
  if (value.uninterrupted !== undefined) clean.uninterrupted = flag(value.uninterrupted);
  if (value.pain !== undefined) clean.pain = flag(value.pain);
  if (!Object.keys(clean).length) invalid();
  return clean;
}

function crossfitFeedback(value) {
  object(value);
  const completed = flag(value.completed);
  if (!completed) return { completed };
  const clean = { completed, rpe: integer(value.rpe, 1, 10) };
  if (value.minutes !== undefined) clean.minutes = integer(value.minutes, 1, 300);
  if (value.pain !== undefined) clean.pain = flag(value.pain);
  if (value.movements !== undefined) {
    const movements = Object.entries(object(value.movements));
    if (movements.some(([exercise]) => !exerciseKeys.includes(exercise))) invalid();
    clean.movements = Object.fromEntries(movements.map(([exercise, raw]) => {
      object(raw);
      const movement = {};
      if (raw.repetitions !== undefined) movement.repetitions = integer(raw.repetitions, 0, 99999);
      if (raw.effort !== undefined) movement.effort = integer(raw.effort, 0, 10);
      if (raw.pain !== undefined) movement.pain = flag(raw.pain);
      if (!Object.keys(movement).length) invalid();
      return [exercise, movement];
    }));
  }
  return clean;
}

const painOnly = feedback => feedback.pain === true && Object.keys(feedback).length === 1;

function result(value) {
  object(value);
  const clean = { saved: flag(value.saved) };
  if (value.checks !== undefined) clean.checks = taskValues(value.checks, flag);
  if (value.actual !== undefined) clean.actual = taskValues(value.actual, amount => integer(amount, 0, 99999));
  if (value.taskExertions !== undefined) clean.taskExertions = taskValues(value.taskExertions, amount => integer(amount, 1, 10));
  if (value.taskFeedback !== undefined) {
    clean.taskFeedback = taskValues(value.taskFeedback, taskFeedback);
    for (const [taskId, feedback] of Object.entries(clean.taskFeedback)) {
      if (!clean.saved || !painOnly(feedback) && (clean.checks?.[taskId] !== true || !Number.isInteger(clean.actual?.[taskId]))) invalid();
      if (feedback.actualSets && feedback.actualSets.reduce((total, amount) => total + amount, 0) !== clean.actual[taskId]) invalid();
    }
  }
  if (value.crossfit !== undefined) clean.crossfit = crossfitFeedback(value.crossfit);
  if (value.exertion !== undefined) clean.exertion = integer(value.exertion, 1, 10);
  if (value.pain !== undefined) clean.pain = flag(value.pain);
  if (value.notes !== undefined) clean.notes = text(value.notes, 1000);
  if (value.updatedAt !== undefined) clean.updatedAt = timestamp(value.updatedAt);
  return clean;
}

function customExercise(value) {
  object(value);
  return {
    id: identifier(value.id), exercise: choice(value.exercise, [...exerciseKeys, "other"]),
    label: text(value.label, 70), sets: integer(value.sets, 1, 30), reps: integer(value.reps, 1, 2000),
    bandCode: band(value.bandCode), exertion: integer(value.exertion, 5, 10), pain: flag(value.pain),
    createdAt: timestamp(value.createdAt)
  };
}

function maximum(value) {
  object(value);
  return { week: integer(value.week, 0, 64), key: choice(value.key, exerciseKeys), amount: integer(value.amount, 1, 9999), date: timestamp(value.date) };
}

function checkedDayKey(value, weeks = 64) {
  const match = dayKeyPattern.exec(value);
  if (!match || Number(match[1]) >= weeks) invalid();
  return value;
}

export function validateRecord(name, value) {
  const [collection, documentId, extra] = name.split("/");
  if (!documentId || extra !== undefined) invalid();
  if (collection === "profile") {
    if (documentId === "goals") return exerciseNumbers(value, 1);
    if (documentId === "settings") return settings(value);
    if (documentId === "baseline") {
      object(value);
      return { values: exerciseNumbers(value.values, 0), strictPulls: integer(value.strictPulls, 0, 9999) };
    }
  }
  if (collection === "plans") {
    const clean = plan(value);
    if (String(clean.index) !== documentId) invalid();
    return clean;
  }
  if (collection === "results") {
    checkedDayKey(documentId);
    return result(value);
  }
  if (collection === "exercises") {
    const offset = documentId.indexOf("_");
    checkedDayKey(documentId.slice(0, offset));
    const clean = customExercise(value);
    if (offset < 0 || clean.id !== documentId.slice(offset + 1)) invalid();
    return clean;
  }
  if (collection === "maxima") {
    const clean = maximum(value);
    if (documentId !== `${clean.week}-${clean.key}`) invalid();
    return clean;
  }
  invalid();
}

export function viewOf(application) {
  return { step: application.step, viewWeek: application.viewWeek, selectedDay: application.selectedDay };
}

export function exportRecords(application) {
  const { goals, ...configuration } = application.settings;
  const records = {
    "profile/goals": goals,
    "profile/settings": configuration,
    "profile/baseline": { values: application.baseline, strictPulls: application.strictPulls }
  };
  for (const entry of application.plans) records[`plans/${entry.index}`] = entry;
  for (const [dayKey, entry] of Object.entries(application.logs)) records[`results/${dayKey}`] = entry;
  for (const [dayKey, entries] of Object.entries(application.customSessions)) {
    for (const entry of entries) records[`exercises/${dayKey}_${entry.id}`] = entry;
  }
  for (const entry of application.manualMaxima) records[`maxima/${entry.week}-${entry.key}`] = entry;
  return records;
}

export function fromRecords(records, view = null) {
  const application = initialApplication();
  application.settings = { ...application.settings, ...records["profile/settings"], goals: records["profile/goals"] ?? application.settings.goals };
  application.baseline = records["profile/baseline"]?.values ?? application.baseline;
  application.strictPulls = records["profile/baseline"]?.strictPulls ?? 0;
  for (const [name, entry] of Object.entries(records)) {
    const [collection, documentId] = name.split("/");
    if (collection === "plans") application.plans[entry.index] = entry;
    if (collection === "results") application.logs[documentId] = entry;
    if (collection === "exercises") (application.customSessions[documentId.split("_", 1)[0]] ??= []).push(entry);
    if (collection === "maxima") application.manualMaxima.push(entry);
  }
  for (const entries of Object.values(application.customSessions)) {
    entries.sort((first, second) => first.createdAt.localeCompare(second.createdAt) || first.id.localeCompare(second.id));
  }
  application.manualMaxima.sort((first, second) => first.week - second.week || exerciseKeys.indexOf(first.key) - exerciseKeys.indexOf(second.key));
  validateRelationships(application);
  application.step = view?.step ?? (application.plans.length ? 3 : 0);
  if (application.step === 3 && !application.plans.length) application.step = 0;
  application.viewWeek = Math.min(view?.viewWeek ?? Math.max(0, application.plans.length - 1), Math.max(0, application.plans.length - 1));
  application.selectedDay = view?.selectedDay ?? application.plans[application.viewWeek]?.days[0].index ?? 1;
  return application;
}

function validateRelationships(application) {
  const weeks = application.plans.length;
  for (let index = 0; index < weeks; index++) {
    if (!application.plans[index] || application.plans[index].startDate !== addDays(application.settings.startDate, index * 7)) invalid();
  }
  for (const [name, entry] of Object.entries(application.logs)) {
    checkedDayKey(name, weeks);
    const [weekIndex, dayIndex] = name.split("-").map(Number);
    const dayInfo = application.plans[weekIndex].days.find(item => item.index === dayIndex);
    if (entry.crossfit && !dayInfo.crossfit) invalid();
    const taskIds = new Set(dayInfo.tasks.map(item => item.taskId));
    for (const values of [entry.checks, entry.actual, entry.taskExertions, entry.taskFeedback]) {
      if (values && !Object.keys(values).every(taskId => taskIds.has(taskId))) invalid();
    }
    for (const task of dayInfo.tasks) {
      const feedback = entry.taskFeedback?.[task.taskId];
      if (feedback && (!entry.saved || !painOnly(feedback) && (entry.checks?.[task.taskId] !== true || !Number.isInteger(entry.actual?.[task.taskId])))) invalid();
      const prescription = feedback?.dayPrescription;
      if (prescription) {
        const original = task.setTargets ?? Array.from({ length: task.sets }, () => task.reps);
        const targets = prescription.setTargets;
        if (application.plans[weekIndex].engine !== "adaptive-v2" || !dayInfo.crossfit || task.test ||
            task.strengthBand || task.bandCode !== "off" || ["assisted", "resisted"].includes(task.variant) ||
            targets.length > original.length || targets.some((amount, position) => amount > original[position]) ||
            (prescription.phase === "after" && entry.crossfit?.completed !== true && entry.crossfit?.completed !== false) ||
            (prescription.phase === "pause" && (entry.actual[task.taskId] !== 0 || feedback.actualSets))) invalid();
        const unchanged = targets.length === original.length && targets.every((amount, position) => amount === original[position]);
        if (prescription.phase !== "pause" && (prescription.reason === "hold") !== unchanged) invalid();
      }
      if (feedback?.actualSets && (feedback.actualSets.length !== (prescription?.setTargets.length ?? task.sets) || feedback.actualSets.reduce((total, amount) => total + amount, 0) !== entry.actual[task.taskId])) invalid();
    }
  }
  for (const name of Object.keys(application.customSessions)) checkedDayKey(name, weeks);
  if (application.manualMaxima.some(entry => entry.week > weeks)) invalid();
}

export function backupForExport(application) {
  return { ...application, version: 3 };
}

export function validateBackup(source) {
  object(source);
  if (![1, 2, 3].includes(source.version)) invalid();
  const configuration = settings(source.settings);
  const application = {
    version: 1,
    settings: { ...configuration, goals: exerciseNumbers(source.settings.goals, 1) },
    baseline: exerciseNumbers(source.baseline, 0),
    strictPulls: integer(source.strictPulls ?? 0, 0, 9999),
    plans: array(source.plans, 64, (entry, index) => validateRecord(`plans/${index}`, entry)),
    logs: Object.fromEntries(Object.entries(object(source.logs)).map(([name, entry]) => [checkedDayKey(name), result(entry)])),
    customSessions: Object.fromEntries(Object.entries(object(source.customSessions ?? {})).map(([name, entries]) => {
      const normalized = array(entries, 10000, customExercise);
      if (new Set(normalized.map(entry => entry.id)).size !== normalized.length) invalid();
      return [checkedDayKey(name), normalized];
    })),
    manualMaxima: array(source.manualMaxima ?? [], 195, maximum),
    step: integer(source.step ?? 0, 0, 3),
    viewWeek: integer(source.viewWeek ?? 0, 0, 63),
    selectedDay: integer(source.selectedDay ?? 1, 0, 6)
  };
  if (new Set(application.manualMaxima.map(entry => `${entry.week}-${entry.key}`)).size !== application.manualMaxima.length) invalid();
  for (const week of application.plans) recordPayload(week);
  const normalized = fromRecords(exportRecords(application), viewOf(application));
  if (encoder.encode(JSON.stringify(normalized)).length > backupLimit) invalid();
  return normalized;
}

function comparable(value) {
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(property => [property, comparable(value[property])]));
  }
  return value;
}

export function canonicalJSON(value) {
  return JSON.stringify(comparable(value));
}

function recordEquals(name, first, second) {
  if (first === second) return true;
  if (first && second && name.startsWith("results/")) {
    const { updatedAt: firstTime, ...firstResult } = first;
    const { updatedAt: secondTime, ...secondResult } = second;
    return canonicalJSON(firstResult) === canonicalJSON(secondResult);
  }
  return canonicalJSON(first) === canonicalJSON(second);
}

export function difference(base, next) {
  const names = new Set([...Object.keys(base), ...Object.keys(next)]);
  return Object.fromEntries([...names].filter(name => !recordEquals(name, base[name], next[name])).map(name => [name, next[name] ?? null]));
}

export function applyChanges(records, changes) {
  const updated = { ...records };
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete updated[name];
    else updated[name] = value;
  }
  return updated;
}

export function threeWay(base, local, remote) {
  const localChanges = difference(base, local);
  const remoteChanges = difference(base, remote);
  const conflicts = Object.keys(localChanges).filter(name => Object.hasOwn(remoteChanges, name) && !recordEquals(name, localChanges[name], remoteChanges[name]));
  const distinct = Object.fromEntries(Object.entries(localChanges).filter(([name, value]) => !recordEquals(name, value, remote[name] ?? null)));
  const merged = applyChanges(remote, distinct);
  return { merged, conflicts, localChanges, remoteChanges };
}
