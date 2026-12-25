import assert from "node:assert/strict";
import { test } from "node:test";
import { initialApplication } from "../src/initial.mjs";
import { createTraining } from "../src/training.mjs";

test("Control completion counts recorded tasks independently of accepted maxima", () => {
  const application = initialApplication();
  application.baseline = { pulls: 25, pushes: 36, squats: 80 };
  const day = (index, exercise) => ({ index, tasks: [{ taskId: `test_${exercise}`, exercise, test: true, bandCode: "off", variant: exercise === "pulls" ? application.settings.technique : "bodyweight", target: 0 }] });
  application.plans = [{ index: 0, testWeek: true, adaptation: { revision:22 }, days: [day(0,"pulls"),day(1,"pushes"),day(2,"squats")] }];
  const training = createTraining(() => application);
  assert.equal(training.summaryForWeek(0).taskCount,3);
  for(const [index, exercise, amount, pain] of [[0,"pulls",28,false],[1,"pushes",40,false],[2,"squats",90,true]]) {
    const taskId = `test_${exercise}`;
    application.logs[`0-${index}`] = { saved:true, pain, exertion:9, checks:{[taskId]:true}, actual:{[taskId]:amount}, taskFeedback:{[taskId]:{uninterrupted:true}} };
    const summary = training.summaryForWeek(0);
    assert.equal(summary.checkedCount,index+1);
    assert.equal(summary.taskCount,3);
    assert.equal(summary.finished,index+1);
    assert.equal(summary.volumeRatio,1);
  }
  assert.deepEqual(training.currentMaxima(),{pulls:28,pushes:40,squats:80});
});
