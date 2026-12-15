import { validateBackup } from "./app-data.mjs";
import { initialApplication } from "./initial.mjs";

const guestKey = "endurance_lab_personal_plan_v1";
const databaseName = "endurance-lab-sync-v1";

export function loadGuest(serialized = guestBackupSource()) {
  return serialized ? validateBackup(JSON.parse(serialized)) : initialApplication();
}

export async function saveGuest(application, expected, isCurrent) {
  const write = () => {
    if (!isCurrent() || guestBackupSource() !== expected) throw new StoreChangedError();
    const serialized = JSON.stringify(application);
    localStorage.setItem(guestKey, serialized);
    return serialized;
  };
  return navigator.locks ? navigator.locks.request(guestKey, write) : write();
}

export function guestBackupSource() {
  return localStorage.getItem(guestKey);
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDatabase() {
  const request = indexedDB.open(databaseName, 1);
  request.onupgradeneeded = () => request.result.createObjectStore("accounts");
  return requestResult(request);
}

export class StoreChangedError extends Error {}

export async function openAccountStore(userId) {
  const database = await openDatabase();
  const accounts = () => database.transaction("accounts").objectStore("accounts");
  return {
    load: () => requestResult(accounts().get(userId)),
    save: (snapshot, previousSerial) => new Promise((resolve, reject) => {
      const transaction = database.transaction("accounts", "readwrite");
      const store = transaction.objectStore("accounts");
      const read = store.get(userId);
      let stale = false;
      read.onsuccess = () => {
        if ((read.result?.serial ?? 0) !== previousSerial) {
          stale = true;
          transaction.abort();
          return;
        }
        store.put(snapshot, userId);
      };
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(stale ? new StoreChangedError() : transaction.error ?? new Error("Сохранение прервано"));
    }),
    close: () => database.close()
  };
}
