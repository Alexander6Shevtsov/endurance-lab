import { initializeApp } from "https://www.gstatic.com/firebasejs/12.7.0/firebase-app.js";
import {
  browserLocalPersistence, browserPopupRedirectResolver, connectAuthEmulator, createUserWithEmailAndPassword,
  getIdToken, GoogleAuthProvider, indexedDBLocalPersistence, initializeAuth, linkWithPopup, onAuthStateChanged, reload,
  sendEmailVerification, sendPasswordResetEmail, signInWithEmailAndPassword, signInWithPopup, signOut
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-auth.js";
import {
  collection, connectFirestoreEmulator, doc as firestoreDocument, getDocFromServer, getDocsFromServer, getFirestore, onSnapshot,
  query, runTransaction, where
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";
import * as configuration from "./firebase-config.mjs";
import { collections, parseRecordPayload, recordPayload, validateRecord } from "./app-data.mjs";
import { CloudChangedError, CloudDataError } from "./sync.mjs";

const maximumBatchPayload = 4_000_000;
const encoder = new TextEncoder();
const programPattern = /^[a-f0-9-]{36}_[a-f0-9]{32}$/;
const operationPattern = /^[a-f0-9-]{36}$/;
const receiptLimit = 32;

function readManifest(snapshot) {
  if (!snapshot.exists()) return null;
  const { schema, program, revision, versions, receipts = [] } = snapshot.data();
  if (schema !== 1 || typeof program !== "string" || !programPattern.test(program) ||
      !Number.isSafeInteger(revision) || revision < 1 || !versions || !Array.isArray(receipts) || receipts.length > receiptLimit ||
      !receipts.every(receipt => typeof receipt === "string" && operationPattern.test(receipt)) ||
      !collections.every(name => Number.isSafeInteger(versions[name]) && versions[name] >= 0 && versions[name] <= revision)) {
    throw new CloudDataError("Неверная версия облачной программы");
  }
  return { schema, program, revision, receipts, versions: Object.fromEntries(collections.map(name => [name, versions[name]])) };
}

function encode(name, value, version) {
  const validated = value === null ? null : validateRecord(name, value);
  const payload = validated === null ? null : recordPayload(validated);
  return { version, payload };
}

function decode(name, data, upper, lower) {
  const { version, payload } = data;
  if (!Number.isSafeInteger(version) || version < 1 || version <= lower) throw new CloudDataError("Неверная версия облачной записи");
  if (version > upper) throw new CloudChangedError();
  if (payload === null) return null;
  try {
    return validateRecord(name, parseRecordPayload(payload));
  } catch (failure) {
    throw new CloudDataError("Повреждена облачная запись", { cause: failure });
  }
}

export function createFirestoreAdapter(database, userId, signedIn) {
  const userDocument = firestoreDocument(database, "users", userId);
  const manifestReference = firestoreDocument(userDocument, "profile", "current");
  const reference = (program, name) => firestoreDocument(userDocument, "programs", program, ...name.split("/"));

  function checkScope(isCurrent) {
    if (!isCurrent() || !signedIn()) throw new CloudChangedError();
  }

  async function checkManifest(transaction, expected, isCurrent) {
    checkScope(isCurrent);
    const current = readManifest(await transaction.get(manifestReference));
    if ((current?.revision ?? 0) !== (expected?.revision ?? 0) || current?.program !== expected?.program) {
      throw new CloudChangedError();
    }
    checkScope(isCurrent);
    return current;
  }

  function chunksFor(records) {
    const chunks = [];
    let chunk = [];
    let size = 0;
    for (const name of Object.keys(records).sort()) {
      const encoded = encode(name, records[name], 1);
      const bytes = encoder.encode(encoded.payload ?? "").length;
      if (chunk.length === 100 || size + bytes > maximumBatchPayload) {
        chunks.push(chunk);
        chunk = [];
        size = 0;
      }
      chunk.push([name, encoded]);
      size += bytes;
    }
    if (chunk.length) chunks.push(chunk);
    return chunks;
  }

  async function stage(expected, program, records, isCurrent) {
    const checkpoint = firestoreDocument(userDocument, "programs", program);
    const chunks = chunksFor(records);
    let completed = 0;
    while (completed < chunks.length) {
      const nextChunk = completed;
      completed = await runTransaction(database, async transaction => {
        await checkManifest(transaction, expected, isCurrent);
        const snapshot = await transaction.get(checkpoint);
        checkScope(isCurrent);
        const cursor = snapshot.exists() ? snapshot.data().chunks : 0;
        if (!Number.isInteger(cursor) || cursor < nextChunk || cursor > chunks.length) throw new Error("Повреждена очередь загрузки");
        if (cursor > nextChunk) return cursor;
        for (const [name, encoded] of chunks[cursor]) transaction.set(reference(program, name), encoded);
        transaction.set(checkpoint, { chunks: cursor + 1 });
        return cursor + 1;
      }, { maxAttempts: 3 });
    }
  }

  return {
    watch(next, error) {
      return onSnapshot(manifestReference, { includeMetadataChanges: true }, snapshot => {
        if (snapshot.metadata.fromCache) {
          next(null, false);
          return;
        }
        try {
          next(readManifest(snapshot), true);
        } catch (failure) {
          error(failure);
        }
      }, error);
    },
    async readHead() {
      return readManifest(await getDocFromServer(manifestReference));
    },
    async read(head, previous, base) {
      if (!head) return {};
      const sameProgram = head.program === previous?.program;
      const records = sameProgram ? { ...base } : {};
      await Promise.all(collections.map(async name => {
        const lower = sameProgram ? previous.versions[name] : 0;
        const upper = head.versions[name];
        if (upper <= lower) return;
        const group = collection(userDocument, "programs", head.program, name);
        const snapshot = await getDocsFromServer(lower ? query(group, where("version", ">", lower)) : group);
        // A manifest version must still be represented by at least one row (including tombstones).
        let newest = 0;
        for (const entry of snapshot.docs) {
          const recordKey = `${name}/${entry.id}`;
          const data = entry.data();
          const payload = decode(recordKey, data, upper, lower);
          newest = Math.max(newest, data.version);
          if (payload === null) delete records[recordKey];
          else records[recordKey] = payload;
        }
        if (newest !== upper) throw new CloudDataError("Облачная программа сохранена не полностью");
      }));
      return records;
    },
    async deletedRecords(head) {
      if (!head) return [];
      const names = await Promise.all(["results", "exercises", "maxima"].map(async name => {
        if (!head.versions[name]) return [];
        const group = collection(userDocument, "programs", head.program, name);
        const snapshot = await getDocsFromServer(query(group, where("payload", "==", null)));
        return snapshot.docs.map(entry => {
          const recordName = `${name}/${entry.id}`;
          decode(recordName, entry.data(), head.versions[name], 0);
          return recordName;
        });
      }));
      return names.flat();
    },
    async commit(expected, program, records, replace, operation, isCurrent) {
      if (replace) await stage(expected, program, records, isCurrent);
      return runTransaction(database, async transaction => {
        const current = await checkManifest(transaction, expected, isCurrent);
        const revision = (current?.revision ?? 0) + 1;
        const versions = replace ? Object.fromEntries(collections.map(name => [name, 0])) : { ...current.versions };
        for (const [name, value] of Object.entries(records)) {
          const group = name.split("/", 1)[0];
          versions[group] = replace ? 1 : revision;
          if (!replace) transaction.set(reference(program, name), encode(name, value, revision));
        }
        const receipts = [...(current?.receipts ?? []), operation].slice(-receiptLimit);
        const updated = { schema: 1, revision, program, versions, receipts };
        transaction.set(manifestReference, updated);
        return updated;
      }, { maxAttempts: 3 });
    }

  };
}

export function initializeFirebase() {
  const { firebaseConfig, firebaseEmulators } = configuration;
  const frontend = initializeApp(firebaseConfig);
  const auth = initializeAuth(frontend, {
    persistence: [indexedDBLocalPersistence, browserLocalPersistence],
    popupRedirectResolver: browserPopupRedirectResolver
  });
  const database = getFirestore(frontend);
  if (firebaseEmulators) {
    const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
    if (!isLocal || !firebaseConfig.projectId.startsWith("demo-")) throw new Error("Эмуляторы доступны только в локальном demo-проекте");
    connectAuthEmulator(auth, `http://127.0.0.1:${firebaseEmulators.auth}`, { disableWarnings: true });
    connectFirestoreEmulator(database, "127.0.0.1", firebaseEmulators.firestore);
  }

  return {
    watchUser: (next, error) => onAuthStateChanged(auth, next, error),
    emailSignIn: (email, password) => signInWithEmailAndPassword(auth, email, password),
    register: (email, password) => createUserWithEmailAndPassword(auth, email, password),
    googleSignIn: () => signInWithPopup(auth, new GoogleAuthProvider()),
    sendVerification: user => sendEmailVerification(user),
    async linkGoogle(user) {
      if (auth.currentUser?.uid !== user.uid || !user.emailVerified) throw new CloudChangedError();
      return linkWithPopup(user, new GoogleAuthProvider());
    },
    async resetPassword(email) {
      try {
        await sendPasswordResetEmail(auth, email);
      } catch (failure) {
        if (failure?.code !== "auth/user-not-found") throw failure;
      }
    },
    signOut: () => signOut(auth),
    async refreshUser(user) {
      await reload(user);
      if (user.emailVerified) await getIdToken(user, true);
      return user;
    },
    cloudFor: userId => createFirestoreAdapter(database, userId, () => auth.currentUser?.uid === userId)
  };
}
