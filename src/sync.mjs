import { applyChanges, canonicalJSON, difference, exportRecords, fromRecords, threeWay, viewOf } from "./app-data.mjs";
import { StoreChangedError } from "./local-store.mjs";

const retryMinimum = 1500;
const retryMaximum = 60000;
const transactionPayloadLimit = 4_000_000;

export class CloudChangedError extends Error {}
export class CloudDataError extends Error {}
export class CloudManifestError extends CloudDataError {}

function headRevision(head) {
  return head?.revision ?? 0;
}

function hasChanges(changes) {
  return Object.keys(changes).length > 0;
}

function needsWrite(state) {
  return Boolean(state.submission) || state.program !== (state.head?.program ?? null) || hasChanges(difference(state.base, state.working));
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
    const independent = Object.fromEntries(Object.entries(result.localChanges).filter(([name]) => !result.conflicts.includes(name)));
    fromRecords(applyChanges(remote, independent));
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
  let requested = false;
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
  let invalidRevision = null;
  let manifestInvalid = false;
  let manifestEvent = 0;
  let blocked = false;
  let writePaused = false;

  function status() {
    if (error) return { type: "error", error };
    if (conflict) return { type: "conflict", whole: conflict.whole, ...(conflict.guarded ? { guarded: true } : {}) };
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
    if (active && enabled && !blocked && !manifestInvalid) timer = setTimeout(() => {
      timer = undefined;
      if (running) requested = true;
      else void flush();
    }, delay);
  }

  function acceptHead(head, connected) {
    if (!active || !enabled) return;
    online = connected;
    if (connected) {
      clearTimeout(connectionTimer);
      connectionTimedOut = false;
      seenHead = true;
      manifestEvent++;
      manifestInvalid = false;
      if (headRevision(head) >= headRevision(latestHead)) latestHead = head;
      retryDelay = retryMinimum;
      if (!writePaused && (invalidRevision === null || headRevision(head) > invalidRevision)) {
        error = undefined;
        invalidRevision = null;
      }
    }
    publish();
    if (connected && !writePaused && invalidRevision === null) schedule();
  }

  function pauseForManifest(failure) {
    manifestInvalid = true;
    clearTimeout(timer);
    timer = undefined;
    requested = false;
    error = failure;
    publish();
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
      if (!active || !enabled) return;
      if (failure instanceof CloudDataError) {
        // The listener stays subscribed. A repaired manifest can keep the same revision.
        manifestEvent++;
        pauseForManifest(failure);
        return;
      }
      online = false;
      error = failure;
      publish();
      if (failure?.code === "unavailable") {
        // A terminal watch error requires a fresh subscription before any writes.
        manifestInvalid = false;
        schedule(retryDelay);
      }
    });
  }

  function requestChanges() {
    if (active && enabled && !blocked && navigator.onLine && !error) schedule();
  }

  async function refresh(head) {
    const revision = headRevision(head);
    if (revision < headRevision(state.head)) throw new CloudDataError("Версия облачных данных уменьшилась");
    if (revision === headRevision(state.head) && !state.migration) return true;
    if (!canPull()) return false;
    if (!incoming || headRevision(incoming.head) !== revision) {
      const records = await remote.read(head, state.head, state.base);
      try {
        fromRecords(records);
      } catch (failure) {
        throw new CloudDataError("Некорректные связи в облачной программе", { cause: failure });
      }
      incoming = { head, records };
    }
    if (!canPull() || !active || manifestInvalid) return false;
    let changed = false;
    const unlock = lockPresentation();
    try {
      await update(current => {
        if (!canPull() || manifestInvalid) return current;
        const submitted = current.submission;
        const acknowledged = submitted && head?.receipts?.includes(submitted.operation) ? submitted : null;
        const base = acknowledged?.working ?? current.base;
        const previousProgram = acknowledged?.program ?? current.head?.program ?? null;
        const differentProgram = (head?.program ?? null) !== previousProgram;
        const localReplacement = current.program !== (acknowledged ? acknowledged.source : previousProgram);
        const localChanges = hasChanges(difference(base, current.working));
        const remoteChanges = hasChanges(difference(base, incoming.records));
        const updated = { ...current, head, base: incoming.records, submission: null, guardedRevision: null };
        if (current.guardedRevision != null && !acknowledged && revision > current.guardedRevision &&
            (differentProgram || hasChanges(difference(current.working, incoming.records)))) {
          conflict = { whole: true, conflicts: [], guarded: true };
          return current;
        }
        if (current.migration || (localChanges && differentProgram) || (localReplacement && remoteChanges)) {
          // A lost response with identical content can be acknowledged even if the bounded receipt history expired.
          if (!current.migration && !hasChanges(difference(current.working, incoming.records))) {
            changed = true;
            conflict = undefined;
            return { ...updated, program: head?.program ?? null };
          }
          conflict = { whole: true, conflicts: [] };
          return current;
        }
        const merge = findMerge(base, current.working, incoming.records);
        if (merge.whole || merge.conflicts.length) {
          conflict = { ...merge, base };
          return current;
        }
        conflict = undefined;
        changed = true;
        const view = !Object.keys(current.working).length && merge.merged["plans/0"] ? null : current.view;
        return { ...updated, working: merge.merged, program: localReplacement ? current.program : head?.program ?? null, view };
      });
      if (changed) publish(true);
    } finally {
      unlock();
    }
    return changed;
  }

  async function flush() {
    if (!active || !enabled || blocked || writePaused || manifestInvalid || invalidRevision !== null || running || !navigator.onLine) return;
    if (!seenHead || !online) {
      if (seenHead || error?.code === "unavailable") startListener();
      return;
    }
    if (headRevision(latestHead) === headRevision(state.head) && !state.migration && !needsWrite(state)) return;
    running = true;
    const observed = latestHead;
    const observedEvent = manifestEvent;
    function handleManifestFailure(failure) {
      if (manifestEvent === observedEvent && !manifestInvalid) pauseForManifest(failure);
      else if (!manifestInvalid) schedule();
    }
    try {
      publish();
      if (!(await refresh(observed)) || conflict || !active || !enabled || manifestInvalid) return;
      if (error instanceof CloudDataError) error = undefined;
      const snapshot = state;
      let submitted = snapshot.submission;
      if (!submitted) {
        const changes = difference(snapshot.base, snapshot.working);
        const replace = snapshot.program !== (snapshot.head?.program ?? null) || Object.keys(changes).length > 100 ||
          new TextEncoder().encode(JSON.stringify(changes)).length > transactionPayloadLimit;
        if (!replace && !hasChanges(changes)) return;
        const operation = crypto.randomUUID();
        const program = replace ? await stagedProgram(operation, snapshot.working) : snapshot.program;
        submitted = { operation, program, source: snapshot.program, working: snapshot.working, replace };
        await update(current => ({ ...current, submission: submitted }));
      }
      const isCurrent = () => active && enabled && !manifestInvalid;
      if (!isCurrent()) return;
      const records = submitted.replace ? submitted.working : difference(snapshot.base, submitted.working);
      const committed = await remote.commit(snapshot.head, submitted.program, records, submitted.replace, submitted.operation, isCurrent);
      if (!active) return;
      await update(current => ({
        ...current,
        head: committed, base: submitted.working, submission: null, guardedRevision: null,
        program: current.program === submitted.source ? submitted.program : current.program
      }));
      if (headRevision(latestHead) < headRevision(committed)) latestHead = committed;
      if (!manifestInvalid) error = undefined;
      retryDelay = retryMinimum;
      schedule();
    } catch (failure) {
      if (!active || blocked || !enabled || manifestInvalid) return;
      if (failure instanceof CloudManifestError) {
        handleManifestFailure(failure);
        return;
      }
      if (failure instanceof CloudChangedError) {
        if (!enabled) return;
        if (headRevision(latestHead) <= headRevision(observed)) {
          try {
            const head = await remote.readHead();
            if (manifestInvalid || !active || !enabled) return;
            if (headRevision(head) >= headRevision(latestHead)) latestHead = head;
            if (headRevision(latestHead) <= headRevision(observed)) {
              error = new CloudDataError("Облачные записи опережают манифест");
              invalidRevision = headRevision(observed);
              return;
            }
          } catch (readError) {
            if (manifestInvalid || !active || !enabled) return;
            if (readError instanceof CloudManifestError) {
              handleManifestFailure(readError);
              return;
            }
            error = readError;
            if (readError?.code === "unavailable") online = false;
          }
        }
        schedule(400);
        return;
      }
      if (failure instanceof CloudDataError) {
        if (headRevision(latestHead) > headRevision(observed)) schedule();
        else {
          error = failure;
          invalidRevision = headRevision(observed);
        }
        return;
      }
      if (failure?.code === "unavailable" || failure?.code === "deadline-exceeded") {
        online = false;
      } else {
        error = failure;
      }
      writePaused = ["permission-denied", "resource-exhausted"].includes(failure?.code);
      if (!writePaused) {
        schedule(retryDelay);
        retryDelay = Math.min(retryMaximum, retryDelay * 2);
      }
    } finally {
      running = false;
      if (requested) {
        requested = false;
        if (!timer && !error) schedule();
      }
      publish();
    }
  }

  async function save(application, previous, { replace = false, clear = false, requireCurrent = false } = {}) {
    const next = exportRecords(application);
    const previousRecords = exportRecords(previous);
    const changes = difference(previousRecords, next);
    await update(current => {
      if (requireCurrent && (canonicalJSON(current.working) !== canonicalJSON(previousRecords) || status().type !== "synced")) throw new CloudChangedError();
      const view = viewOf(application);
      if (replace) {
        if (current.guardedRevision != null) throw new CloudChangedError();
        return { ...current, view, working: clear ? {} : next, program: crypto.randomUUID(), migration: null };
      }
      if (!hasChanges(changes)) return canonicalJSON(view) === canonicalJSON(current.view) ? current : { ...current, view };
      const working = Object.keys(current.working).length ? applyChanges(current.working, changes) : next;
      fromRecords(working, view);
      return { ...current, view, working, program: current.program ?? crypto.randomUUID(),
        ...(requireCurrent ? { guardedRevision: headRevision(current.head) } : {}) };
    });
    if (replace) conflict = undefined;
    publish();
    requestChanges();
  }

  async function migrate(guest, expectedRevision, guestHash) {
    if (manifestInvalid) throw new CloudChangedError();
    const source = exportRecords(guest);
    const deleted = new Set(await remote.deletedRecords(state.head));
    await update(current => {
      if (!enabled || !seenHead || !online || manifestInvalid || needsWrite(current) || headRevision(current.head) !== expectedRevision ||
          headRevision(latestHead) !== expectedRevision) throw new CloudChangedError();
      const previousGuest = current.guestSnapshot ?? {};
      const additions = Object.fromEntries(Object.entries(difference(previousGuest, source)).filter(([name, value]) => {
        return value !== null && (!deleted.has(name) || Object.hasOwn(previousGuest, name));
      }));
      const records = applyChanges(previousGuest, additions);
      const merge = findMerge(previousGuest, records, current.working);
      const migrated = { ...current, guestSnapshot: source, migratedGuest: guestHash };
      if (merge.whole || merge.conflicts.length) {
        return { ...migrated, working: source, program: crypto.randomUUID(), view: viewOf(guest), migration: true };
      }
      return { ...migrated, working: merge.merged, program: current.program ?? crypto.randomUUID(), view: viewOf(guest) };
    });
    publish(true);
    requestChanges();
  }

  async function resolve(useLocal, expectedHead) {
    if (manifestInvalid || !conflict || !incoming || expectedHead !== headRevision(incoming.head) || expectedHead !== headRevision(latestHead)) throw new CloudChangedError();
    const resolution = conflict;
    const cloud = incoming;
    await update(current => {
      if (manifestInvalid || expectedHead !== headRevision(latestHead)) throw new CloudChangedError();
      const { head, records } = cloud;
      if (resolution.guarded && useLocal) throw new CloudChangedError();
      if (resolution.whole) {
        return {
          ...current, head, base: records, working: useLocal ? current.working : records,
          program: useLocal ? crypto.randomUUID() : head?.program ?? null,
          view: useLocal ? current.view : null, migration: null, submission: null, guardedRevision: null
        };
      }
      const merge = findMerge(resolution.base, current.working, records);
      if (merge.whole || merge.conflicts.some(name => !resolution.conflicts.includes(name))) throw new CloudChangedError();
      const changes = Object.fromEntries(Object.entries(merge.localChanges).filter(([name]) => useLocal || !resolution.conflicts.includes(name)));
      const working = applyChanges(records, changes);
      fromRecords(working);
      return { ...current, head, base: records, working, program: head?.program ?? null, submission: null };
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
      writePaused = false;
      invalidRevision = null;
      if (!manifestInvalid) error = undefined;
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
