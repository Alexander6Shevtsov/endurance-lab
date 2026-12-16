import assert from "node:assert/strict";
import { test } from "node:test";
import { backupForExport, canonicalJSON, difference, exportRecords, fromRecords, threeWay, validateBackup, validateRecord } from "../src/app-data.mjs";
import { initialApplication } from "../src/initial.mjs";
import { createTraining } from "../src/training.mjs";

function program(weeks = 1) {
  const application = initialApplication();
  application.settings.startDate = "2026-03-02";
  application.baseline = { pulls: 18, pushes: 42, squats: 80 };
  const training = createTraining(() => application);
  for (let index = 0; index < weeks; index++) application.plans.push(training.generateWeek(index));
  return application;
}

test("Все 64 недели, разгрузка и контрольные максимумы проходят JSON-валидацию", () => {
  const application = program(64);
  application.step = 3;
  application.viewWeek = 63;
  assert.equal(application.plans.filter(item => item.testWeek).length, 8);
  assert.equal(application.plans.filter(item => item.deloadWeek).length, 8);
  assert.equal(application.plans[63].startDate, "2027-05-17");
  const restored = validateBackup(JSON.parse(JSON.stringify(application)));
  assert.equal(canonicalJSON(restored), canonicalJSON(application));
  assert.equal(Object.keys(exportRecords(application)).length, 67);
});

test("Старое сохранение получает недостающие настройки и допустимые названия резинок", () => {
  const legacy = program();
  delete legacy.customSessions;
  delete legacy.manualMaxima;
  delete legacy.settings.bandsEnabled;
  delete legacy.settings.crossfitDays;
  legacy.settings.bands.pushes = "medium";
  legacy.settings.bands.squats = "extra";
  const restored = validateBackup(legacy);
  assert.deepEqual(restored.settings.bands, { pushes: "mediumLight", squats: "heavy" });
  assert.equal(restored.plans.length, 1);
  assert.deepEqual(restored.customSessions, {});
  assert.deepEqual(restored.manualMaxima, []);
});

test("Вложенный JSON проверяет типы, даты и ссылки на существующие недели", () => {
  const backup = program();
  backup.plans[0].days[0].date = "2026-02-31";
  assert.throws(() => validateBackup(backup));
  const other = program();
  other.logs["63-1"] = { saved: true };
  assert.throws(() => validateBackup(other));
  assert.throws(() => validateRecord("results/0-1", { saved: true, notes: { text: "invalid" } }));
  assert.throws(() => validateRecord("results/0-1", JSON.parse('{"saved":true,"checks":{"__proto__":true}}')));
  assert.throws(() => validateRecord("plans/5", program().plans[0]));
});

test("Совпадающий результат с другим временем не создаёт дубликат", () => {
  const original = {
    "results/0-1": { saved: true, actual: { density_pulls: 20 }, updatedAt: "2026-03-03T20:00:00.000Z" }
  };
  const retry = {
    "results/0-1": { saved: true, actual: { density_pulls: 20 }, updatedAt: "2026-03-04T20:00:00.000Z" }
  };
  assert.deepEqual(difference(original, retry), {});
});

test("Удалённый результат не восстанавливается фоново при конфликте, другие дни объединяются", () => {
  const base = exportRecords(program());
  base["results/0-1"] = { saved: true, notes: "Старая отметка" };
  const local = { ...base, "results/0-1": { saved: true, notes: "Локальное исправление" } };
  const remote = { ...base, "results/0-3": { saved: true } };
  delete remote["results/0-1"];
  assert.deepEqual(threeWay(base, local, remote).conflicts, ["results/0-1"]);
  const merged = threeWay(base, { ...base, "results/0-2": { saved: true } }, remote);
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(Object.keys(fromRecords(merged.merged).logs).sort(), ["0-2", "0-3"]);
});

test("Импорт отклоняет несовместимые идентификаторы заданий и слишком крупный документ недели", () => {
  const unknownTask = program();
  unknownTask.logs["0-1"] = { saved: true, checks: { unexpected_task: true }, actual: { unexpected_task: 10 } };
  assert.throws(() => validateBackup(unknownTask));

  const oversizedWeek = program();
  const task = oversizedWeek.plans[0].days.flatMap(dayInfo => dayInfo.tasks)[0];
  for (const dayInfo of oversizedWeek.plans[0].days.filter(item => item.kind === "training")) {
    dayInfo.tasks = Array.from({ length: 30 }, (unusedSlot, taskIndex) => ({
      ...task, taskId: `test_task_${taskIndex}`, description: "Д".repeat(2400)
    }));
  }
  assert.throws(() => validateBackup(oversizedWeek));
});


test("Detailed feedback and unequal set targets survive JSON and Firestore record validation", () => {
  const application = program();
  const day = application.plans[0].days.find(entry => entry.role === "strength");
  const task = day.tasks[0];
  Object.assign(task, { sets: 3, reps: 6, target: 16, setTargets: [6, 5, 5], variant: "strict", restSeconds: 150 });
  const key = `0-${day.index}`;
  application.logs[key] = { saved: true, checks: { [task.taskId]: true }, actual: { [task.taskId]: 15 },
    taskExertions: { [task.taskId]: 3 }, exertion: 4, taskFeedback: { [task.taskId]: {
      actualSets: [6, 5, 4], restSeconds: 140, activeSeconds: 45, pain: false
    } } };
  const restored = validateBackup(JSON.parse(JSON.stringify(application)));
  const records = Object.fromEntries(Object.entries(exportRecords(restored)).map(([name, value]) => [name, validateRecord(name, value)]));
  assert.deepEqual(fromRecords(records).logs[key], application.logs[key]);
  assert.deepEqual(fromRecords(records).plans[0].days.find(entry => entry.index === day.index).tasks[0], task);
  const local = { ...records, [`results/${key}`]: { ...records[`results/${key}`], taskExertions: { [task.taskId]: 4 } } };
  const remote = { ...records, [`results/${key}`]: { ...records[`results/${key}`], notes: "remote" } };
  assert.deepEqual(threeWay(records, local, remote).conflicts, [`results/${key}`]);
});

test("Detailed feedback rejects inconsistent sums, missing marks, excess sets and unknown tasks", () => {
  const application = program();
  const day = application.plans[0].days.find(entry => entry.role === "strength");
  const task = day.tasks[0];
  const key = `0-${day.index}`;
  const result = { saved: true, checks: { [task.taskId]: true }, actual: { [task.taskId]: 6 },
    taskFeedback: { [task.taskId]: { actualSets: [2, 2, 2] } } };
  assert.deepEqual(validateRecord(`results/${key}`, result), result);
  const invalidResults = [
    { ...result, actual: { [task.taskId]: 7 } },
    { ...result, checks: { [task.taskId]: false } },
    { ...result, taskFeedback: { [task.taskId]: { actualSets: [] } } },
    { ...result, taskFeedback: { [task.taskId]: { actualSets: [2, 2, 2], restSeconds: -1 } } },
    { ...result, taskFeedback: { [task.taskId]: { activeSeconds: 0 } } },
    { ...result, taskExertions: { [task.taskId]: 0 } }
  ];
  for (const invalidResult of invalidResults) assert.throws(() => validateRecord(`results/${key}`, invalidResult));
  application.logs[key] = { ...result, taskFeedback: { [task.taskId]: { actualSets: [6] } } };
  assert.throws(() => validateBackup(application));
  application.logs[key] = { saved: true, checks: { unknown: true }, actual: { unknown: 6 }, taskFeedback: { unknown: { actualSets: [6] } } };
  assert.throws(() => validateBackup(application));
  delete application.logs[key];
  task.setTargets = [1, 2, 3];
  assert.throws(() => validateBackup(application));
});

test("Version three backups round-trip, versions one and two migrate and future versions fail closed", () => {
  const application = program();
  const versioned = backupForExport(application);
  assert.equal(versioned.version, 3);
  assert.equal(application.version, 1);
  const expected = validateBackup(application);
  for (const version of [1, 2, 3]) {
    assert.deepEqual(validateBackup(JSON.parse(JSON.stringify({ ...versioned, version }))), expected);
  }
  assert.throws(() => validateBackup({ ...versioned, version: 4 }));
});
