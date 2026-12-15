import { canonicalJSON, fromRecords } from "./app-data.mjs";
import { CloudChangedError } from "./sync.mjs";

export const cleanupPageSize = 10;
export const cleanupRecordLimit = 40;
const cleanupByteLimit = 3_000_000;
const encoder = new TextEncoder();
const historyRecord = name => !name.startsWith("profile/");

export function obsoleteGeneration(metadata, head) {
  if (!head) return false;
  if (metadata?.state === "published") {
    return Number.isSafeInteger(metadata.publishedRevision) && metadata.publishedRevision >= 1 && metadata.publishedRevision < head.revision;
  }
  return metadata?.state === "staging" && Number.isSafeInteger(metadata.baseRevision) &&
    metadata.baseRevision >= 0 && metadata.baseRevision < head.revision;
}

export function previewGeneration(program, metadata, head, records, activeRecords) {
  if (program === head?.program || !obsoleteGeneration(metadata, head)) return null;
  const names = Object.keys(records);
  const history = names.some(historyRecord);
  if (!names.length || names.length > cleanupRecordLimit || encoder.encode(JSON.stringify(records)).length > cleanupByteLimit) return null;
  if (history && (metadata.state !== "staging" || names.some(name => !activeRecords[name] ||
      records[name].payload === null || records[name].payload !== activeRecords[name].payload))) return null;
  return { program, metadata, revision: head.revision, active: head.program, records, history };
}

export function assertCleanupPreview(preview, head, metadata) {
  if (head?.program !== preview.active || head?.revision !== preview.revision || preview.program === head?.program ||
      !obsoleteGeneration(metadata, head) || canonicalJSON(metadata) !== canonicalJSON(preview.metadata)) throw new CloudChangedError();
}

export function cleanupBackup(preview, decode) {
  const records = {};
  for (const [name, data] of Object.entries(preview.records)) {
    const value = decode(name, data);
    if (value !== null) records[name] = value;
  }
  try {
    return fromRecords(records);
  } catch {
    // An interrupted import can contain only part of a program. Keep all raw rows in its archive.
    return null;
  }
}
