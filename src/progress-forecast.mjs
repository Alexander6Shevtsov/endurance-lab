import { validateBackup } from "./app-data.mjs";
import { exerciseKeys, validISODate } from "./shared.mjs";

export const forecastPolicy = Object.freeze({
  minimumMeasurements: 3, minimumSpanDays: 28, maximumAgeDays: 28,
  lookbackDays: 112, horizonWeeks: 12, checkpoints: Object.freeze([4, 8, 12])
});

function dayNumber(date) {
  return Date.parse(date + "T00:00:00Z") / 86400000;
}

function validAmount(amount) {
  return Number.isSafeInteger(amount) && amount >= 1 && amount <= 9999;
}

function quantile(values, fraction) {
  const position = (values.length - 1) * fraction;
  const lower = Math.floor(position);
  return values[lower] + (values[Math.ceil(position)] - values[lower]) * (position - lower);
}

export function projectMaximum(measurements, goal, asOf) {
  if (!validAmount(goal) || !validISODate(asOf)) throw new RangeError("Invalid forecast input");
  const unique = new Map();
  for (const entry of measurements) {
    if (!validISODate(entry.date) || entry.date > asOf || !validAmount(entry.amount)) continue;
    const existing = unique.get(entry.date);
    if (!existing || entry.amount < existing.amount) unique.set(entry.date, { date: entry.date, amount: entry.amount });
  }
  const history = [...unique.values()].sort((first, second) => first.date.localeCompare(second.date));
  const latest = history.at(-1) ?? null;
  const recent = history.filter(entry => dayNumber(asOf) - dayNumber(entry.date) <= forecastPolicy.lookbackDays);
  const result = { latest, observations: recent.length, goal, checkpoints: [], goalWindow: null };
  if (!latest) return { ...result, status: "insufficient" };
  if (dayNumber(asOf) - dayNumber(latest.date) > forecastPolicy.maximumAgeDays)
    return { ...result, status: "stale" };
  if (latest.amount >= goal) return { ...result, status: "reached" };
  if (recent.length < forecastPolicy.minimumMeasurements ||
      dayNumber(latest.date) - dayNumber(recent[0].date) < forecastPolicy.minimumSpanDays)
    return { ...result, status: "insufficient" };
  const slopes = [];
  for (const [position, first] of recent.entries()) {
    for (const second of recent.slice(position + 1)) {
      slopes.push((second.amount - first.amount) * 7 / (dayNumber(second.date) - dayNumber(first.date)));
    }
  }
  slopes.sort((first, second) => first - second);
  const lower = quantile(slopes, .25);
  const upper = quantile(slopes, .75);
  if (lower <= 0 || latest.amount <= recent.at(-2).amount) return { ...result, status: "no-positive-trend" };
  const checkpoints = forecastPolicy.checkpoints.map(weeks => ({
    weeks, low: Math.min(goal, Math.floor(latest.amount + lower * weeks)),
    high: Math.min(goal, Math.ceil(latest.amount + upper * weeks))
  }));
  const earliest = Math.max(1, Math.ceil((goal - latest.amount) / upper));
  const latestWeek = Math.ceil((goal - latest.amount) / lower);
  return { ...result, status: "scenario", checkpoints,
    goalWindow: latestWeek <= forecastPolicy.horizonWeeks ? { earliest, latest: latestWeek } : null };
}

export function inspectProgressForecast(source, asOf) {
  const application = validateBackup(source);
  if (!validISODate(asOf)) throw new RangeError("Invalid forecast date");
  const technique = application.settings.technique;
  const measurements = Object.fromEntries(exerciseKeys.map(exercise => [exercise, []]));
  for (const entry of application.manualMaxima) {
    measurements[entry.key].push({ date: entry.date.slice(0, 10), amount: entry.amount });
  }
  for (const plan of application.plans.filter(entry => entry.testWeek)) {
    for (const day of plan.days) {
      const log = application.logs[`${plan.index}-${day.index}`];
      if (!log?.saved || log.pain || day.date > asOf) continue;
      for (const task of day.tasks) {
        const feedback = log.taskFeedback?.[task.taskId];
        if (!task.test || task.bandCode !== "off" || task.strengthBand ||
            !log.checks?.[task.taskId] || feedback?.uninterrupted !== true || feedback.pain ||
            feedback.dayPrescription || !validAmount(log.actual?.[task.taskId])) continue;
        if (task.exercise === "pulls" && task.variant !== technique) continue;
        if (task.exercise !== "pulls" && task.variant !== undefined && task.variant !== "bodyweight") continue;
        measurements[task.exercise].push({ date: log.updatedAt?.slice(0, 10) ?? day.date, amount: log.actual[task.taskId] });
      }
    }
  }
  return { technique, strictPulls: technique === "strict" ? null : application.strictPulls,
    movements: Object.fromEntries(exerciseKeys.map(exercise => [exercise, {
      baseline: application.baseline[exercise],
      ...projectMaximum(measurements[exercise], application.settings.goals[exercise], asOf)
    }])) };
}

export const forecastStatusLabel = status => ({
  insufficient: "Недостаточно сопоставимых замеров",
  stale: "Последний замер устарел",
  reached: "Цель достигнута по последнему замеру",
  "no-positive-trend": "Устойчивого положительного тренда нет",
  scenario: "Условный сценарий при сохранении динамики"
}[status] ?? "Недостаточно данных");
