import { applyChanges, canonicalJSON, difference, exportRecords, fromRecords, threeWay, viewOf } from "./app-data.mjs";
import { StoreChangedError } from "./local-store.mjs";

const retryMinimum = 1500;
const retryMaximum = 60000;
const transactionPayloadLimit = 4_000_000;

export class CloudChangedError extends Error {}

function headRevision(head) {
  return head?.revision ?? 0;
}

function hasChanges(changes) {
  return Object.keys(changes).length > 0;
}

function needsWrite(state) {
  return state.program !== (state.head?.program ?? null) || hasChanges(difference(state.base, state.working));
}

function planStructure(plan) {
  return canonicalJSON(plan?.days.map(dayInfo => [dayInfo.index, dayInfo.kind, dayInfo.tasks]));
}

function crossRecordConflict(base, first, second) {
  return Object.keys(first).some(name => {
    const [collection, documentId] = name.split("/");
    if (collection !== "results" && collection !== "exercises") return false;
    const planKey = `plans/${documentId.split("-", 1)[0]}`;
    if (!Object.hasOwn(second, planKey)) return false;
    const localPlan = Object.hasOwn(first, planKey) ? first[planKey] : base[planKey];
    return planStructure(localPlan) !== planStructure(second[planKey]);
  });
}

function findMerge(base, local, remote) {
  const result = threeWay(base, local, remote);
  let whole = result.conflicts.some(name => name.startsWith("plans/")) ||
    crossRecordConflict(base, result.localChanges, result.remoteChanges) ||
    crossRecordConflict(base, result.remoteChanges, result.localChanges);
  try {
    fromRecords(result.merged);
  } catch {
    whole = true;
  }
  return { ...result, whole };
}

async function stagedProgram(program, records) {
  const input = new TextEncoder().encode(canonicalJSON(records));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  const suffix = Array.from(digest.subarray(0, 16), octet => octet.toString(16).padStart(2, "0")).join("");
  return `${program}_${suffix}`;
}

export async function startSync({ store, remote, notify, canPull, lockPresentation = () => () => {} }) {
  let state = await store.load() ?? {
    serial: 0, head: null, base: {}, working: {}, program: null, view: null, migration: null
  };
  fromRecords(state.working, state.view);
  let localQueue = Promise.resolve();
  let active = true;
  let enabled = false;
  let running = false;
  let unsubscribe;
  let timer;
  let connectionTimer;
  let retryDelay = retryMinimum;
  let online = false;
  let seenHead = false;
  let connectionTimedOut = false;
  let latestHead = null;
  let incoming;
  let conflict;
  let error;
  let blocked = false;

  function status() {
    if (error) return { type: "error", error };
    if (conflict) return { type: "conflict", whole: conflict.whole };
    if (!enabled) return { type: "verify" };
    if (!navigator.onLine || connectionTimedOut || (seenHead && !online)) return { type: "offline" };
    if (!seenHead || running || needsWrite(state) || headRevision(latestHead) > headRevision(state.head)) return { type: "pending" };
    return { type: "synced" };
  }

  function publish(dataChanged = false) {
    if (active) notify({ status: status(), ...(dataChanged ? { application: getApplication() } : {}) });
  }

  function getApplication() {
    return fromRecords(state.working, state.view);
  }

  function update(transform) {
    const operation = localQueue.then(async () => {
      if (!active || blocked) throw new Error("Локальная сессия закрыта");
      const updated = transform(state);
      if (updated === state) return;
      const snapshot = { ...updated, serial: state.serial + 1 };
      await store.save(snapshot, state.serial);
      state = snapshot;
    });
    localQueue = operation.catch(failure => {
      if (failure instanceof StoreChangedError && active) {
        blocked = true;
        error = "tab";
        unsubscribe?.();
        publish();
      }
    });
    return operation;
  }

  function schedule(delay = 0) {
    clearTimeout(timer);
    if (active && enabled && !blocked) timer = setTimeout(flush, delay);
  }

  function acceptHead(head, connected) {
    if (!active || !enabled) return;
    online = connected;
    if (connected) {
      clearTimeout(connectionTimer);
      connectionTimedOut = false;
      seenHead = true;
      if (headRevision(head) >= headRevision(latestHead)) latestHead = head;
      retryDelay = retryMinimum;
      error = undefined;
    }
    publish();
    if (connected) schedule();
  }

  function startListener() {
    unsubscribe?.();
    clearTimeout(connectionTimer);
    connectionTimer = setTimeout(() => {
      if (!online) {
        connectionTimedOut = true;
        publish();
      }
    }, 8000);
    unsubscribe = remote.watch(acceptHead, failure => {
      error = failure;
      publish();
      schedule(retryDelay);
    });
  }

  function requestChanges() {
    if (active && enabled && !blocked && !running && navigator.onLine) schedule();
  }

  async function refresh(head) {
    const revision = headRevision(head);
    if (revision < headRevision(state.head)) throw new Error("Версия облачных данных уменьшилась");
    if (revision === headRevision(state.head) && !state.migration) return true;
    if (!canPull()) return false;
    if (!incoming || headRevision(incoming.head) !== revision) {
      const records = await remote.read(head, state.head, state.base);
      fromRecords(records);
      incoming = { head, records };
    }
    if (!canPull() || !active) return false;
    let changed = false;
    const unlock = lockPresentation();
    try {
      await update(current => {
        if (!canPull()) return current;
        const differentProgram = (head?.program ?? null) !== (current.head?.program ?? null);
        const identicalProgram = differentProgram && !hasChanges(difference(current.working, incoming.records));
        if (identicalProgram) {
          changed = true;
          conflict = undefined;
          return { ...current, head, base: incoming.records, program: head?.program ?? null, migration: null };
        }
        const localReplacement = current.program !== (current.head?.program ?? null);
        if (current.migration || (needsWrite(current) && (differentProgram || localReplacement))) {
          conflict = { whole: true, conflicts: [] };
          return current;
        }
        const merge = findMerge(current.base, current.working, incoming.records);
        if (merge.whole || merge.conflicts.length) {
          conflict = merge;
          return current;
        }
        conflict = undefined;
        changed = true;
        const view = !Object.keys(current.working).length && merge.merged["plans/0"] ? null : current.view;
        return { ...current, head, base: incoming.records, working: merge.merged, program: head?.program ?? null, view };
      });
      if (changed) publish(true);
    } finally {
      unlock();
    }
    return changed;
  }

  async function flush() {
    if (!active || !enabled || blocked || running || !navigator.onLine) return;
    if (!seenHead || !online) {
      if (error) startListener();
      return;
    }
    if (headRevision(latestHead) === headRevision(state.head) && !state.migration && !needsWrite(state)) return;
    running = true;
    try {
      publish();
      if (!(await refresh(latestHead)) || conflict || !active || !enabled) return;
      const snapshot = state;
      const changes = difference(snapshot.base, snapshot.working);
      const replace = snapshot.program !== (snapshot.head?.program ?? null) || Object.keys(changes).length > 100 ||
        new TextEncoder().encode(JSON.stringify(changes)).length > transactionPayloadLimit;
      if (!replace && !hasChanges(changes)) return;
      const intent = replace && snapshot.program === snapshot.head?.program ? crypto.randomUUID() : snapshot.program;
      const program = replace ? await stagedProgram(intent, snapshot.working) : snapshot.program;
      if (!active || !enabled) return;
      const committed = await remote.commit(snapshot.head, program, replace ? snapshot.working : changes, replace);
      if (!active) return;
      await update(current => ({
        ...current,
        head: committed, base: snapshot.working,
        program: current.program === snapshot.program ? program : current.program
      }));
      if (headRevision(latestHead) < headRevision(committed)) latestHead = committed;
      error = undefined;
      retryDelay = retryMinimum;
      schedule();
    } catch (failure) {
      if (!active || blocked) return;
      if (failure instanceof CloudChangedError) {
        if (headRevision(latestHead) <= headRevision(state.head)) {
          try {
            const head = await remote.readHead();
            if (headRevision(head) >= headRevision(latestHead)) latestHead = head;
          } catch (readError) {
            error = readError;
            if (readError?.code === "unavailable") online = false;
          }
        }
        schedule(400);
        return;
      }
      if (failure?.code === "unavailable" || failure?.code === "deadline-exceeded") {
        online = false;
      } else {
        error = failure;
      }
      // The listener reconnects automatically. Retry other recoverable failures without a tight loop.
      if (online && failure?.code !== "permission-denied") {
        schedule(retryDelay);
        retryDelay = Math.min(retryMaximum, retryDelay * 2);
      }
    } finally {
      running = false;
      publish();
    }
  }

  async function save(application, previous, { replace = false, clear = false } = {}) {
    const next = exportRecords(application);
    const changes = difference(exportRecords(previous), next);
    await update(current => {
      const view = viewOf(application);
      if (replace) return { ...current, view, working: clear ? {} : next, program: crypto.randomUUID(), migration: null };
      if (!hasChanges(changes)) return { ...current, view };
      const working = Object.keys(current.working).length ? applyChanges(current.working, changes) : next;
      fromRecords(working, view);
      return { ...current, view, working, program: current.program ?? crypto.randomUUID() };
    });
    if (replace) conflict = undefined;
    publish();
    requestChanges();
  }

  async function migrate(guest, expectedRevision, guestHash) {
    const records = exportRecords(guest);
    await update(current => {
      if (!enabled || !seenHead || !online || needsWrite(current) || headRevision(current.head) !== expectedRevision ||
          headRevision(latestHead) !== expectedRevision) throw new CloudChangedError();
      const merge = findMerge({}, records, current.working);
      if (merge.whole || merge.conflicts.length) {
        return { ...current, working: records, program: crypto.randomUUID(), view: viewOf(guest), migration: true, migratedGuest: guestHash };
      }
      return { ...current, working: merge.merged, program: current.program ?? crypto.randomUUID(), view: viewOf(guest), migratedGuest: guestHash };
    });
    publish(true);
    requestChanges();
  }

  async function resolve(useLocal, expectedHead) {
    if (!conflict || !incoming || expectedHead !== headRevision(incoming.head) || expectedHead !== headRevision(latestHead)) throw new CloudChangedError();
    const resolution = conflict;
    const cloud = incoming;
    await update(current => {
      if (expectedHead !== headRevision(latestHead)) throw new CloudChangedError();
      const { head, records } = cloud;
      if (resolution.whole) {
        return {
          ...current, head, base: records, working: useLocal ? current.working : records,
          program: useLocal ? crypto.randomUUID() : head?.program ?? null,
          view: useLocal ? current.view : null, migration: null
        };
      }
      const merge = findMerge(current.base, current.working, records);
      if (merge.whole || merge.conflicts.some(name => !resolution.conflicts.includes(name))) throw new CloudChangedError();
      const changes = Object.fromEntries(Object.entries(merge.localChanges).filter(([name]) => useLocal || !resolution.conflicts.includes(name)));
      return { ...current, head, base: records, working: applyChanges(records, changes), program: head?.program ?? null };
    });
    conflict = undefined;
    incoming = undefined;
    publish(true);
    requestChanges();
  }

  function setEnabled(value) {
    if (enabled === value) return;
    enabled = value;
    if (enabled) startListener();
    else {
      unsubscribe?.();
      clearTimeout(connectionTimer);
      online = false;
      seenHead = false;
    }
    publish();
  }

  return {
    getApplication, status, save, migrate, resolve, setEnabled, requestChanges,
    revision: () => headRevision(state.head),
    migratedGuest: () => state.migratedGuest,
    conflictBackup: () => incoming && conflict ? { application: fromRecords(incoming.records), revision: headRevision(incoming.head) } : null,
    retry() {
      if (blocked) return false;
      error = undefined;
      if (enabled) startListener();
      requestChanges();
      return true;
    },
    close() {
      active = false;
      unsubscribe?.();
      clearTimeout(timer);
      clearTimeout(connectionTimer);
      void localQueue.finally(() => store.close());
    }
  };
}
