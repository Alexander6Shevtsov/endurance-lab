import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJSON, difference, exportRecords, fromRecords, threeWay, validateBackup, validateRecord } from "../src/app-data.mjs";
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
