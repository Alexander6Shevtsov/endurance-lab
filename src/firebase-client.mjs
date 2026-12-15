import { initializeApp } from "https://www.gstatic.com/firebasejs/12.7.0/firebase-app.js";
import {
  browserLocalPersistence, browserPopupRedirectResolver, connectAuthEmulator, createUserWithEmailAndPassword,
  getIdToken, GoogleAuthProvider, indexedDBLocalPersistence, initializeAuth, onAuthStateChanged, reload,
  sendEmailVerification, sendPasswordResetEmail, signInWithEmailAndPassword, signInWithPopup, signOut
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-auth.js";
import {
  collection, connectFirestoreEmulator, doc as firestoreDocument, getDocFromServer, getDocsFromServer, getFirestore, onSnapshot,
  query, runTransaction, where, writeBatch
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";
import * as configuration from "./firebase-config.mjs";
import { collections, validateRecord } from "./app-data.mjs";
import { CloudChangedError } from "./sync.mjs";

const maximumPayload = 192_000;
const maximumBatchPayload = 4_000_000;
const encoder = new TextEncoder();
const programPattern = /^[a-f0-9-]{36}_[a-f0-9]{32}$/;

function readManifest(snapshot) {
  if (!snapshot.exists()) return null;
  const { schema, program, revision, versions } = snapshot.data();
  if (schema !== 1 || typeof program !== "string" || !programPattern.test(program) ||
      !Number.isSafeInteger(revision) || revision < 1 || !versions ||
      !collections.every(name => Number.isSafeInteger(versions[name]) && versions[name] >= 0 && versions[name] <= revision)) {
    throw new Error("Неверная версия облачной программы");
  }
  return { schema, program, revision, versions: Object.fromEntries(collections.map(name => [name, versions[name]])) };
}

function encode(name, value, version) {
  const validated = value === null ? null : validateRecord(name, value);
  const payload = validated === null ? null : JSON.stringify(validated);
  if (payload !== null && encoder.encode(payload).length > maximumPayload) throw new Error("Слишком большая облачная запись");
  return { version, payload };
}

function decode(name, data, upper, lower) {
  const { version, payload } = data;
  if (!Number.isSafeInteger(version) || version < 1 || version <= lower) throw new Error("Неверная версия облачной записи");
  if (version > upper) throw new CloudChangedError();
  if (payload === null) return null;
  if (typeof payload !== "string" || encoder.encode(payload).length > maximumPayload) throw new Error("Неверный размер облачной записи");
  return validateRecord(name, JSON.parse(payload));
}

function cloudFor(database, userId) {
  const userDocument = firestoreDocument(database, "users", userId);
  const manifestReference = firestoreDocument(userDocument, "profile", "current");
  const reference = (program, name) => firestoreDocument(userDocument, "programs", program, ...name.split("/"));

  async function stage(program, records) {
    let batch = writeBatch(database);
    let count = 0;
    let size = 0;
    for (const [name, value] of Object.entries(records)) {
      const encoded = encode(name, value, 1);
      const bytes = encoder.encode(encoded.payload ?? "").length;
      if (count === 100 || size + bytes > maximumBatchPayload) {
        await batch.commit();
        batch = writeBatch(database);
        count = 0;
        size = 0;
      }
      batch.set(reference(program, name), encoded);
      count++;
      size += bytes;
    }
    if (count) await batch.commit();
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
        if (newest !== upper) throw new Error("Облачная программа сохранена не полностью");
      }));
      return records;
    },
    async commit(expected, program, records, replace) {
      if (replace) await stage(program, records);
      return runTransaction(database, async transaction => {
        const current = readManifest(await transaction.get(manifestReference));
        if ((current?.revision ?? 0) !== (expected?.revision ?? 0) || current?.program !== expected?.program) throw new CloudChangedError();
        const revision = (current?.revision ?? 0) + 1;
        const versions = replace ? Object.fromEntries(collections.map(name => [name, 0])) : { ...current.versions };
        for (const [name, value] of Object.entries(records)) {
          const group = name.split("/", 1)[0];
          versions[group] = replace ? 1 : revision;
          if (!replace) transaction.set(reference(program, name), encode(name, value, revision));
        }
        const updated = { schema: 1, revision, program, versions };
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
    resetPassword: email => sendPasswordResetEmail(auth, email),
    signOut: () => signOut(auth),
    async refreshUser(user) {
      await reload(user);
      if (user.emailVerified) await getIdToken(user, true);
      return user;
    },
    cloudFor: userId => cloudFor(database, userId)
  };
}
