import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { applyChanges, exportRecords, fromRecords } from "../src/app-data.mjs";
import { initialApplication } from "../src/initial.mjs";
import { addDays, makeChronologicalDays } from "../src/shared.mjs";
import { CloudChangedError, CloudManifestError, startSync } from "../src/sync.mjs";
import { createTraining } from "../src/training.mjs";

Object.defineProperty(navigator, "onLine", { value: true });

function recordsForPlan() {
  const application = initialApplication();
  application.settings.startDate = "2026-03-02";
  application.baseline = { pulls: 18, pushes: 42, squats: 80 };
  application.plans = [createTraining(() => application).generateWeek(0)];
  return exportRecords(application);
}

function fixture({ records = recordsForPlan(), deleted = [] } = {}) {
  const program = "existing";
  let head = { revision: 1, program, receipts: [] };
  let saved = { serial: 1, head, base: records, working: records, program, view: null };
  let watch;
  let watchError;
  let subscriptions = 0;
  let headReads = 0;
  const attempts = [];
  const store = {
    load: async () => structuredClone(saved),
    save: async snapshot => { saved = structuredClone(snapshot); },
    close() {}
  };
  function publish(changes, nextProgram = program, operation = "external", replace = false) {
    records = replace ? structuredClone(changes) : applyChanges(records, changes);
    head = { revision: head.revision + 1, program: nextProgram, receipts: [...head.receipts, operation] };
    watch?.(head, true);
    return head;
  }
  const remote = {
    watch(next, error) {
      subscriptions++;
      watch = next;
      watchError = error;
      next(head, true);
      return () => { if (watch === next) watch = undefined; };
    },
    readHead: async () => {
      headReads++;
      return head;
    },
    read: async () => structuredClone(records),
    deletedRecords: async () => deleted,
    async commit(expected, nextProgram, changes, replace, operation, isCurrent) {
      attempts.push({ operation, program: nextProgram });
      if (!isCurrent() || expected.revision !== head.revision) throw new CloudChangedError();
      return publish(changes, nextProgram, operation, replace);
    }
  };
  const connect = async () => {
    const session = await startSync({ store, remote, notify() {}, canPull: () => true });
    session.setEnabled(true);
    return session;
  };
  return {
    connect, remote, publish, attempts, saved: () => saved, records: () => records, head: () => head,
    failWatch: failure => watchError(failure),
    refreshWatch: () => watch(head, true),
    requests: () => ({ subscriptions, headReads })
  };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("Ожидаемое состояние синхронизации не наступило");
}

async function changeNote(session, name, notes) {
  const previous = session.getApplication();
  const next = structuredClone(previous);
  next.logs[name] = { saved: true, notes };
  await session.save(next, previous);
}

test("Обрыв до записи и смена аккаунта сохраняют операцию для повторной отправки с тем же идентификатором", async () => {
  const setup = fixture();
  const original = setup.remote.commit;
  let entered;
  const suspended = new Promise(resolve => { entered = resolve; });
  let release;
  setup.remote.commit = async (...parameters) => {
    setup.attempts.push({ operation: parameters[4], program: parameters[1] });
    entered();
    await new Promise(resolve => { release = resolve; });
    assert.equal(parameters[5](), false);
    throw new CloudChangedError();
  };
  const first = await setup.connect();
  let reopened;
  try {
    await changeNote(first, "0-1", "Сохранено офлайн");
    await suspended;
    assert.equal(setup.saved().submission.operation, setup.attempts[0].operation);
    first.close();
    release();
    setup.remote.commit = original;
    reopened = await setup.connect();
    await until(() => reopened.status().type === "synced");
    assert.equal(setup.attempts[0].operation, setup.attempts[1].operation);
    assert.equal(setup.records()["results/0-1"].notes, "Сохранено офлайн");
    assert.equal(setup.head().revision, 2);
  } finally {
    first.close();
    reopened?.close();
  }
});

test("Потерянный ответ и последующая правка другого устройства сохраняются при переоткрытии", async () => {
  const setup = fixture();
  const original = setup.remote.commit;
  let entered;
  const suspended = new Promise(resolve => { entered = resolve; });
  let release;
  setup.remote.commit = async (...parameters) => {
    await original(...parameters);
    entered();
    await new Promise(resolve => { release = resolve; });
    throw Object.assign(new Error("Соединение оборвалось"), { code: "unavailable" });
  };
  const first = await setup.connect();
  let reopened;
  try {
    await changeNote(first, "0-1", "Первый commit");
    await suspended;
    await changeNote(first, "0-1", "Более новая локальная редакция");
    setup.publish({ "results/0-3": { saved: true, notes: "С другого устройства" } });
    first.close();
    release();
    setup.remote.commit = original;
    reopened = await setup.connect();
    await until(() => reopened.status().type === "synced");
    assert.equal(setup.records()["results/0-1"].notes, "Более новая локальная редакция");
    assert.equal(setup.records()["results/0-3"].notes, "С другого устройства");
    assert.equal(setup.head().revision, 4);
  } finally {
    first.close();
    reopened?.close();
  }
});

test("Новая облачная версия того же результата после потерянного ответа остаётся конфликтом", async () => {
  const setup = fixture();
  const original = setup.remote.commit;
  let entered;
  const suspended = new Promise(resolve => { entered = resolve; });
  let release;
  setup.remote.commit = async (...parameters) => {
    await original(...parameters);
    entered();
    await new Promise(resolve => { release = resolve; });
    throw new Error("Ответ потерян");
  };
  const first = await setup.connect();
  let reopened;
  try {
    await changeNote(first, "0-1", "Первый commit");
    await suspended;
    await changeNote(first, "0-1", "Новая локальная версия");
    setup.publish({ "results/0-1": { saved: true, notes: "Новая облачная версия" } });
    first.close();
    release();
    setup.remote.commit = original;
    reopened = await setup.connect();
    await until(() => reopened.status().type === "conflict");
    const backup = reopened.conflictBackup();
    assert.equal(backup.application.logs["0-1"].notes, "Новая облачная версия");
    await reopened.resolve(false, backup.revision);
    assert.equal(reopened.getApplication().logs["0-1"].notes, "Новая облачная версия");
    assert.equal(setup.head().revision, 3);
  } finally {
    first.close();
    reopened?.close();
  }
});

test("Конфликт переноса календаря проверяется для обоих вариантов разрешения", async () => {
  const setup = fixture();
  const session = await setup.connect();
  try {
    const previous = session.getApplication();
    const next = structuredClone(previous);
    const startDate = addDays(next.settings.startDate, 1);
    next.settings.startDate = startDate;
    next.plans[0].startDate = startDate;
    next.plans[0].days = makeChronologicalDays(startDate, next.plans[0].days);
    setup.publish({
      "profile/settings": { ...setup.records()["profile/settings"], bandsEnabled: false }
    });
    await session.save(next, previous);
    await until(() => session.status().type === "conflict");
    assert.equal(session.status().whole, true);
    await session.resolve(false, session.conflictBackup().revision);
    assert.equal(session.getApplication().settings.startDate, previous.settings.startDate);
    assert.equal(session.getApplication().settings.bandsEnabled, false);
  } finally {
    session.close();
  }
});

test("Миграция поверх облака пропускает удалённую запись и при повторе переносит только новые правки", async () => {
  const records = recordsForPlan();
  const setup = fixture({ records, deleted: ["results/0-1"] });
  const session = await setup.connect();
  try {
    const guest = fromRecords({ ...records, "results/0-1": { saved: true }, "results/0-3": { saved: true } });
    await session.migrate(guest, 1, "first");
    await until(() => session.status().type === "synced");
    assert.equal(setup.records()["results/0-1"], undefined);
    assert.ok(setup.records()["results/0-3"]);
    setup.publish({ "results/0-3": null });
    await until(() => session.revision() === 3);
    guest.logs["0-5"] = { saved: true };
    await session.migrate(guest, 3, "second");
    await until(() => session.status().type === "synced");
    assert.equal(setup.records()["results/0-3"], undefined);
    assert.ok(setup.records()["results/0-5"]);
  } finally {
    session.close();
  }
});

test("Исчерпание квоты приостанавливает запись до явной повторной попытки", async () => {
  const setup = fixture();
  const session = await setup.connect();
  const original = setup.remote.commit;
  let rejected = 0;
  setup.remote.commit = async () => {
    rejected++;
    throw Object.assign(new Error("Квота тестового проекта"), { code: "resource-exhausted" });
  };
  try {
    await changeNote(session, "0-1", "Локальная очередь");
    await until(() => session.status().type === "error");
    setup.publish({ "results/0-3": { saved: true } });
    await delay(50);
    assert.equal(rejected, 1);
    setup.remote.commit = original;
    session.retry();
    await until(() => session.status().type === "synced");
    assert.ok(setup.records()["results/0-3"]);
    assert.equal(setup.records()["results/0-1"].notes, "Локальная очередь");
  } finally {
    session.close();
  }
});

test("Повреждённый манифест сохраняет локальную очередь без опроса и восстанавливается на той же ревизии", async () => {
  const setup = fixture();
  const session = await setup.connect();
  const corruption = new CloudManifestError("Повреждён манифест");
  try {
    assert.doesNotThrow(() => setup.failWatch(corruption));
    assert.deepEqual(session.status(), { type: "error", error: corruption });
    await changeNote(session, "0-1", "Локальная правка при повреждении");
    session.requestChanges();
    await delay(1650);
    assert.deepEqual(setup.requests(), { subscriptions: 1, headReads: 0 });
    assert.equal(setup.attempts.length, 0);
    assert.equal(setup.saved().working["results/0-1"].notes, "Локальная правка при повреждении");
    assert.equal(setup.saved().head.revision, 1);

    setup.refreshWatch();
    await until(() => session.status().type === "synced");
    assert.equal(setup.attempts.length, 1);
    assert.equal(setup.records()["results/0-1"].notes, "Локальная правка при повреждении");
  } finally {
    session.close();
  }
});

test("Повреждение манифеста во время контрольного чтения останавливает повтор транзакции", async () => {
  const setup = fixture();
  const original = setup.remote.commit;
  const corruption = new CloudManifestError("Повреждён манифест");
  let reads = 0;
  let writes = 0;
  setup.remote.commit = async () => {
    writes++;
    throw new CloudChangedError();
  };
  setup.remote.readHead = async () => {
    reads++;
    throw corruption;
  };
  const session = await setup.connect();
  try {
    await changeNote(session, "0-1", "Очередь транзакции");
    await until(() => session.status().error === corruption);
    const pending = setup.saved().submission.operation;
    await delay(1650);
    assert.equal(reads, 1);
    assert.equal(writes, 1);
    assert.equal(setup.saved().submission.operation, pending);

    setup.remote.commit = original;
    setup.refreshWatch();
    await until(() => session.status().type === "synced");
    assert.equal(setup.attempts[0].operation, pending);
    assert.equal(setup.records()["results/0-1"].notes, "Очередь транзакции");
  } finally {
    session.close();
  }
});


test("Sensitive plan revisions require an unchanged synchronized source", async () => {
  const setup = fixture();
  const session = await setup.connect();
  try {
    await until(() => session.status().type === "synced");
    const previous = session.getApplication();
    setup.publish({ "results/0-1": { saved: true, notes: "Remote result" } });
    await until(() => session.getApplication().logs["0-1"]?.notes === "Remote result");
    await until(() => session.status().type === "synced");
    const revised = structuredClone(previous);
    revised.plans[0].rationale = "Stale preview";
    await assert.rejects(session.save(revised, previous, { requireCurrent: true }), CloudChangedError);
    assert.equal(session.getApplication().logs["0-1"].notes, "Remote result");
    assert.notEqual(session.getApplication().plans[0].rationale, "Stale preview");
  } finally {
    session.close();
  }
});

test("Concurrent cloud result blocks a guarded revision and cannot be overwritten by conflict resolution", async () => {
  const setup = fixture();
  const originalCommit = setup.remote.commit;
  let entered;
  const suspended = new Promise(resolve => { entered = resolve; });
  let release;
  setup.remote.commit = async (...parameters) => {
    entered();
    await new Promise(resolve => { release = resolve; });
    return originalCommit(...parameters);
  };
  const session = await setup.connect();
  try {
    await until(() => session.status().type === "synced");
    const previous = session.getApplication();
    const revised = structuredClone(previous);
    revised.plans[0].rationale = "Guarded preview";
    await session.save(revised, previous, { requireCurrent: true });
    await suspended;
    setup.publish({ "results/0-1": { saved: true, notes: "Newly completed elsewhere" } });
    release();
    await until(() => session.status().type === "conflict");
    assert.equal(session.status().guarded, true);
    assert.equal(session.conflictBackup().application.logs["0-1"].notes, "Newly completed elsewhere");
    await assert.rejects(session.resolve(true, setup.head().revision), CloudChangedError);
    await session.resolve(false, setup.head().revision);
    await until(() => session.status().type === "synced");
    assert.equal(session.getApplication().logs["0-1"].notes, "Newly completed elsewhere");
    assert.notEqual(session.getApplication().plans[0].rationale, "Guarded preview");
    assert.equal(setup.records()["results/0-1"].notes, "Newly completed elsewhere");
  } finally {
    session.close();
  }
});
