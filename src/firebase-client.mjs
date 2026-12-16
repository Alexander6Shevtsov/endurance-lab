import { initializeApp } from "https://www.gstatic.com/firebasejs/12.7.0/firebase-app.js";
import {
  browserLocalPersistence, browserPopupRedirectResolver, connectAuthEmulator, createUserWithEmailAndPassword,
  getIdTokenResult, GoogleAuthProvider, indexedDBLocalPersistence, initializeAuth, linkWithPopup, onAuthStateChanged, reload,
  sendEmailVerification, sendPasswordResetEmail, signInWithEmailAndPassword, signInWithPopup, signOut
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-auth.js";
import {
  collection, connectFirestoreEmulator, doc as firestoreDocument, getDocFromServer, getDocsFromServer, getFirestore, onSnapshot,
  documentId, limit, orderBy, query, runTransaction, startAfter, where
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";
import * as configuration from "./firebase-config.mjs";
import { canonicalJSON, collections, parseRecordPayload, recordPayload, validateRecord } from "./app-data.mjs";
import { CloudChangedError, CloudDataError, CloudManifestError } from "./sync.mjs";
import { assertCleanupPreview, cleanupBackup, cleanupPageSize, cleanupRecordLimit, obsoleteGeneration, previewGeneration } from "./cloud-cleanup.mjs";

const maximumBatchPayload = 4_000_000;
const encoder = new TextEncoder();
const programPattern = /^[a-f0-9-]{36}_[a-f0-9]{32}$/;
const operationPattern = /^[a-f0-9-]{36}$/;
const receiptLimit = 32;
const supportedSchemas = [1, 2, 3];
const writeSchema = 3;

function readManifest(snapshot) {
  if (!snapshot.exists()) return null;
  const { schema, program, revision, versions, receipts = [] } = snapshot.data();
  if (!supportedSchemas.includes(schema) || typeof program !== "string" || !programPattern.test(program) ||
      !Number.isSafeInteger(revision) || revision < 1 || !versions || !Array.isArray(receipts) || receipts.length > receiptLimit ||
      !receipts.every(receipt => typeof receipt === "string" && operationPattern.test(receipt)) ||
      !collections.every(name => Number.isSafeInteger(versions[name]) && versions[name] >= 0 && versions[name] <= revision)) {
    throw new CloudManifestError("Неверная версия облачной программы");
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
  const generation = program => firestoreDocument(userDocument, "programs", program);
  const reference = (program, name) => firestoreDocument(userDocument, "programs", program, ...name.split("/"));

  function checkScope(isCurrent) {
    if (!isCurrent() || !signedIn()) throw new CloudChangedError();
  }

  async function checkManifest(transaction, expected, isCurrent) {
    checkScope(isCurrent);
    const current = readManifest(await transaction.get(manifestReference));
    if ((current?.revision ?? 0) !== (expected?.revision ?? 0) || current?.program !== expected?.program || current?.schema !== expected?.schema) {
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
    const checkpoint = generation(program);
    const metadata = { state: "staging", baseRevision: expected?.revision ?? 0, baseProgram: expected?.program ?? null };
    const chunks = chunksFor(records);
    let completed = 0;
    while (completed < chunks.length) {
      const nextChunk = completed;
      completed = await runTransaction(database, async transaction => {
        const current = await checkManifest(transaction, expected, isCurrent);
        if (current?.program === program) throw new CloudChangedError();
        const snapshot = await transaction.get(checkpoint);
        checkScope(isCurrent);
        const existing = snapshot.data();
        if (existing?.state && (existing.state !== metadata.state || existing.baseRevision !== metadata.baseRevision ||
            existing.baseProgram !== metadata.baseProgram)) throw new CloudChangedError();
        const cursor = existing?.chunks ?? 0;
        if (!Number.isInteger(cursor) || cursor < nextChunk || cursor > chunks.length) throw new Error("Повреждена очередь загрузки");
        if (cursor > nextChunk) return cursor;
        for (const [name, encoded] of chunks[cursor]) transaction.set(reference(program, name), encoded);
        transaction.set(checkpoint, { ...metadata, chunks: cursor + 1 });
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
        let head;
        try {
          head = readManifest(snapshot);
        } catch (failure) {
          error(failure);
          return;
        }
        next(head, true);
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
    async previewCleanup(cursor, isCurrent) {
      checkScope(isCurrent);
      const head = readManifest(await getDocFromServer(manifestReference));
      const programs = collection(userDocument, "programs");
      const page = await getDocsFromServer(query(programs, orderBy(documentId()), ...(cursor ? [startAfter(cursor)] : []), limit(cleanupPageSize + 1)));
      const candidates = [];
      const entries = page.docs.slice(0, cleanupPageSize);
      for (const entry of entries) {
        checkScope(isCurrent);
        const metadata = entry.data();
        if (!programPattern.test(entry.id) || !obsoleteGeneration(metadata, head) || entry.id === head.program) continue;
        const records = {};
        let eligible = true;
        for (const name of collections) {
          const group = collection(entry.ref, name);
          const remaining = cleanupRecordLimit + 1 - Object.keys(records).length;
          const historyProbe = metadata.state === "published" && name !== "profile";
          const snapshot = await getDocsFromServer(query(group, limit(historyProbe ? 1 : remaining)));
          if (historyProbe && !snapshot.empty) {
            eligible = false;
            break;
          }
          for (const item of snapshot.docs) records[`${name}/${item.id}`] = item.data();
          if (Object.keys(records).length > cleanupRecordLimit) {
            eligible = false;
            break;
          }
        }
        if (!eligible) continue;
        const active = {};
        if (metadata.state === "staging" && Object.keys(records).some(name => !name.startsWith("profile/"))) {
          await Promise.all(Object.keys(records).map(async name => {
            const original = await getDocFromServer(reference(head.program, name));
            active[name] = original.data();
          }));
        }
        const candidate = previewGeneration(entry.id, metadata, head, records, active);
        if (!candidate) continue;
        const decodeBackup = (name, data) => decode(name, data, head.revision, 0);
        // Verify the exact rows before offering an archive or deletion.
        try {
          const backup = cleanupBackup(candidate, decodeBackup);
          candidates.push({ ...candidate, backup, operation: crypto.randomUUID() });
        } catch (failure) {
          if (!(failure instanceof CloudDataError || failure instanceof CloudChangedError)) throw failure;
        }
      }
      checkScope(isCurrent);
      return { candidates, cursor: page.docs.length > cleanupPageSize ? entries.at(-1).id : null };
    },
    async confirmCleanup(preview, isCurrent) {
      checkScope(isCurrent);
      if (!programPattern.test(preview.program) || !operationPattern.test(preview.operation)) throw new CloudChangedError();
      return runTransaction(database, async transaction => {
        checkScope(isCurrent);
        const current = readManifest(await transaction.get(manifestReference));
        const target = generation(preview.program);
        const metadata = (await transaction.get(target)).data();
        if (metadata?.state === "deleted" && metadata.operation === preview.operation) return metadata.count;
        assertCleanupPreview(preview, current, metadata);
        const names = Object.keys(preview.records);
        const records = {};
        const active = {};
        for (const name of names) {
          records[name] = (await transaction.get(reference(preview.program, name))).data();
          if (!records[name] || canonicalJSON(records[name]) !== canonicalJSON(preview.records[name])) throw new CloudChangedError();
          if (preview.history) active[name] = (await transaction.get(reference(current.program, name))).data();
        }
        if (!previewGeneration(preview.program, metadata, current, records, active)) throw new CloudChangedError();
        checkScope(isCurrent);
        for (const name of names) transaction.delete(reference(preview.program, name));
        transaction.set(target, { state: "deleted", operation: preview.operation, count: names.length });
        return names.length;
      }, { maxAttempts: 3 });
    },
    async commit(expected, program, records, replace, operation, isCurrent) {
      if (replace) await stage(expected, program, records, isCurrent);
      return runTransaction(database, async transaction => {
        const current = await checkManifest(transaction, expected, isCurrent);
        const revision = (current?.revision ?? 0) + 1;
        if (replace) {
          const checkpoint = generation(program);
          const target = await transaction.get(checkpoint);
          checkScope(isCurrent);
          const metadata = target.data();
          if (current?.program === program || (metadata?.state && (metadata.state !== "staging" ||
              metadata.baseRevision !== (expected?.revision ?? 0) || metadata.baseProgram !== (expected?.program ?? null)))) {
            throw new CloudChangedError();
          }
          transaction.set(checkpoint, { state: "published", publishedRevision: revision, chunks: metadata?.chunks ?? 0 });
        }
        const versions = replace ? Object.fromEntries(collections.map(name => [name, 0])) : { ...current.versions };
        for (const [name, value] of Object.entries(records)) {
          const group = name.split("/", 1)[0];
          versions[group] = replace ? 1 : revision;
          if (!replace) transaction.set(reference(program, name), encode(name, value, revision));
        }
        const receipts = [...(current?.receipts ?? []), operation].slice(-receiptLimit);
        const updated = { schema: writeSchema, revision, program, versions, receipts };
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
    persistence: [indexedDBLocalPersistence, browserLocalPersistence]
  });
  auth.languageCode = "ru";
  const emailActionSettings = {
    url: "https://alexander6shevtsov.github.io/endurance-lab/",
    handleCodeInApp: false
  };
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
    googleSignIn: () => signInWithPopup(auth, new GoogleAuthProvider(), browserPopupRedirectResolver),
    sendVerification: user => sendEmailVerification(user, emailActionSettings),
    async linkGoogle(user) {
      if (auth.currentUser?.uid !== user.uid || !user.emailVerified) throw new CloudChangedError();
      return linkWithPopup(user, new GoogleAuthProvider(), browserPopupRedirectResolver);
    },
    async resetPassword(email) {
      try {
        await sendPasswordResetEmail(auth, email, emailActionSettings);
      } catch (failure) {
        if (failure?.code !== "auth/user-not-found") throw failure;
      }
    },
    signOut: () => signOut(auth),
    async verifiedAccess(user, refresh = false) {
      if (auth.currentUser?.uid !== user.uid) return false;
      if (refresh) await reload(user);
      if (!user.emailVerified) return false;
      const { claims } = await getIdTokenResult(user, refresh);
      return auth.currentUser?.uid === user.uid && claims.email_verified === true;
    },
    cloudFor: userId => createFirestoreAdapter(database, userId, () => auth.currentUser?.uid === userId && auth.currentUser.emailVerified)
  };
}
