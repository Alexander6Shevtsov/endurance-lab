import { canonicalJSON, exportRecords, validateBackup } from "./app-data.mjs";
import { inspectTrainingHistory } from "./adaptive-history.mjs";
import { prescribeTask } from "./adaptive-training.mjs";
import { assessWorkload } from "./adaptive-workload.mjs";
import { exerciseKeys, validISODate } from "./shared.mjs";

const workRoles = ["strength", "density", "long"];
const labels = { strength: "Силовая выносливость", density: "Плотность", long: "Непрерывный подход" };

function integerVolume(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 999999;
}

function sourceSignature(application) {
  return canonicalJSON(exportRecords(application));
}

function protectedDay(application, week, day, asOf) {
  const key = `${week}-${day.index}`;
  return day.date <= asOf || Object.hasOwn(application.logs, key) ||
    Boolean(application.customSessions[key]?.length);
}

function supportedTask(task) {
  return !task.test && !task.strengthBand && task.bandCode === "off" &&
    task.variant !== "assisted" && task.variant !== "resisted" &&
    !task.description.includes("ассистированную");
}

function knownActual(task, log) {
  const count = log?.actual?.[task.taskId];
  if (log?.saved && log.checks?.[task.taskId] === true && integerVolume(count)) return count;
  if (log?.saved && log.checks?.[task.taskId] === false && count === 0) return 0;
  return null;
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function limitTargets(targets, budget) {
  const amount = Math.min(sum(targets), budget);
  if (!amount) return [];
  const count = Math.min(targets.length, amount);
  const quotient = Math.floor(amount / count);
  const remainder = amount % count;
  return Array.from({ length: count }, (_, position) => quotient + Number(position < remainder));
}

const variantRecoveryDescription = variant => variant === "strict" ? "Строгая техника." : variant === "kipping" ? "Kipping." : variant === "butterfly" ? "Butterfly." : "Без резинок.";

function materializeTask(original, prescription, targets) {
  const variant = prescription.variant;
  const technique = variant === "strict" ? "Строгая техника." : variant === "kipping" ? "Kipping." : variant === "butterfly" ? "Butterfly." : "Без резинок.";
  const continuous = prescription.role === "long" ? " Один непрерывный подход, без отказа." : " Полная амплитуда, без отказа.";
  return {
    ...original, sets: targets.length, reps: targets[0], target: sum(targets), setTargets: targets,
    variant, test: false, strengthBand: false, bandCode: "off", rangeMax: null,
    targetRPE: prescription.targetRPE, tag: labels[prescription.role],
    description: `${technique}${continuous} Целевой RPE ${prescription.targetRPE}.`,
    ...(prescription.restSeconds == null ? {} : { restSeconds: prescription.restSeconds }),
    ...(prescription.targetCadence == null ? {} : { targetCadence: prescription.targetCadence })
  };
}

export function previewRemainingWeek(source, options = {}) {
  const application = validateBackup(source);
  const { asOf, confirmedReferenceVolume = {}, remainingExternalVolume = {}, readiness = {}, cadenceGoals = {} } = options;
  if (!validISODate(asOf)) throw new RangeError("Invalid local date");
  const plan = application.plans.at(-1);
  if (!plan || plan.testWeek) return { status: "unavailable", reason: "no-work-week" };
  const future = plan.days.filter(day => !protectedDay(application, plan.index, day, asOf));
  const locked = plan.days.filter(day => !future.includes(day));
  if (!future.some(day => day.tasks.length)) return { status: "unavailable", reason: "no-future-tasks" };
  const missing = exerciseKeys.filter(exercise => !Object.hasOwn(confirmedReferenceVolume, exercise) ||
    !Object.hasOwn(remainingExternalVolume, exercise) || !Object.hasOwn(readiness, exercise));
  if (missing.length) return { status: "needs-calibration", missing };
  for (const exercise of exerciseKeys) {
    if (!integerVolume(confirmedReferenceVolume[exercise]) || !integerVolume(remainingExternalVolume[exercise]) ||
        !Number.isFinite(readiness[exercise]) || readiness[exercise] < .5 || readiness[exercise] > 1) throw new RangeError("Invalid workload calibration");
  }
  const previous = inspectTrainingHistory(application, { week: plan.index });
  const all = inspectTrainingHistory(application);
  const lockedIndices = new Set(locked.map(day => day.index));
  const currentHistory = all.history.filter(row => row.week === plan.index && lockedIndices.has(row.day));
  const currentCrossfit = all.crossfit.filter(row => row.week === plan.index && lockedIndices.has(row.day));
  const currentAdditional = all.additional.filter(row => row.week === plan.index && lockedIndices.has(row.day));
  const workload = assessWorkload({ week: plan.index + 1, history: currentHistory,
    crossfit: currentCrossfit, additional: currentAdditional, recovery: readiness });
  const planned = structuredClone(plan);
  const summaries = {};
  const changes = [];
  for (const exercise of exerciseKeys) {
    const lockedTasks = locked.flatMap(day => day.tasks.filter(task => task.exercise === exercise).map(task => ({ day, task })));
    const upcoming = future.flatMap(day => day.tasks.filter(task => task.exercise === exercise).map(task => ({ day, task })));
    const uncertain = [];
    let spent = 0;
    for (const { day, task } of lockedTasks) {
      if (plan.engine === "adaptive-v2" && !supportedTask(task)) continue;
      const actual = knownActual(task, application.logs[`${plan.index}-${day.index}`]);
      if (actual === null) uncertain.push(day.date);
      spent += actual ?? Math.max(task.target, application.logs[`${plan.index}-${day.index}`]?.actual?.[task.taskId] ?? 0);
    }
    const additional = currentAdditional.filter(row => row.exercise === exercise && row.bandCode === "off");
    spent += sum(additional.map(row => row.repetitions));
    spent += workload.movements[exercise].additionalCrossfitReps;
    const external = remainingExternalVolume[exercise];
    const reference = confirmedReferenceVolume[exercise];
    const legacyCeiling = reference ? Math.max(reference + 1, Math.floor(reference * 1.10 + 1e-8)) : 0;
    const ceiling = plan.adaptation?.weeklyCeiling ? Math.min(reference, plan.adaptation.weeklyCeiling[exercise]) : legacyCeiling;
    let budget = Math.max(0, ceiling - spent - external);
    const pain = all.painMovements.includes(exercise) && (plan.adaptation?.revision === 22 && !plan.adaptation.painRecovery?.[exercise] || canonicalJSON(all.painEvents[exercise]) !== canonicalJSON(plan.adaptation?.painClearance?.[exercise] ?? []));
    const incompatible = [...lockedTasks, ...upcoming].some(({ task }) => !supportedTask(task)) ||
      currentAdditional.some(row => row.exercise === exercise && row.bandCode !== "off");
    const unknownCurrent = uncertain.length > 0 || workload.movements[exercise].unknownVolume ||
      workload.movements[exercise].unknownEffort || workload.movements[exercise].unknownExtra;
    const currentHard = currentHistory.some(row => row.exercise === exercise && (row.status === "partial" || row.rpe >= 9));
    const effectiveReadiness = Math.min(workload.movements[exercise].readiness, currentHard ? .9 : 1);
    const candidates = [];
    for (const { day, task } of upcoming) {
      if (pain) {
        candidates.push({ day, task, prescription: null, reason: "pain-review", targets: [] });
        continue;
      }
      if ((plan.engine === "adaptive-v2" ? !supportedTask(task) : incompatible) || !workRoles.includes(day.role)) {
        candidates.push({ day, task, preserve: true, reason: "incompatible-workload", targets: [] });
        continue;
      }
      const variant = exercise === "pulls" ? (day.role === "strength" ? "strict" : application.settings.technique) : "bodyweight";
      if (task.variant && task.variant !== variant) {
        candidates.push({ day, task, preserve: true, reason: "variant-review", targets: [] });
        continue;
      }
      const maximum = exercise === "pulls" && variant === "strict" && application.settings.technique !== "strict"
        ? all.strictPulls : all.maxima[exercise];
      const prescription = prescribeTask({ exercise, variant, role: day.role, maximum, week: plan.index,
        history: previous.adaptationHistory, readiness: effectiveReadiness, painCleared: !pain,
        allowProgress: !unknownCurrent && !currentHard && workload.movements[exercise].allowProgress,
        deload: plan.deloadWeek, cadenceGoal: day.role === "long" ? cadenceGoals[exercise] : undefined });
      // Replanning inside an already created week is deliberately reduction/hold only.
      const targets = limitTargets(prescription.setTargets, Math.min(task.target, prescription.total));
      candidates.push({ day, task, prescription, reason: prescription.reason, targets });
    }
    const preserved = candidates.filter(entry => entry.preserve);
    const preservedBodyweight = preserved.filter(entry => plan.engine !== "adaptive-v2" || supportedTask(entry.task));
    budget = Math.max(0, budget - sum(preservedBodyweight.map(entry => entry.task.target)));
    const adjustable = candidates.filter(entry => !entry.preserve);
    const requested = sum(adjustable.map(entry => sum(entry.targets)));
    const allocation = adjustable.map((entry, position) => {
      const share = requested > budget ? sum(entry.targets) * budget / requested : sum(entry.targets);
      return { position, amount: Math.floor(share), remainder: share - Math.floor(share) };
    });
    let remainder = Math.min(requested, budget) - sum(allocation.map(entry => entry.amount));
    for (const entry of [...allocation].sort((first, second) => second.remainder - first.remainder || first.position - second.position)) {
      if (remainder <= 0) break;
      entry.amount++;
      remainder--;
    }
    let scheduled = sum(preservedBodyweight.map(entry => entry.task.target));
    const preservedResistance = sum(preserved.filter(entry => !supportedTask(entry.task)).map(entry => entry.task.target));
    for (const [position, entry] of adjustable.entries()) {
      const day = planned.days.find(item => item.index === entry.day.index);
      const taskPosition = day.tasks.findIndex(item => item.taskId === entry.task.taskId);
      const targets = limitTargets(entry.targets, allocation[position].amount);
      // Do not increase any individual set, shorten rest or raise cadence during a midweek revision.
      const originalTargets = entry.task.setTargets ?? Array.from({ length: entry.task.sets }, () => entry.task.reps);
      const bounded = targets.slice(0, originalTargets.length).map((value, index) => Math.min(value, originalTargets[index]));
      let replacement = null;
      if (bounded.length && entry.prescription) {
        replacement = materializeTask(entry.task, entry.prescription, bounded);
        if (replacement.restSeconds !== undefined) replacement.restSeconds = Math.max(entry.task.restSeconds ?? 180, replacement.restSeconds);
        if (entry.task.targetRPE != null) replacement.targetRPE = Math.min(entry.task.targetRPE, replacement.targetRPE);
        if (plan.adaptation?.painRecovery?.[exercise]?.returning) {
          replacement.targetRPE = Math.min(5, replacement.targetRPE);
          replacement.description = `${variantRecoveryDescription(replacement.variant)} Без отказа, целевой RPE ${replacement.targetRPE}. Возвращение после боли: остановись при симптомах, не увеличивай нагрузку.`;
        }
        if (entry.task.targetCadence === undefined) delete replacement.targetCadence;
        else if (replacement.targetCadence !== undefined) replacement.targetCadence = Math.min(entry.task.targetCadence, replacement.targetCadence);
      }
      if (replacement) day.tasks[taskPosition] = replacement;
      else day.tasks.splice(taskPosition, 1);
      const after = replacement?.target ?? 0;
      scheduled += after;
      if (canonicalJSON(entry.task) !== canonicalJSON(replacement)) changes.push({
        date: day.date, day: day.index, exercise, taskId: entry.task.taskId, before: entry.task.target, after,
        reason: !after ? entry.reason === "pain-review" ? "pain-review" : "deferred" : after < entry.task.target ? "reduced" : "hold"
      });
    }
    summaries[exercise] = { reference, ceiling, spent, external, scheduled, uncertainDates: [...new Set(uncertain)],
      unknownCurrent, incompatible, preserved: preserved.length, preservedResistance, pain, overBudget: spent + external + scheduled > ceiling };
  }
  for (const day of planned.days) {
    if (lockedIndices.has(day.index)) continue;
    if (day.kind === "training" && !day.tasks.length) {
      day.kind = day.crossfit ? "crossfit" : "recovery";
      day.role = null;
    }
  }
  const result = structuredClone(application);
  result.plans[plan.index] = planned;
  const validated = validateBackup(result);
  return { status: changes.length ? "preview" : "unchanged", week: plan.index, asOf,
    options: structuredClone(options), signature: sourceSignature(application), changes, summaries,
    lockedDates: locked.map(day => day.date), candidate: validated };
}

export function applyRemainingWeek(source, preview, asOf) {
  const application = validateBackup(source);
  if (preview?.status !== "preview" || asOf !== preview.asOf || preview.signature !== sourceSignature(application)) {
    throw new Error("План или результаты изменились. Сформируй новый предпросмотр.");
  }
  const recomputed = previewRemainingWeek(application, preview.options);
  if (recomputed.status !== "preview" || canonicalJSON(recomputed.changes) !== canonicalJSON(preview.changes) ||
      canonicalJSON(recomputed.candidate.plans) !== canonicalJSON(preview.candidate?.plans)) {
    throw new Error("Предпросмотр больше не актуален.");
  }
  return recomputed.candidate;
}
