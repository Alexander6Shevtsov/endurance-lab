import { assessWorkload } from "./adaptive-workload.mjs";

export const weeklyVolumePolicy = Object.freeze({
  increase: 1.05, reserveIncrease: 1.10, moderate: .90, severe: .80, deload: .60,
  coverage: .90, easyRPE: 6, reserveRPE: 5, maxVolume: 999999
});

function rounded(volume, factor) {
  return Math.min(weeklyVolumePolicy.maxVolume, Math.floor(volume * factor + 1e-8));
}

function weekEvidence(report, exercise, week, technique) {
  const rows = report.history.filter(row => row.exercise === exercise && row.week === week);
  const comparable = rows.filter(row => row.variant === (exercise === "pulls" ? "strict" : "bodyweight"));
  const extras = report.additional.filter(row => row.week === week && (row.exercise === exercise || row.exercise === "other"));
  const sessions = report.crossfit.filter(row => row.week === week);
  const workload = assessWorkload({ week: week + 1, history: report.history, additional: report.additional, crossfit: report.crossfit }).movements[exercise];
  const known = comparable.length > 0 && rows.every(row => row.weekType === "work") &&
    rows.length === comparable.length && comparable.every(row => row.status === "completed" &&
      Number.isSafeInteger(row.actualTotal) && Number.isInteger(row.rpe) && row.rpe >= 1 && row.rpe <= 10) &&
    extras.length === 0 && !workload.unknownVolume && !workload.unknownEffort && !workload.unknownExtra &&
    (exercise !== "pulls" || technique === "strict" && workload.additionalCrossfitReps === 0);
  const total = comparable.reduce((sum, row) => sum + (row.actualTotal ?? 0), 0) + workload.additionalCrossfitReps;
  const peak = Math.max(0, ...comparable.map(row => row.rpe ?? 0), workload.localPeak);
  const easy = known && workload.allowProgress && comparable.every(row => !row.adjusted && row.phase !== "after" &&
    row.uninterrupted === true && !row.pain) && !sessions.some(row => row.completed === true &&
    (!Number.isInteger(row.rpe) || row.rpe >= 8));
  return { known, total, peak, easy, hard: rows.some(row => row.status === "partial" || row.rpe >= 9),
    readiness: workload.readiness };
}

export function estimateWeeklyVolume({ report, exercise, baseline, readiness = 1, automatic = true,
  weekFinished = false, deload = false, paused = false, returning = false }) {
  if (!Number.isSafeInteger(baseline) || baseline < 0 || baseline > weeklyVolumePolicy.maxVolume ||
      !Number.isFinite(readiness) || readiness < .5 || readiness > 1) throw new RangeError("Invalid weekly volume");
  const latest = report.week > 0 ? weekEvidence(report, exercise, report.week - 1, report.technique) : null;
  const previous = report.week > 1 ? weekEvidence(report, exercise, report.week - 2, report.technique) : null;
  const finish = (reference, ceiling, reason) => ({ reference, ceiling, reason, baseline });
  if (paused) return finish(baseline, 0, "pain");
  if (returning) return finish(baseline, rounded(baseline, .5), "return");
  const effectiveReadiness = Math.min(readiness, latest?.readiness ?? 1);
  const severe = effectiveReadiness <= .75;
  const moderate = effectiveReadiness < 1 || latest?.hard || (latest?.peak ?? 0) >= 8;
  const fatigueFactor = severe ? weeklyVolumePolicy.severe : moderate ? weeklyVolumePolicy.moderate : 1;
  if (deload) return finish(baseline, rounded(baseline, Math.min(weeklyVolumePolicy.deload, fatigueFactor)), "deload");
  if (fatigueFactor < 1) return finish(baseline, rounded(baseline, fatigueFactor), severe ? "severe-fatigue" : "moderate-fatigue");
  if (!automatic) return finish(baseline, baseline, "manual");
  if (!weekFinished || !latest?.known || !previous?.known || !baseline)
    return finish(baseline, baseline, "insufficient");
  if (!latest.easy || !previous.easy || latest.peak > weeklyVolumePolicy.easyRPE || previous.peak > weeklyVolumePolicy.easyRPE ||
      latest.total < baseline || previous.total < rounded(baseline, weeklyVolumePolicy.coverage))
    return finish(baseline, baseline, "hold");
  const reserve = latest.peak <= weeklyVolumePolicy.reserveRPE && previous.peak <= weeklyVolumePolicy.reserveRPE &&
    previous.total >= baseline;
  const reference = Math.max(baseline, Math.min(rounded(baseline, reserve ? weeklyVolumePolicy.reserveIncrease : weeklyVolumePolicy.increase),
    rounded(latest.total, weeklyVolumePolicy.reserveIncrease)));
  return finish(reference, reference, reference === baseline ? "hold" : reserve ? "reserve-increase" : "increase");
}

export const weeklyVolumeReason = reason => ({
  pain: "Боль: движение на паузе", return: "Осторожное возвращение", deload: "Разгрузка",
  "severe-fatigue": "Выраженная усталость", "moderate-fatigue": "Усталость или высокое усилие",
  manual: "Ручной лимит", insufficient: "Недостаточно сопоставимых завершённых недель",
  hold: "Закрепление объёма", "reserve-increase": "Две недели с выраженным запасом",
  increase: "Две сопоставимые лёгкие недели"
}[reason] ?? "Закрепление объёма");
