import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCleanupPreview, cleanupBackup, previewGeneration } from "../src/cloud-cleanup.mjs";
import { CloudChangedError } from "../src/sync.mjs";

const head = { program: "active", revision: 5 };
const published = { state: "published", publishedRevision: 3 };
const staging = { state: "staging", baseRevision: 3, baseProgram: "old" };
const settings = { "profile/goals": { payload: '{"pulls":45,"pushes":60,"squats":90}', version: 1 } };
const history = { ...settings, "results/0-1": { payload: '{"saved":true}', version: 1 } };

test("Очистка защищает активное поколение, живой импорт, архив с историей и поколения прежнего формата", () => {
  assert.equal(previewGeneration("active", published, head, settings, {}), null);
  assert.equal(previewGeneration("archive", published, head, history, history), null);
  assert.equal(previewGeneration("pending", { ...staging, baseRevision: 5 }, head, settings, {}), null);
  assert.equal(previewGeneration("legacy", { chunks: 1 }, head, settings, {}), null);
  assert.ok(previewGeneration("old-settings", published, head, settings, {}));
});

test("Очистка устаревшего импорта допускает только дубликаты истории и перепроверяет подтверждённый снимок", () => {
  assert.equal(previewGeneration("staging", staging, head, history, settings), null);
  const proof = previewGeneration("staging", staging, head, history, history);
  assert.ok(proof.history);
  assert.doesNotThrow(() => assertCleanupPreview(proof, head, staging));
  assert.throws(() => assertCleanupPreview(proof, { ...head, revision: 6 }, staging), CloudChangedError);
  assert.throws(() => assertCleanupPreview(proof, { ...head, program: "staging" }, staging), CloudChangedError);
  assert.throws(() => assertCleanupPreview(proof, head, { ...staging, chunks: 2 }), CloudChangedError);
  const archive = cleanupBackup(previewGeneration("old-settings", published, head, settings, {}), (name, data) => JSON.parse(data.payload));
  assert.equal(archive.settings.goals.pulls, 45);
});
