import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm as removePath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTraining } from "../src/training.mjs";
import { initialApplication } from "../src/initial.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const readGit = (...argumentsList) => execFileSync("git", argumentsList, { cwd: project, encoding: "utf8" });
const baseline = readGit("rev-parse", "--verify", "--end-of-options", `${process.argv[2] ?? "origin/main"}^{commit}`).trim();
const files = readGit("ls-tree", "-r", "--name-only", baseline).split("\n");

function legacyTraining(html) {
  const section = (start, endMarker) => {
    const first = html.indexOf(start);
    const last = html.indexOf(endMarker, first);
    assert.ok(first >= 0 && last > first, `Missing legacy section ${start} in ${baseline}`);
    return html.slice(first, last);
  };
  return new Function("application", section("const exerciseInfo", "const stepLabels") +
    section("function localISOString", "function updateDatePreview") +
    section("function addDays", "function loadApplication") +
    section("function currentMaxima", "function renderMetricCards") +
    "return {generateWeek,summaryForWeek,estimateNextAdjustment,currentMaxima,maximumHistory};");
}

async function baselineTraining() {
  if (!files.includes("src/training.mjs")) return legacyTraining(readGit("show", `${baseline}:index.html`));
  const folder = await mkdtemp(join(tmpdir(), "endurance-training-"));
  try {
    for (const filename of ["training.mjs", "shared.mjs"]) {
      await writeFile(join(folder, filename), readGit("show", `${baseline}:src/${filename}`));
    }
    const original = await import(pathToFileURL(join(folder, "training.mjs")));
    return application => original.createTraining(() => application);
  } finally {
    await removePath(folder, { recursive: true, force: true });
  }
}

const original = await baselineTraining();

for (const crossfitDays of [[], [1,3,5], [0,1,2,4,6]]) {
  for (const technique of ["strict", "butterfly"]) {
    const application = initialApplication();
    application.settings = {...application.settings, startDate: "2026-03-08", crossfitDays, technique};
    application.baseline = { pulls: 18, pushes: 42, squats: 80 };
    application.strictPulls = 9;
    const before = original(application);
    const after = createTraining(() => application);
    let adjustment = 1;
    let rationale = "Стартовая неделя";
    for (let weekIndex = 0; weekIndex < 64; weekIndex++) {
      const expected = before.generateWeek(weekIndex, adjustment, rationale, undefined, { pain: weekIndex % 11 === 0 });
      assert.deepEqual(after.generateWeek(weekIndex, adjustment, rationale, undefined, { pain: weekIndex % 11 === 0 }), expected);
      application.plans.push(expected);
      for (const dayInfo of expected.days.filter(item => item.tasks.length)) {
        application.logs[`${weekIndex}-${dayInfo.index}`] = {
          saved: true,
          checks: Object.fromEntries(dayInfo.tasks.map(task => [task.taskId, true])),
          actual: Object.fromEntries(dayInfo.tasks.map(task => [task.taskId, task.test ? 20 + weekIndex : task.target])),
          pain: weekIndex % 11 === 0, exertion: weekIndex % 3 ? 7 : 9
        };
      }
      const summary = before.summaryForWeek(weekIndex);
      assert.deepEqual(after.summaryForWeek(weekIndex), summary);
      const next = before.estimateNextAdjustment(expected, summary);
      assert.deepEqual(after.estimateNextAdjustment(expected, summary), next);
      adjustment = next.adjustment;
      rationale = next.rationale;
    }
    assert.deepEqual(after.currentMaxima(), before.currentMaxima());
    assert.deepEqual(after.maximumHistory(), before.maximumHistory());
  }
}
process.stdout.write(`384 training weeks match ${baseline.slice(0, 7)} across six scenarios.\n`);
