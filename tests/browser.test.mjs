import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { initialApplication } from "../src/initial.mjs";
import { createTraining } from "../src/training.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dependencies = process.env.ENDURANCE_TEST_TOOLS
  ? createRequire(join(process.env.ENDURANCE_TEST_TOOLS, "package.json"))
  : createRequire(import.meta.url);
const { chromium } = dependencies("playwright-core");
const sdkDirectory = dirname(dependencies.resolve("firebase/package.json"));
const emulatorProject = "demo-endurance-lab";
const firestoreOrigin = "http://127.0.0.1:8189";
const authOrigin = "http://127.0.0.1:9199";
const configSource = `export const firebaseConfig = {
  apiKey: "demo-api-key",
  authDomain: "demo-endurance-lab.firebaseapp.com",
  projectId: "${emulatorProject}",
  appId: "demo-app"
}; export const firebaseEmulators = { auth: 9199, firestore: 8189 };`;

let browser;
let server;
let origin;
let shellCacheProbe = null;
const errors = [];
const legacyCommit = "80adaa0a74a71d0be741d95388c53ac24036fa51";
const versionTwoCommit = "d25dcee";
const legacyCookie = "endurance-test-client";

before(async () => {
  server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, "http://localhost").pathname;
      if (!pathname.startsWith("/endurance-lab/")) {
        response.writeHead(404).end();
        return;
      }
      const filename = pathname.slice("/endurance-lab/".length) || "index.html";
      if (shellCacheProbe && filename === "index.html" && new URL(request.url, "http://localhost").searchParams.has("shell-cache-probe")) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
          .end("<!doctype html><title>Offline shell cache probe</title>");
        return;
      }
      if (shellCacheProbe && filename === "src/app.mjs") {
        shellCacheProbe.requests++;
        if (shellCacheProbe.priming) {
          response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=86400" })
            .end("/* stale-http-cache-probe */");
          return;
        }
      }
      let body;
      if (filename === "src/firebase-config.mjs") {
        body = configSource;
      } else if (/^firebase-sdk\/firebase-(app|auth|firestore)\.js$/.test(filename)) {
        body = await readFile(join(sdkDirectory, filename.split("/").at(-1)), "utf8");
      } else if (request.headers.cookie?.split(";").some(entry => [`${legacyCookie}=v1`, `${legacyCookie}=v2`].includes(entry.trim())) &&
          /^(?:index\.html|src\/[a-z-]+\.mjs)$/.test(filename)) {
        const source = request.headers.cookie.split(";").some(entry => entry.trim() === `${legacyCookie}=v2`) ? versionTwoCommit : legacyCommit;
        body = execFileSync("git", ["show", `${source}:${filename}`], { cwd: root, encoding: "utf8" });
      } else {
        const path = resolve(root, filename);
        if (relative(root, path).startsWith("..")) throw new Error("Forbidden path");
        body = await readFile(path, "utf8");
      }
      body = body.replaceAll("https://www.gstatic.com/firebasejs/12.7.0/", `http://${request.headers.host}/endurance-lab/firebase-sdk/`);
      response.writeHead(200, {
        "Content-Type": filename.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
        "Cache-Control": "no-store"
      }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}/endurance-lab/`;
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ["--no-sandbox"]
  });
});

after(async () => {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
  assert.deepEqual(errors, [], "Необработанные ошибки браузера");
});

async function pageFor(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  return page;
}

function action(page, name, extra = "") {
  return page.locator(`[data-action="${name}"]${extra}`).first();
}

function accountAction(page, name) {
  return page.locator(`[data-account="${name}"]`);
}

async function until(page, selector, expected) {
  await page.waitForFunction(({ selector, expected }) => {
    const element = document.querySelector(selector);
    return element?.value === expected || element?.textContent === expected || element?.dataset.state === expected;
  }, { selector, expected }, { timeout: 25_000 });
}

async function accountMenu(page) {
  if (!await page.locator("#accountDialog").isVisible()) await page.locator("#accountTrigger").click();
}

async function closeAccount(page) {
  if (await page.locator("#accountDialog").isVisible()) await accountAction(page, "close").click();
}

async function preparePlan(page, goal = "106", extraCrossfit = false) {
  await action(page, "navigate", '[data-index="1"]').click();
  await page.locator("#goal_pulls").fill(goal);
  await page.locator("#goalStartDate").fill("2026-03-02");
  if (extraCrossfit) await page.locator('input[name="crossfitDay"][value="0"]').check();
  await action(page, "continue-to-maxima").click();
  await page.locator("#baseline_pulls").fill("18");
  await page.locator("#baseline_pushes").fill("42");
  await page.locator("#baseline_squats").fill("80");
  await page.locator("#baseline_strictPulls").fill("6");
  await action(page, "calculate-first-week").click();
  await action(page, "generate-next").waitFor();
}

async function trainingDay(page, position = 0) {
  let count = 0;
  for (const chip of await page.locator(".day-chip").all()) {
    await selectDay(page, chip);
    if (await page.locator("#sessionNotes").isVisible()) {
      if (position === count) return;
      count++;
    }
  }
  assert.fail("Профильная тренировка не найдена");
}

async function selectDay(page, chip) {
  const index = await chip.getAttribute("data-index");
  if (await chip.getAttribute("aria-pressed") !== "true") await chip.click();
  await page.locator(`.day-chip[data-index="${index}"][aria-pressed="true"]`).waitFor();
}

async function saveResult(page, note, amount = "13") {
  const check = page.locator("[data-task-check]").first();
  if (!await check.isChecked()) await check.check();
  await page.locator("[data-task-actual]").first().fill(amount);
  await page.locator("#sessionExertion").selectOption("7");
  await page.locator("#sessionNotes").fill(note);
  const draft = await page.locator("#sessionNotes").elementHandle();
  try {
    await action(page, "save-session").click();
    // An already-saved session still displays the old badge while the IndexedDB write is pending.
    await page.waitForFunction(({ draft, note }) => {
      const field = document.getElementById("sessionNotes");
      return field && field !== draft && field.value === note;
    }, { draft, note });
    await page.getByText("✓ Результат записан").waitFor();
  } finally {
    await draft.dispose();
  }
}

async function signUp(page, email, password) {
  await accountMenu(page);
  await accountAction(page, "register").click();
  await page.locator("#accountEmail").fill(email);
  await page.locator("#accountPassword").fill(password);
  await page.getByRole("button", { name: "Создать аккаунт" }).click();
  await until(page, "#syncStatus", "verify");
  await page.getByText("Письмо с подтверждением отправлено.").waitFor();
}

async function signIn(page, email, password) {
  await accountMenu(page);
  await page.locator("#accountEmail").fill(email);
  await page.locator("#accountPassword").fill(password);
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await until(page, "#syncStatus", "synced");
  await closeAccount(page);
}

async function postAuth(pathname, payload) {
  const response = await fetch(`${authOrigin}/identitytoolkit.googleapis.com/v1/${pathname}?key=demo-api-key`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
}

async function oobCode(email, type) {
  const response = await fetch(`${authOrigin}/emulator/v1/projects/${emulatorProject}/oobCodes`);
  assert.ok(response.ok);
  const { oobCodes } = await response.json();
  const entry = oobCodes.findLast(entry => entry.email === email && entry.requestType === type);
  assert.ok(entry, `Письмо ${type} для тестового аккаунта не найдено`);
  return entry.oobCode;
}

test("Локальная программа, тренировки, JSON, мобильная ширина и запуск без сети", { timeout: 75_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true });
  const page = await pageFor(context);
  await page.clock.setFixedTime(new Date("2026-03-09T12:00:00Z"));
  await page.goto(origin);
  await action(page, "navigate", '[data-index="1"]').click();
  await page.locator("#goal_pulls").fill("0");
  await action(page, "continue-to-maxima").click();
  await page.locator("#goalValidationMessage").waitFor();
  await preparePlan(page, "106", true);
  await trainingDay(page);
  await saveResult(page, "Локальный результат");
  await action(page, "edit-maxima").click();
  await page.locator("#max_pulls").fill("21");
  await action(page, "save-maxima").click();
  await page.locator(".metric-value").filter({ hasText: /^21\s*\/\s*106$/ }).waitFor();

  for (const chip of await page.locator(".day-chip").all()) {
    await selectDay(page, chip);
    if (await page.locator("#recoveryComplete").isVisible()) break;
  }
  await page.locator("#recoveryComplete").check();
  await action(page, "save-recovery").click();
  await action(page, "add-custom").click();
  await page.locator("#customExercise").selectOption("other");
  await page.locator("#customOther").fill("Тяга");
  await action(page, "save-custom").click();
  await page.getByText("Тяга", { exact: true }).waitFor();
  await action(page, "edit-custom").click();
  await page.locator("#customOther").fill("Тяга с резинкой");
  await action(page, "save-custom").click();
  await page.getByText("Тяга с резинкой", { exact: true }).waitFor();

  for (const chip of await page.locator(".day-chip").all()) {
    await selectDay(page, chip);
    if (await page.getByText("Сегодня CrossFit без дополнительной профильной тренировки. Заполнять результаты WOD не нужно.").isVisible()) break;
  }
  await page.getByText("Сегодня CrossFit без дополнительной профильной тренировки. Заполнять результаты WOD не нужно.").waitFor();
  assert.equal(await page.locator("#wodState").count(), 0);
  await action(page, "generate-next").click();
  await action(page, "confirm-pending").click();
  await page.getByText(/НЕДЕЛЯ 02/).first().waitFor();
  await action(page, "previous-week").click();
  await action(page, "edit-date").click();
  await page.locator("#goalStartDate").fill("2026-03-03");
  await action(page, "continue-to-maxima").click();
  await action(page, "confirm-pending").click();
  await action(page, "export-backup").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => { window.print = () => { document.body.dataset.printed = "true"; }; });
  await action(page, "print-plan").click();
  await page.locator('body[data-printed="true"]').waitFor();
  await page.getByText("История и график прогресса").click();
  await page.getByRole("img", { name: /График подтверждённых максимумов/ }).waitFor();

  const downloadEvent = page.waitForEvent("download");
  await action(page, "export-backup").click();
  const exported = JSON.parse(await readFile(await (await downloadEvent).path(), "utf8"));
  assert.equal(exported.plans.length, 2);
  assert.equal(exported.plans[0].startDate, "2026-03-03");
  assert.ok(Object.values(exported.logs).some(item => item.notes === "Локальный результат"));
  assert.ok(Object.values(exported.customSessions).flat().some(item => item.label === "Тяга с резинкой"));
  assert.equal(exported.manualMaxima.find(item => item.key === "pulls").amount, 21);

  await action(page, "reset-all").click();
  await action(page, "confirm-pending").click();
  await page.getByRole("heading", { name: /Нужно больше повторений/ }).waitFor();
  await page.locator("#backupFile").setInputFiles({
    name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(exported))
  });
  await action(page, "confirm-pending").click();
  await action(page, "edit-maxima").waitFor();
  const malicious = structuredClone(exported);
  malicious.plans[0].days[0].tasks = [{ taskId: '"><script>', exercise: "pulls", sets: 1, reps: 1 }];
  await page.locator("#backupFile").setInputFiles({
    name: "invalid.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(malicious))
  });
  await page.getByText("Не удалось прочитать резервную копию. Проверь формат файла.").waitFor();

  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await context.setOffline(true);
  await page.reload();
  await action(page, "edit-maxima").waitFor();
  await until(page, "#syncStatus", "local");
  await context.close();
});

test("Auth и Firestore на двух устройствах, миграция, конфликты, офлайн и правила", { timeout: 160_000 }, async () => {
  const firstDevice = await browser.newContext();
  const secondDevice = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 840 } });
  let first = await pageFor(firstDevice);
  const second = await pageFor(secondDevice);
  const suffix = Date.now();
  const email = `athlete-${suffix}@example.test`;
  const otherEmail = `different-${suffix}@example.test`;
  const password = "SyntheticPass123";
  await first.goto(origin);
  await preparePlan(first);
  await trainingDay(first);
  await saveResult(first, "Переносимая тренировка");
  await signUp(first, email, password);
  assert.equal(await first.locator('[data-action="navigate"][data-index="3"]').isDisabled(), true);
  await postAuth("accounts:update", { oobCode: await oobCode(email, "VERIFY_EMAIL") });
  await accountAction(first, "verify").click();
  await until(first, "#syncStatus", "synced");
  await accountAction(first, "migrate").click();
  await first.getByRole("heading", { name: "Скопировать локальный прогресс?" }).waitFor();
  await accountAction(first, "cancel-migration").click();
  assert.equal(await first.locator('[data-action="navigate"][data-index="3"]').isDisabled(), true);
  await accountAction(first, "migrate").click();
  await accountAction(first, "confirm-migration").click();
  await until(first, "#syncStatus", "synced");
  await closeAccount(first);
  await trainingDay(first);
  await until(first, "#sessionNotes", "Переносимая тренировка");
  await first.reload();
  await until(first, "#syncStatus", "synced");
  await first.waitForFunction(async () => Boolean(await caches.match(new URL("./firebase-sdk/firebase-auth.js", location.href))));

  await second.goto(origin);
  await signIn(second, email, password);
  await trainingDay(second);
  await until(second, "#sessionNotes", "Переносимая тренировка");

  await firstDevice.setOffline(true);
  await until(first, "#syncStatus", "offline");
  await trainingDay(first);
  await saveResult(first, "Офлайн версия", "22");
  await first.close();
  first = await pageFor(firstDevice);
  await first.goto(origin);
  await until(first, "#syncStatus", "offline");
  await trainingDay(first);
  await until(first, "#sessionNotes", "Офлайн версия");
  await trainingDay(second);
  await saveResult(second, "Облачная версия", "30");
  await until(second, "#syncStatus", "synced");
  await firstDevice.setOffline(false);
  await until(first, "#syncStatus", "conflict");
  await trainingDay(first);
  await until(first, "#sessionNotes", "Офлайн версия");
  await accountMenu(first);
  const conflictExport = first.waitForEvent("download");
  await accountAction(first, "export-cloud").click();
  const cloudBackup = JSON.parse(await readFile(await (await conflictExport).path(), "utf8"));
  assert.equal(Object.values(cloudBackup.logs).length, 1);
  assert.equal(Object.values(cloudBackup.logs)[0].notes, "Облачная версия");
  await accountAction(first, "keep-cloud").click();
  await until(first, "#syncStatus", "synced");
  await closeAccount(first);
  await until(first, "#sessionNotes", "Облачная версия");

  await firstDevice.setOffline(true);
  await until(first, "#syncStatus", "offline");
  await trainingDay(first, 1);
  await saveResult(first, "Независимая запись", "20");
  await trainingDay(second);
  await saveResult(second, "Актуальное значение", "33");
  await until(second, "#syncStatus", "synced");
  await firstDevice.setOffline(false);
  await until(first, "#syncStatus", "synced");
  await trainingDay(second, 1);
  await until(second, "#sessionNotes", "Независимая запись");

  await firstDevice.setOffline(true);
  await trainingDay(first);
  await saveResult(first, "Подтверждённая локальная версия", "35");
  await trainingDay(second);
  await saveResult(second, "Конкурирующее изменение", "34");
  await until(second, "#syncStatus", "synced");
  await firstDevice.setOffline(false);
  await until(first, "#syncStatus", "conflict");
  await accountMenu(first);
  await accountAction(first, "keep-local").click();
  await until(first, "#syncStatus", "synced");
  await closeAccount(first);
  await until(second, "#sessionNotes", "Подтверждённая локальная версия");

  const owner = await postAuth("accounts:signInWithPassword", { email, password, returnSecureToken: true });
  const documentEndpoint = `${firestoreOrigin}/v1/projects/${emulatorProject}/databases/(default)/documents`;
  const ownPath = `${documentEndpoint}/users/${owner.localId}/profile/current`;
  const request = (url, token, options = {}) => fetch(url, {
    ...options,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers }
  });
  assert.equal((await request(ownPath, owner.idToken)).status, 200);
  assert.equal((await request(ownPath)).status, 403);
  const nested = await (await request(ownPath, owner.idToken)).json();
  const programPath = `${documentEndpoint}/users/${owner.localId}/programs/${nested.fields.program.stringValue}`;
  const logs = await (await request(`${programPath}/results`, owner.idToken)).json();
  assert.equal(logs.documents.length, 2);
  const testWrite = { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields: {} }) };
  assert.equal((await request(`${programPath}/plans/7`, undefined, testWrite)).status, 403);
  assert.equal((await request(`${programPath}/privateData/check`, owner.idToken, testWrite)).status, 200);

  const migrationDevice = await browser.newContext({ serviceWorkers: "block" });
  const migrationPage = await pageFor(migrationDevice);
  const guestBackup = { ...cloudBackup, logs: { "0-6": { saved: true } } };
  await migrationPage.goto(origin);
  await until(migrationPage, "#syncStatus", "local");
  await migrationPage.locator("#backupFile").setInputFiles({
    name: "compatible.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(guestBackup))
  });
  await action(migrationPage, "confirm-pending").click();
  await signIn(migrationPage, email, password);
  await accountMenu(migrationPage);
  await accountAction(migrationPage, "migrate").click();
  await accountAction(migrationPage, "confirm-migration").click();
  await migrationPage.getByText("Копия сохранена. Проверь состояние синхронизации.").waitFor();
  await until(migrationPage, "#syncStatus", "synced");
  const mergedLogs = await (await request(`${programPath}/results`, owner.idToken)).json();
  assert.equal(mergedLogs.documents.length, 3);
  await migrationDevice.close();

  await accountMenu(first);
  await accountAction(first, "sign-out").click();
  await until(first, "#syncStatus", "local");
  await closeAccount(first);
  await trainingDay(first);
  await until(first, "#sessionNotes", "Переносимая тренировка");

  await signUp(first, otherEmail, password);
  await postAuth("accounts:update", { oobCode: await oobCode(otherEmail, "VERIFY_EMAIL") });
  await accountAction(first, "verify").click();
  await until(first, "#syncStatus", "synced");
  assert.equal(await first.locator('[data-action="navigate"][data-index="3"]').isDisabled(), true);
  const other = await postAuth("accounts:signInWithPassword", { email: otherEmail, password, returnSecureToken: true });
  assert.equal((await request(ownPath, other.idToken)).status, 403);
  assert.equal((await request(`${programPath}/results`, other.idToken)).status, 403);
  assert.equal((await request(`${programPath}/results/0-1`, other.idToken, testWrite)).status, 403);

  await accountAction(first, "sign-out").click();
  await until(first, "#syncStatus", "local");
  await first.locator("#accountEmail").fill(email);
  await accountAction(first, "reset-password").click();
  await first.getByText(/Если аккаунт существует/).waitFor();
  const newPassword = "SyntheticNew123";
  await postAuth("accounts:resetPassword", { oobCode: await oobCode(email, "PASSWORD_RESET"), newPassword });
  await first.locator("#accountPassword").fill("wrong-pass");
  await first.getByRole("button", { name: "Войти", exact: true }).click();
  await first.getByText("Проверь email и пароль.", { exact: true }).waitFor();
  await signIn(first, email, newPassword);
  await trainingDay(first, 1);
  await until(first, "#sessionNotes", "Независимая запись");
  await firstDevice.close();
  await secondDevice.close();
});

test("Эмуляция Google-пользователя и отказ при некорректной облачной записи", { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await pageFor(context);
  await page.goto(origin);
  await accountMenu(page);
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-account="google"]');
    return Boolean(button && !button.disabled);
  });
  const claims = { sub: `test-google-${Date.now()}`, email: `google-${Date.now()}@example.test`, email_verified: true };
  const credentials = await page.evaluate(async claims => {
    const { getAuth, GoogleAuthProvider, signInWithCredential } = await import("./firebase-sdk/firebase-auth.js");
    const result = await signInWithCredential(getAuth(), GoogleAuthProvider.credential(JSON.stringify(claims)));
    return { userId: result.user.uid, token: await result.user.getIdToken() };
  }, claims);
  await until(page, "#syncStatus", "synced");
  await page.getByText(claims.email, { exact: true }).waitFor();
  await closeAccount(page);
  const archive = initialApplication();
  archive.settings.startDate = "2026-03-02";
  archive.settings.goals.pulls = 130;
  archive.baseline = { pulls: 18, pushes: 42, squats: 80 };
  const training = createTraining(() => archive);
  for (let weekIndex = 0; weekIndex < 64; weekIndex++) {
    archive.plans.push(training.generateWeek(weekIndex));
    for (const dayIndex of [0, 2, 4]) archive.logs[`${weekIndex}-${dayIndex}`] = { saved: true };
  }
  await page.locator("#backupFile").setInputFiles({
    name: "64weeks.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(archive))
  });
  await action(page, "confirm-pending").click();
  await action(page, "edit-maxima").waitFor();
  await until(page, "#syncStatus", "synced");

  const documentEndpoint = `${firestoreOrigin}/v1/projects/${emulatorProject}/databases/(default)/documents/users/${credentials.userId}`;
  const headers = { Authorization: `Bearer ${credentials.token}`, "Content-Type": "application/json" };
  const manifestResponse = await fetch(`${documentEndpoint}/profile/current`, { headers });
  const manifest = (await manifestResponse.json()).fields;
  const programPath = `${documentEndpoint}/programs/${manifest.program.stringValue}`;
  let pageToken;
  let resultCount = 0;
  do {
    const parameters = new URLSearchParams({ pageSize: "100", ...(pageToken ? { pageToken } : {}) });
    const response = await fetch(`${programPath}/results?${parameters}`, { headers });
    assert.ok(response.ok);
    const resultPage = await response.json();
    resultCount += resultPage.documents.length;
    pageToken = resultPage.nextPageToken;
  } while (pageToken);
  assert.equal(resultCount, 192);
  const nextVersion = String(Number(manifest.revision.integerValue) + 1);
  const corruption = await fetch(`${programPath}/profile/goals`, {
    method: "PATCH", headers,
    body: JSON.stringify({ fields: { version: { integerValue: nextVersion }, payload: { stringValue: '{"pulls":"invalid"}' } } })
  });
  assert.equal(corruption.status, 200);
  manifest.revision.integerValue = nextVersion;
  manifest.versions.mapValue.fields.profile.integerValue = nextVersion;
  const publish = await fetch(`${documentEndpoint}/profile/current`, { method: "PATCH", headers, body: JSON.stringify({ fields: manifest }) });
  assert.equal(publish.status, 200);
  await until(page, "#syncStatus", "error");
  await page.locator(".metric-value").filter({ hasText: /^18\s*\/\s*130$/ }).waitFor();
  await context.close();
});

async function verifiedAccount(page, email, password) {
  await signUp(page, email, password);
  await postAuth("accounts:update", { oobCode: await oobCode(email, "VERIFY_EMAIL") });
  await accountAction(page, "verify").click();
  await until(page, "#syncStatus", "synced");
  await closeAccount(page);
}

function firestoreFetch(token, endpoint, method = "GET", data = undefined) {
  const headers = { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const root = `${firestoreOrigin}/v1/projects/${emulatorProject}/databases/(default)/documents`;
  return fetch(root + endpoint, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
}

test("Действующие правила проверяют get, list, query, create, update и delete на реальных путях", { timeout: 45_000 }, async () => {
  const password = "SyntheticTest123";
  async function passwordIdentity(label) {
    const email = `${label}-${crypto.randomUUID()}@example.test`;
    const initial = await postAuth("accounts:signUp", { email, password, returnSecureToken: true });
    await postAuth("accounts:sendOobCode", { requestType: "VERIFY_EMAIL", idToken: initial.idToken });
    await postAuth("accounts:update", { oobCode: await oobCode(email, "VERIFY_EMAIL") });
    const verified = await postAuth("accounts:signInWithPassword", { email, password, returnSecureToken: true });
    return { ...verified, staleToken: initial.idToken };
  }
  const owner = await passwordIdentity("owner");
  const outsider = await passwordIdentity("other");
  const prefix = `/users/${owner.localId}`;
  const programPath = `${prefix}/programs/test-program`;
  const documents = [
    `${prefix}/profile/current`, programPath, `${programPath}/profile/settings`, `${programPath}/plans/0`,
    `${programPath}/results/0-1`, `${programPath}/exercises/0-1_test_exercise`, `${programPath}/maxima/1-pulls`
  ];
  const payload = (version = 1) => ({ fields: { version: { integerValue: String(version) }, payload: { stringValue: "{}" } } });
  for (const endpoint of documents) {
    for (const token of [null, owner.staleToken, outsider.idToken]) {
      assert.equal((await firestoreFetch(token, endpoint, "PATCH", payload())).status, 403, endpoint);
    }
    assert.equal((await firestoreFetch(owner.idToken, endpoint, "PATCH", payload())).status, 200, endpoint);
    for (const token of [null, owner.staleToken, outsider.idToken]) {
      for (const [method, data] of [["GET"], ["PATCH", payload(2)], ["DELETE"]]) {
        assert.equal((await firestoreFetch(token, endpoint, method, data)).status, 403, endpoint);
      }
    }
    assert.equal((await firestoreFetch(owner.idToken, endpoint)).status, 200, endpoint);
    assert.equal((await firestoreFetch(owner.idToken, endpoint, "PATCH", payload(2))).status, 200, endpoint);
  }
  for (const token of [owner.idToken, null, owner.staleToken, outsider.idToken]) {
    const expected = token === owner.idToken ? 200 : 403;
    assert.equal((await firestoreFetch(token, `${programPath}/results`)).status, expected);
    const query = { structuredQuery: {
      from: [{ collectionId: "results" }],
      where: { fieldFilter: { field: { fieldPath: "version" }, op: "GREATER_THAN", value: { integerValue: "1" } } }
    }};
    const response = await firestoreFetch(token, `${programPath}:runQuery`, "POST", query);
    assert.equal(response.status, expected);
    if (expected === 200) assert.equal((await response.json()).filter(entry => entry.document).length, 1);
  }
  for (const token of [owner.idToken, null]) assert.equal((await firestoreFetch(token, "/users")).status, 403);
  for (const endpoint of documents.reverse()) {
    assert.equal((await firestoreFetch(owner.idToken, endpoint, "DELETE")).status, 200);
    assert.equal((await firestoreFetch(owner.idToken, endpoint)).status, 404);
  }
});

test("Холодный запуск при отказе Firebase CDN сохраняет локальный режим, записи и безопасный рендеринг", { timeout: 40_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  await context.route("**/firebase-sdk/**", route => route.abort());
  const page = await pageFor(context);
  await page.goto(origin);
  await preparePlan(page);
  await trainingDay(page);
  const marker = '<b data-audit-marker="note">Заметка</b>';
  await saveResult(page, marker);
  assert.equal(await page.locator("[data-audit-marker]").count(), 0);
  await page.reload();
  await until(page, "#sessionNotes", marker);
  await accountMenu(page);
  await page.getByText(/Сервис входа недоступен/).waitFor();
  assert.ok(await accountAction(page, "import").isEnabled());
  await context.close();
});

test("Отказ Firebase SDK после входа не открывает гостевую программу", { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    let page = await pageFor(context);
    const email = `restore-${Date.now()}@example.test`;
    const password = "SyntheticPass123";
    await page.goto(origin);
    await preparePlan(page);
    await signUp(page, email, password);
    await postAuth("accounts:update", { oobCode: await oobCode(email, "VERIFY_EMAIL") });
    await accountAction(page, "verify").click();
    await until(page, "#syncStatus", "synced");
    await closeAccount(page);
    await page.close();

    await context.route("**/firebase-sdk/**", route => route.abort());
    page = await pageFor(context);
    await page.goto(origin);
    await until(page, "#syncStatus", "restoring");
    await accountMenu(page);
    await page.getByText(/Сессия аккаунта не восстановлена/).waitFor();
    assert.equal(await page.locator('[data-action="navigate"]').count(), 0);
    assert.equal(await accountAction(page, "import").count(), 0);

    await context.unroute("**/firebase-sdk/**");
    await page.reload();
    await until(page, "#syncStatus", "synced");
    await accountMenu(page);
    await page.getByText(email, { exact: true }).waitFor();
    await accountAction(page, "sign-out").click();
    await until(page, "#syncStatus", "local");
    await closeAccount(page);
    await action(page, "edit-maxima").waitFor();
  } finally {
    await context.close();
  }
});

test("Две вкладки локального режима не перезаписывают сохранение друг друга", { timeout: 40_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const first = await pageFor(context);
  const second = await pageFor(context);
  await first.goto(origin);
  await preparePlan(first);
  await trainingDay(first);
  await second.goto(origin);
  await second.locator("#sessionNotes").waitFor();
  await saveResult(first, "Первая запись");
  await second.locator("[data-task-check]").first().check();
  await second.locator("[data-task-actual]").first().fill("17");
  await second.locator("#sessionExertion").selectOption("7");
  await second.locator("#sessionNotes").fill("Несохранённая копия");
  await action(second, "save-session").click();
  await second.getByText(/Данные изменились в другой вкладке/).waitFor();
  await second.reload();
  await until(second, "#sessionNotes", "Первая запись");
  await context.close();
});

test("Запоздалая пакетная запись не меняет опубликованное поколение; сброс и восстановление проходят между устройствами", { timeout: 65_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const secondContext = await browser.newContext({ serviceWorkers: "block" });
  const first = await pageFor(context);
  const second = await pageFor(secondContext);
  const email = `staging-${crypto.randomUUID()}@example.test`;
  const password = "SyntheticTest123";
  await first.goto(origin);
  await verifiedAccount(first, email, password);
  await preparePlan(first);
  await trainingDay(first);
  await saveResult(first, "Результат активной программы");
  await until(first, "#syncStatus", "synced");

  const staleReplay = await first.evaluate(async () => {
    const { getAuth } = await import("./firebase-sdk/firebase-auth.js");
    const { getFirestore } = await import("./firebase-sdk/firebase-firestore.js");
    const { createFirestoreAdapter } = await import("./src/firebase-client.mjs");
    const auth = getAuth();
    const adapter = createFirestoreAdapter(getFirestore(), auth.currentUser.uid, () => Boolean(auth.currentUser));
    const head = await adapter.readHead();
    const records = await adapter.read(head, null, {});
    const resultKey = Object.keys(records).find(name => name.startsWith("results/"));
    let rejected = false;
    try {
      await adapter.commit(null, head.program, { [resultKey]: { saved: true, notes: "Старая пакетная копия" } }, true, crypto.randomUUID(), () => true);
    } catch (failure) {
      rejected = failure instanceof Error;
    }
    return { rejected, actual: (await adapter.read(head, null, {}))[resultKey].notes };
  });
  assert.deepEqual(staleReplay, { rejected: true, actual: "Результат активной программы" });
  const downloaded = first.waitForEvent("download");
  await action(first, "export-backup").click();
  const archive = await readFile(await (await downloaded).path());

  await second.goto(origin);
  await signIn(second, email, password);
  await trainingDay(second);
  await until(second, "#sessionNotes", "Результат активной программы");
  await action(first, "reset-all").click();
  await action(first, "confirm-pending").click();
  await second.getByRole("heading", { name: /Нужно больше повторений/ }).waitFor();
  await first.locator("#backupFile").setInputFiles({ name: "restore.json", mimeType: "application/json", buffer: archive });
  await action(first, "confirm-pending").click();
  await second.locator(".day-chip").first().waitFor();
  await trainingDay(second);
  await until(second, "#sessionNotes", "Результат активной программы");
  await context.close();
  await secondContext.close();
});

test("Обрыв ответа Firestore и смена аккаунта во время записи изолируют обе учётные записи", { timeout: 75_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await pageFor(context);
  const email = `midwrite-${crypto.randomUUID()}@example.test`;
  const another = `another-${crypto.randomUUID()}@example.test`;
  const password = "SyntheticTest123";
  await page.goto(origin);
  await verifiedAccount(page, email, password);
  await preparePlan(page);
  await until(page, "#syncStatus", "synced");
  await trainingDay(page);

  const observed = Promise.withResolvers();
  const disconnect = Promise.withResolvers();
  let intercepted = false;
  await context.route(/\/databases\/[^/?]+(?:\/documents)?:commit(?:\?|$)/, async route => {
    if (intercepted || route.request().method() !== "POST" || !route.request().postData()?.includes("/results/")) {
      await route.continue();
      return;
    }
    intercepted = true;
    try {
      const response = await route.fetch();
      observed.resolve(response.status());
      await disconnect.promise;
      await route.abort("connectionreset").catch(() => {});
    } catch (failure) {
      observed.reject(failure);
      await route.abort().catch(() => {});
    }
  });

  await saveResult(page, "Результат при обрыве ответа");
  assert.equal(await Promise.race([observed.promise, page.waitForTimeout(8000).then(() => assert.fail("Транзакция Firestore не перехвачена"))]), 200);
  await accountMenu(page);
  await accountAction(page, "sign-out").click();
  await until(page, "#syncStatus", "local");
  disconnect.resolve();
  await closeAccount(page);
  await verifiedAccount(page, another, password);
  assert.ok(await page.locator('[data-action="navigate"][data-index="3"]').isDisabled());
  await page.reload();
  await until(page, "#syncStatus", "synced");
  assert.ok(await page.locator('[data-action="navigate"][data-index="3"]').isDisabled());
  await accountMenu(page);
  await accountAction(page, "sign-out").click();
  await until(page, "#syncStatus", "local");
  await signIn(page, email, password);
  await trainingDay(page);
  await until(page, "#sessionNotes", "Результат при обрыве ответа");
  const owner = await postAuth("accounts:signInWithPassword", { email, password, returnSecureToken: true });
  const head = await (await firestoreFetch(owner.idToken, `/users/${owner.localId}/profile/current`)).json();
  const results = await (await firestoreFetch(owner.idToken, `/users/${owner.localId}/programs/${head.fields.program.stringValue}/results`)).json();
  assert.equal(results.documents.length, 1);

  const interrupted = Promise.withResolvers();
  await context.route(/\/databases\/[^/?]+(?:\/documents)?:commit(?:\?|$)/, async route => {
    if (route.request().method() !== "POST" || !route.request().postData()?.includes("Обрыв до применения")) {
      await route.fallback();
      return;
    }
    await context.setOffline(true);
    await route.abort("connectionreset").catch(() => {});
    interrupted.resolve();
  });
  await saveResult(page, "Обрыв до применения", "25");
  await Promise.race([interrupted.promise, page.waitForTimeout(8000).then(() => assert.fail("Исходящая запись не перехвачена"))]);
  await until(page, "#syncStatus", "offline");
  const unchanged = await (await firestoreFetch(owner.idToken, `/users/${owner.localId}/profile/current`)).json();
  assert.equal(unchanged.fields.revision.integerValue, head.fields.revision.integerValue);
  await context.unroute(/\/databases\/[^/?]+(?:\/documents)?:commit(?:\?|$)/);
  await context.setOffline(false);
  await page.reload();
  await until(page, "#syncStatus", "synced");
  await trainingDay(page);
  await until(page, "#sessionNotes", "Обрыв до применения");
  const recovered = await (await firestoreFetch(owner.idToken, `/users/${owner.localId}/profile/current`)).json();
  assert.equal(Number(recovered.fields.revision.integerValue), Number(head.fields.revision.integerValue) + 1);
  await context.close();
});

test("Привязка Google в Auth Emulator сохраняет UID и отклоняет уже занятый способ входа", { timeout: 50_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await pageFor(context);
  const email = `linking-${crypto.randomUUID()}@example.test`;
  const password = "SyntheticTest123";
  await page.goto(origin);
  await signUp(page, email, password);
  assert.equal(await accountAction(page, "link-google").count(), 0);
  await postAuth("accounts:update", { oobCode: await oobCode(email, "VERIFY_EMAIL") });
  await accountAction(page, "verify").click();
  await until(page, "#syncStatus", "synced");
  await accountAction(page, "link-google").waitFor();

  const existing = { sub: crypto.randomUUID(), email: `occupied-${crypto.randomUUID()}@example.test`, email_verified: true };
  await postAuth("accounts:signInWithIdp", {
    requestUri: origin, returnSecureToken: true,
    postBody: new URLSearchParams({ providerId: "google.com", id_token: JSON.stringify(existing) }).toString()
  });
  const linked = await page.evaluate(async ({ email, existing }) => {
    const { getAuth, GoogleAuthProvider, linkWithCredential, signInWithCredential, signOut } = await import("./firebase-sdk/firebase-auth.js");
    const auth = getAuth();
    const owner = auth.currentUser.uid;
    let collision;
    try {
      await linkWithCredential(auth.currentUser, GoogleAuthProvider.credential(JSON.stringify(existing)));
    } catch (failure) {
      collision = failure.code;
    }
    const credential = GoogleAuthProvider.credential(JSON.stringify({ sub: crypto.randomUUID(), email, email_verified: true }));
    const connection = await linkWithCredential(auth.currentUser, credential);
    await signOut(auth);
    const login = await signInWithCredential(auth, credential);
    return { collision, sameUser: owner === connection.user.uid && owner === login.user.uid };
  }, { email, existing });
  assert.deepEqual(linked, { collision: "auth/credential-already-in-use", sameUser: true });
  await context.close();
});

test("Firestore принимает Email/Password после обновления ID token в приложении", { timeout: 45_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await pageFor(context);
  const email = `token-${crypto.randomUUID()}@example.test`;
  await page.goto(origin);
  await signUp(page, email, "SyntheticTest123");
  await closeAccount(page);
  await preparePlan(page);
  await until(page, "#syncStatus", "verify");
  const tokenBefore = await page.evaluate(async () => {
    const { getAuth } = await import("./firebase-sdk/firebase-auth.js");
    const person = getAuth().currentUser;
    return { token: await person.getIdToken(), userId: person.uid, verified: (await person.getIdTokenResult()).claims.email_verified };
  });
  assert.equal(tokenBefore.verified, false);
  const endpoint = `/users/${tokenBefore.userId}/profile/current`;
  assert.equal((await firestoreFetch(tokenBefore.token, endpoint)).status, 403);
  await postAuth("accounts:update", { oobCode: await oobCode(email, "VERIFY_EMAIL") });
  assert.equal((await firestoreFetch(tokenBefore.token, endpoint)).status, 403);
  await accountMenu(page);
  await accountAction(page, "verify").click();
  await until(page, "#syncStatus", "synced");
  const tokenAfter = await page.evaluate(async () => {
    const { getAuth } = await import("./firebase-sdk/firebase-auth.js");
    const result = await getAuth().currentUser.getIdTokenResult();
    return { token: result.token, verified: result.claims.email_verified };
  });
  assert.equal(tokenAfter.verified, true);
  assert.notEqual(tokenAfter.token, tokenBefore.token);
  assert.equal((await firestoreFetch(tokenAfter.token, endpoint)).status, 200);
  assert.equal((await firestoreFetch(tokenBefore.token, endpoint)).status, 403);
  await context.close();
});

test("Очистка с двух устройств защищает историю, требует архив и восстанавливается после потери ответа", { timeout: 110_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const peerContext = await browser.newContext({ serviceWorkers: "block" });
  const page = await pageFor(context);
  const peer = await pageFor(peerContext);
  const email = `cleanup-${crypto.randomUUID()}@example.test`;
  const password = "SyntheticTest123";
  await page.goto(origin);
  await verifiedAccount(page, email, password);
  await preparePlan(page);
  await trainingDay(page);
  await saveResult(page, "Сохраняемая история");
  await until(page, "#syncStatus", "synced");
  const owner = await postAuth("accounts:signInWithPassword", { email, password, returnSecureToken: true });
  const path = `/users/${owner.localId}`;
  const manifest = await (await firestoreFetch(owner.idToken, `${path}/profile/current`)).json();
  const active = manifest.fields.program.stringValue;
  const revision = Number(manifest.fields.revision.integerValue);
  const generationName = prefix => prefix + "0000000-0000-4000-8000-000000000000_00000000000000000000000000000000";
  const archive = generationName("1");
  const history = generationName("2");
  const pending = generationName("3");
  const duplicate = generationName("4");
  const unique = generationName("5");
  const published = { state: { stringValue: "published" }, publishedRevision: { integerValue: "1" } };
  const staged = baseRevision => ({
    state: { stringValue: "staging" }, baseRevision: { integerValue: String(baseRevision) }, baseProgram: { stringValue: active }, chunks: { integerValue: "1" }
  });
  const goals = await (await firestoreFetch(owner.idToken, `${path}/programs/${active}/profile/goals`)).json();
  const baseline = await (await firestoreFetch(owner.idToken, `${path}/programs/${active}/profile/baseline`)).json();
  const results = await (await firestoreFetch(owner.idToken, `${path}/programs/${active}/results`)).json();
  const result = results.documents[0];
  const resultId = result.name.split("/").at(-1);
  const write = async (target, fields) => {
    const response = await firestoreFetch(owner.idToken, target, "PATCH", { fields });
    assert.equal(response.status, 200, target);
  };
  for (const [program, metadata] of [[archive, published], [history, published], [pending, staged(revision)], [duplicate, staged(1)], [unique, staged(1)]]) {
    const target = `${path}/programs/${program}`;
    await write(target, metadata);
    await write(`${target}/profile/goals`, goals.fields);
    if (program === archive) await write(`${target}/profile/baseline`, baseline.fields);
    if (program === history || program === duplicate || program === unique || program === pending) {
      const fields = program === unique ? { ...result.fields, payload: { stringValue: '{"saved":true,"notes":"Уникальная история"}' } } : result.fields;
      await write(`${target}/results/${resultId}`, fields);
    }
  }

  await accountMenu(page);
  await accountAction(page, "cleanup-preview").click();
  await page.getByText("Старые настройки", { exact: false }).waitFor();
  assert.equal(await page.locator('[data-account^="cleanup-select-"]').count(), 2);
  await accountAction(page, "cleanup-select-0").click();
  assert.equal(await accountAction(page, "cleanup-delete").count(), 0);
  const downloadEvent = page.waitForEvent("download");
  await accountAction(page, "cleanup-backup").click();
  const backup = JSON.parse(await readFile(await (await downloadEvent).path(), "utf8"));
  assert.equal(backup.program, archive);
  assert.equal(backup.backup.version, 3);
  assert.ok(backup.records["profile/goals"]);

  await peer.goto(origin);
  await signIn(peer, email, password);
  await trainingDay(peer);
  await saveResult(peer, "Новая история другого устройства", "24");
  await until(peer, "#syncStatus", "synced");
  await until(page, "#syncStatus", "synced");
  await accountAction(page, "cleanup-delete").click();
  await page.getByText(/Облачные данные изменились/).waitFor();
  assert.equal((await firestoreFetch(owner.idToken, `${path}/programs/${archive}/profile/goals`)).status, 200);
  await closeAccount(page);

  let interrupted = false;
  await context.route(/\/databases\/[^/?]+(?:\/documents)?:commit(?:\?|$)/, async route => {
    const body = route.request().postData();
    if (interrupted || !body?.includes(archive) || !body.includes('"delete"')) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    interrupted = true;
    await route.abort("connectionreset");
  });
  const recovery = await page.evaluate(async () => {
    const { getAuth } = await import("./firebase-sdk/firebase-auth.js");
    const { getFirestore } = await import("./firebase-sdk/firebase-firestore.js");
    const { createFirestoreAdapter } = await import("./src/firebase-client.mjs");
    const person = getAuth().currentUser;
    const adapter = createFirestoreAdapter(getFirestore(), person.uid, () => Boolean(person));
    const { candidates } = await adapter.previewCleanup(null, () => true);
    const target = candidates[0];
    // If the SDK cannot recover the response, repeating this confirmation still returns the receipt.
    const first = await adapter.confirmCleanup(target, () => true).catch(() => null);
    const repeated = await adapter.confirmCleanup(target, () => true);
    return { first, repeated, target: target.program };
  });
  assert.equal(interrupted, true);
  assert.ok(recovery.first === null || recovery.first === 2);
  assert.deepEqual({ count: recovery.repeated, target: recovery.target }, { count: 2, target: archive });
  assert.equal((await firestoreFetch(owner.idToken, `${path}/programs/${archive}/profile/goals`)).status, 404);
  assert.equal((await firestoreFetch(owner.idToken, `${path}/programs/${archive}/profile/baseline`)).status, 404);
  assert.equal((await firestoreFetch(owner.idToken, `${path}/programs/${history}/results/${resultId}`)).status, 200);
  assert.equal((await firestoreFetch(owner.idToken, `${path}/programs/${pending}/results/${resultId}`)).status, 200);
  assert.equal((await firestoreFetch(owner.idToken, `${path}/programs/${unique}/results/${resultId}`)).status, 200);

  const manual = generationName("0");
  await write(`${path}/programs/${manual}`, published);
  await write(`${path}/programs/${manual}/profile/goals`, goals.fields);
  await accountMenu(page);
  await accountAction(page, "cleanup-preview").click();
  await accountAction(page, "cleanup-select-0").click();
  await page.getByText(manual, { exact: true }).waitFor();
  const manualArchive = page.waitForEvent("download");
  await accountAction(page, "cleanup-backup").click();
  assert.equal(JSON.parse(await readFile(await (await manualArchive).path(), "utf8")).program, manual);
  await accountAction(page, "cleanup-delete").click();
  await page.getByText(/Облачная копия удалена/).waitFor();
  assert.equal((await firestoreFetch(owner.idToken, `${path}/programs/${manual}/profile/goals`)).status, 404);
  await page.reload();
  await until(page, "#syncStatus", "synced");
  await trainingDay(page);
  await until(page, "#sessionNotes", "Новая история другого устройства");
  await context.close();
  await peerContext.close();
});

test("Повреждённый манифест Firestore сохраняет локальную запись после перезагрузки и принимает исправление на той же ревизии", { timeout: 65_000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await pageFor(context);
  const email = `manifest-${crypto.randomUUID()}@example.test`;
  const password = "SyntheticTest123";
  await page.goto(origin);
  await verifiedAccount(page, email, password);
  await preparePlan(page);
  await until(page, "#syncStatus", "synced");
  const owner = await postAuth("accounts:signInWithPassword", { email, password, returnSecureToken: true });
  const endpoint = `/users/${owner.localId}/profile/current`;
  const manifest = await (await firestoreFetch(owner.idToken, endpoint)).json();
  const damaged = { ...manifest.fields, schema: { integerValue: "999" } };
  assert.equal((await firestoreFetch(owner.idToken, endpoint, "PATCH", { fields: damaged })).status, 200);
  await until(page, "#syncStatus", "error");

  const requests = [];
  context.on("request", request => {
    if (request.method() === "POST" && /\b(batchGet|runQuery|commit)\b/.test(new URL(request.url()).pathname)) requests.push(request.url());
  });
  await trainingDay(page);
  await saveResult(page, "Локальная запись при повреждённом манифесте");
  await page.reload();
  await until(page, "#syncStatus", "error");
  await trainingDay(page);
  await until(page, "#sessionNotes", "Локальная запись при повреждённом манифесте");
  await page.waitForTimeout(1700);
  assert.deepEqual(requests, []);

  assert.equal((await firestoreFetch(owner.idToken, endpoint, "PATCH", { fields: manifest.fields })).status, 200);
  await until(page, "#syncStatus", "synced");
  const repaired = await (await firestoreFetch(owner.idToken, endpoint)).json();
  assert.equal(Number(repaired.fields.revision.integerValue), Number(manifest.fields.revision.integerValue) + 1);
  const parent = `/users/${owner.localId}/programs/${repaired.fields.program.stringValue}`;
  const results = await (await firestoreFetch(owner.idToken, `${parent}/results`)).json();
  assert.equal(results.documents.length, 1);
  assert.equal(JSON.parse(results.documents[0].fields.payload.stringValue).notes, "Локальная запись при повреждённом манифесте");
  await context.close();
});


test("Simple repetition and exercise RPE feedback syncs across devices and survives an offline restart", { timeout: 75_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const peer = await browser.newContext({ serviceWorkers: "block" });
  try {
    let page = await pageFor(context);
    const second = await pageFor(peer);
    const email = `sets-${Date.now()}@example.test`;
    const password = "SyntheticPass123";
    await page.goto(origin);
    await signUp(page, email, password);
    await postAuth("accounts:update", { oobCode: await oobCode(email, "VERIFY_EMAIL") });
    await accountAction(page, "verify").click();
    await until(page, "#syncStatus", "synced");
    await closeAccount(page);
    await preparePlan(page);
    await trainingDay(page);
    const task = page.locator(".task-row").first();
    const taskId = await task.locator("[data-task-check]").getAttribute("data-task-check");
    await task.locator("[data-task-check]").check();
    assert.equal(await task.locator("[data-task-set]").count(), 0);
    const total = 19;
    await task.locator("[data-task-actual]").fill(String(total));
    await task.locator("[data-task-effort]").selectOption("3");
    await page.locator("#sessionExertion").selectOption("4");
    await page.locator("#sessionNotes").fill("Detailed feedback");
    await action(page, "save-session").click();
    await page.getByText("✓ Результат записан").waitFor();
    await until(page, "#syncStatus", "synced");
    await second.goto(origin);
    await signIn(second, email, password);
    await trainingDay(second);
    async function checkFeedback(current) {
      assert.equal(await current.locator(`[data-task-set="${taskId}"]`).count(), 0);
      await until(current, `[data-task-effort="${taskId}"]`, "3");
      await until(current, `[data-task-actual="${taskId}"]`, String(total));
    }
    await checkFeedback(second);
    await page.waitForFunction(async () => Boolean(await caches.match(new URL("./firebase-sdk/firebase-auth.js", location.href))));
    await context.setOffline(true);
    await page.locator("#sessionNotes").fill("Detailed feedback offline");
    const draft = await page.locator("#sessionNotes").elementHandle();
    try {
      await action(page, "save-session").click();
      await page.waitForFunction(previous => document.getElementById("sessionNotes") !== previous &&
        document.getElementById("sessionNotes")?.value === "Detailed feedback offline", draft);
    } finally {
      await draft.dispose();
    }
    await until(page, "#syncStatus", "offline");
    await page.close();
    page = await pageFor(context);
    await page.goto(origin);
    await until(page, "#syncStatus", "offline");
    await trainingDay(page);
    await checkFeedback(page);
    await until(page, "#sessionNotes", "Detailed feedback offline");
    await context.setOffline(false);
    await until(page, "#syncStatus", "synced");
    await until(second, "#sessionNotes", "Detailed feedback offline");
    await checkFeedback(second);
  } finally {
    await context.close();
    await peer.close();
  }
});


async function serveLegacyClient(context, version = 1) {
  await context.addCookies([{ name: legacyCookie, value: `v${version}`, url: origin }]);
  return () => context.clearCookies({ name: legacyCookie });
}

for (const version of [1, 2]) test(`Schema ${version} client cannot overwrite schema 3; offline work remains available after upgrade`, { timeout: 100_000 }, async () => {
  const legacy = await browser.newContext({ serviceWorkers: "block" });
  const modern = await browser.newContext({ serviceWorkers: "block" });
  try {
    const removeLegacy = await serveLegacyClient(legacy, version);
    const oldPage = await pageFor(legacy);
    const newPage = await pageFor(modern);
    const email = `version-guard-${crypto.randomUUID()}@example.test`;
    const password = "SyntheticTest123";
    const initial = await postAuth("accounts:signUp", { email, password, returnSecureToken: true });
    await postAuth("accounts:sendOobCode", { requestType: "VERIFY_EMAIL", idToken: initial.idToken });
    await postAuth("accounts:update", { oobCode: await oobCode(email, "VERIFY_EMAIL") });
    await oldPage.goto(origin);
    await until(oldPage, "#syncStatus", "local");
    await signIn(oldPage, email, password);
    await preparePlan(oldPage);
    await trainingDay(oldPage);
    await saveResult(oldPage, "Version one result");
    await until(oldPage, "#syncStatus", "synced");
    const owner = await postAuth("accounts:signInWithPassword", { email, password, returnSecureToken: true });
    const endpoint = `/users/${owner.localId}/profile/current`;
    const original = await (await firestoreFetch(owner.idToken, endpoint)).json();
    assert.equal(Number(original.fields.schema.integerValue), version);

    await legacy.setOffline(true);
    await saveResult(oldPage, "Pending old offline edit");
    await until(oldPage, "#syncStatus", "offline");

    await newPage.goto(origin);
    await signIn(newPage, email, password);
    await trainingDay(newPage);
    await until(newPage, "#sessionNotes", "Version one result");
    const task = newPage.locator(".task-row").first();
    await task.locator("[data-task-actual]").fill("21");
    assert.equal(await task.locator("[data-task-set]").count(), 0);
    await task.locator("[data-task-effort]").selectOption("3");
    await newPage.locator("#sessionNotes").fill("Protected version three");
    const draft = await newPage.locator("#sessionNotes").elementHandle();
    try {
      await action(newPage, "save-session").click();
      await newPage.waitForFunction(previous => document.getElementById("sessionNotes") !== previous &&
        document.getElementById("sessionNotes")?.value === "Protected version three", draft);
    } finally {
      await draft.dispose();
    }
    await until(newPage, "#syncStatus", "synced");
    const current = await (await firestoreFetch(owner.idToken, endpoint)).json();
    assert.equal(Number(current.fields.schema.integerValue), 3);

    await legacy.setOffline(false);
    await until(oldPage, "#syncStatus", "error");
    await until(oldPage, "#sessionNotes", "Pending old offline edit");
    const unchanged = await (await firestoreFetch(owner.idToken, endpoint)).json();
    assert.deepEqual(unchanged.fields, current.fields);
    const resultPath = `/users/${owner.localId}/programs/${current.fields.program.stringValue}/results`;
    const cloud = await (await firestoreFetch(owner.idToken, resultPath)).json();
    const saved = JSON.parse(cloud.documents[0].fields.payload.stringValue);
    assert.equal(saved.notes, "Protected version three");
    assert.ok(Object.values(saved.actual).includes(21));
    assert.ok(Object.values(saved.taskExertions).includes(3));

    const rejectsNewBackup = await oldPage.evaluate(async () => {
      const { validateBackup } = await import("./src/app-data.mjs");
      const { initialApplication } = await import("./src/initial.mjs");
      try {
        validateBackup({ ...initialApplication(), version: 3 });
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(rejectsNewBackup, true);

    await removeLegacy();
    await oldPage.reload();
    await until(oldPage, "#syncStatus", "conflict");
    await trainingDay(oldPage);
    await until(oldPage, "#sessionNotes", "Pending old offline edit");
  } finally {
    await legacy.close();
    await modern.close();
  }
});

test("Local upgrade preserves the account queue and isolates new guest backups from legacy writes", async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await pageFor(context);
    await page.goto(origin);
    await until(page, "#syncStatus", "local");
    const outcome = await page.evaluate(async () => {
      const storage = await import("./src/local-store.mjs");
      const { initialApplication } = await import("./src/initial.mjs");
      const legacyKey = "endurance_lab_personal_plan_v1";
      const previousKey = "endurance_lab_personal_plan_v2";
      const protectedKey = "endurance_lab_personal_plan_v3";
      const legacy = initialApplication();
      legacy.baseline.pulls = 15;
      localStorage.setItem(legacyKey, JSON.stringify(legacy));
      const previous = { ...legacy, version: 2, baseline: { ...legacy.baseline, pulls: 25 } };
      localStorage.setItem(previousKey, JSON.stringify(previous));
      const expected = storage.guestBackupSource();
      if (JSON.parse(expected).baseline.pulls !== 25) throw new Error("Version two backup not selected");
      const migrated = storage.loadGuest(expected);
      migrated.baseline.pulls = 30;
      const serialized = await storage.saveGuest(migrated, expected, () => true);
      legacy.baseline.pulls = 5;
      localStorage.setItem(legacyKey, JSON.stringify(legacy));
      localStorage.setItem(previousKey, JSON.stringify({ ...previous, baseline: { ...previous.baseline, pulls: 10 } }));
      const guestPreserved = storage.loadGuest().baseline.pulls === 30 &&
        JSON.parse(serialized).version === 3 && localStorage.getItem(protectedKey) === serialized;

      const openLegacy = () => new Promise((resolve, reject) => {
        const request = indexedDB.open("endurance-lab-sync-v1", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("accounts");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const oldDatabase = await openLegacy();
      await new Promise((resolve, reject) => {
        const transaction = oldDatabase.transaction("accounts", "readwrite");
        transaction.objectStore("accounts").put({ serial: 7, working: { marker: "pending" } }, "upgrade-test");
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
      });
      let blocked = false;
      try {
        await storage.openAccountStore("upgrade-test");
      } catch (failure) {
        blocked = failure instanceof storage.StorageUpgradeBlockedError;
      } finally {
        oldDatabase.close();
      }
      const store = await storage.openAccountStore("upgrade-test");
      const preserved = await store.load();
      store.close();
      let oldVersionRejected = false;
      try {
        const reopened = await openLegacy();
        reopened.close();
      } catch (failure) {
        oldVersionRejected = failure.name === "VersionError";
      }
      return { guestPreserved, blocked, preserved, oldVersionRejected };
    });
    assert.deepEqual(outcome, { guestPreserved: true, blocked: true,
      preserved: { serial: 7, working: { marker: "pending" } }, oldVersionRejected: true });
  } finally {
    await context.close();
  }
});


test("Combined CrossFit days record only profile repetitions and sync across devices", { timeout: 75000 }, async () => {
  const first = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 } });
  const peer = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await pageFor(first);
    const second = await pageFor(peer);
    const email = `wod-${crypto.randomUUID()}@example.test`;
    const password = "SyntheticTest123";
    await page.goto(origin);
    await verifiedAccount(page, email, password);
    await preparePlan(page);
    let combinedIndex;
    for (const chip of await page.locator(".day-chip").all()) {
      await selectDay(page, chip);
      if (await page.locator("#sessionNotes").isVisible() && await page.getByText(/День CrossFit\. Записывай только/).isVisible()) {
        combinedIndex = await chip.getAttribute("data-index");
        break;
      }
    }
    assert.ok(combinedIndex !== undefined);
    assert.equal(await page.locator("#wodState").count(), 0);
    assert.equal(await page.locator("#wodRPE").count(), 0);
    await saveResult(page, "Independent workload", "13");
    await until(page, "#syncStatus", "synced");
    await second.goto(origin);
    await signIn(second, email, password);
    await selectDay(second, second.locator(`.day-chip[data-index="${combinedIndex}"]`));
    await until(second, "#sessionNotes", "Independent workload");
    assert.equal(await second.locator("#wodState").count(), 0);
    assert.equal(await second.locator("[data-task-actual]").first().inputValue(), "13");
    const owner = await postAuth("accounts:signInWithPassword", { email, password, returnSecureToken: true });
    const path = `/users/${owner.localId}`;
    const manifest = await (await firestoreFetch(owner.idToken, `${path}/profile/current`)).json();
    const results = await (await firestoreFetch(owner.idToken, `${path}/programs/${manifest.fields.program.stringValue}/results`)).json();
    const result = JSON.parse(results.documents[0].fields.payload.stringValue);
    assert.equal(result.crossfit, undefined);
    assert.equal(Object.values(result.actual).reduce((total, amount) => total + amount, 0), 13);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally {
    await first.close();
    await peer.close();
  }
});


test("Remaining-week preview is read only until confirmation and preserves recorded future workouts", { timeout: 75000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 } });
  try {
    const page = await pageFor(context);
    await page.goto(origin);
    await until(page, "#syncStatus", "local");
    const seeded = await page.evaluate(async () => {
      const { initialApplication } = await import("./src/initial.mjs");
      const { createTraining } = await import("./src/training.mjs");
      const { addDays, localISOString } = await import("./src/shared.mjs");
      const { backupForExport } = await import("./src/app-data.mjs");
      const application = initialApplication();
      application.settings = { ...application.settings, startDate: addDays(localISOString(new Date()), 1),
        bandsEnabled: false, crossfitDays: [], technique: "strict" };
      application.baseline = { pulls: 25, pushes: 36, squats: 80 };
      application.strictPulls = 25;
      application.plans = [createTraining(() => application).generateWeek(0)];
      application.step = 3;
      const day = application.plans[0].days.find(entry => entry.tasks.length);
      application.selectedDay = day.index;
      const key = `0-${day.index}`;
      application.logs[key] = { saved: true, notes: "Protected workout", exertion: 7,
        checks: Object.fromEntries(day.tasks.map(task => [task.taskId, true])),
        actual: Object.fromEntries(day.tasks.map(task => [task.taskId, task.target])) };
      const serialized = JSON.stringify(backupForExport(application));
      localStorage.setItem("endurance_lab_personal_plan_v3", serialized);
      return { serialized, key, dayIndex: day.index };
    });
    await page.reload();
    await until(page, "#syncStatus", "local");
    await action(page, "replan-week").waitFor();
    await action(page, "replan-week").click();
    for (const exercise of ["pulls", "pushes", "squats"]) {
      await page.locator(`[data-replan-reference="${exercise}"]`).fill("100");
      await page.locator(`[data-replan-external="${exercise}"]`).fill("0");
      await page.locator(`[data-replan-readiness="${exercise}"]`).selectOption("0.75");
    }
    await page.locator("#replanAcknowledged").check();
    await action(page, "preview-replan").click();
    await action(page, "apply-replan").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("endurance_lab_personal_plan_v3")), seeded.serialized);
    await action(page, "apply-replan").click();
    await page.waitForFunction(original => localStorage.getItem("endurance_lab_personal_plan_v3") !== original, seeded.serialized);
    await page.locator("#dialogHost").locator('[role="dialog"]').waitFor({ state: "detached" });
    const updated = JSON.parse(await page.evaluate(() => localStorage.getItem("endurance_lab_personal_plan_v3")));
    const original = JSON.parse(seeded.serialized);
    assert.deepEqual(updated.logs, original.logs);
    assert.deepEqual(updated.plans[0].days.find(day => day.index === seeded.dayIndex),
      original.plans[0].days.find(day => day.index === seeded.dayIndex));
    assert.notDeepEqual(updated.plans[0], original.plans[0]);
    for (const day of updated.plans[0].days) {
      for (const task of day.tasks) {
        const previous = original.plans[0].days.find(entry => entry.index === day.index).tasks.find(entry => entry.taskId === task.taskId);
        assert.ok(task.target <= previous.target);
      }
    }
    await page.reload();
    await until(page, "#syncStatus", "local");
    await selectDay(page, page.locator(`.day-chip[data-index="${seeded.dayIndex}"]`));
    await until(page, "#sessionNotes", "Protected workout");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally {
    await context.close();
  }
});


test("Automatic next-week planning needs only confirmation and syncs without changing historical records", { timeout: 75000 }, async () => {
  const first = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 } });
  const peer = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await pageFor(first);
    const second = await pageFor(peer);
    const email = `adaptive-${crypto.randomUUID()}@example.test`;
    const password = "SyntheticTest123";
    await page.goto(origin);
    await verifiedAccount(page, email, password);
    await action(page, "navigate", '[data-index="1"]').click();
    const start = await page.evaluate(async () => {
      const { localISOString, addDays } = await import("./src/shared.mjs");
      return addDays(localISOString(new Date()), -7);
    });
    await page.locator("#goalStartDate").fill(start);
    await action(page, "continue-to-maxima").click();
    await page.locator("#baseline_pulls").fill("25");
    await page.locator("#baseline_pushes").fill("36");
    await page.locator("#baseline_squats").fill("80");
    await page.locator("#baseline_strictPulls").fill("20");
    await action(page, "calculate-first-week").click();
    await action(page, "generate-next").waitFor();
    await trainingDay(page);
    await saveResult(page, "Historical result", "15");
    await until(page, "#syncStatus", "synced");
    const owner = await postAuth("accounts:signInWithPassword", { email, password, returnSecureToken: true });
    const prefix = `/users/${owner.localId}`;
    const manifestPath = `${prefix}/profile/current`;
    const getRecords = async () => {
      const manifest = await (await firestoreFetch(owner.idToken, manifestPath)).json();
      const program = `${prefix}/programs/${manifest.fields.program.stringValue}`;
      const plans = await (await firestoreFetch(owner.idToken, `${program}/plans`)).json();
      const results = await (await firestoreFetch(owner.idToken, `${program}/results`)).json();
      return { plans: plans.documents.map(document => JSON.parse(document.fields.payload.stringValue)), results: results.documents.map(document => JSON.parse(document.fields.payload.stringValue)) };
    };
    const before = await getRecords();
    await page.locator("details.history-collapse > summary").click();
    await page.locator("#progressForecast").waitFor();
    assert.ok((await page.locator("#progressForecast").textContent()).includes("Недостаточно сопоставимых замеров"));
    assert.deepEqual(await getRecords(), before);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.locator("details.history-collapse > summary").click();
    await action(page, "generate-next").click();
    await action(page, "confirm-pending").waitFor();
    assert.equal(await page.locator("#adaptiveForm").count(), 0);
    assert.deepEqual(await getRecords(), before);
    await action(page, "confirm-pending").click();
    await page.getByText(/НЕДЕЛЯ 02/).first().waitFor();
    await until(page, "#syncStatus", "synced");
    const after = await getRecords();
    assert.equal(after.plans.length, 2);
    assert.deepEqual(after.plans.find(plan => plan.index === 0), before.plans[0]);
    assert.deepEqual(after.results, before.results);
    const plan = after.plans.find(entry => entry.index === 1);
    assert.equal(plan.engine, "adaptive-v2");
    assert.ok(plan.days.flatMap(day => day.tasks).some(task => task.variant === "strict"));
    await second.goto(origin);
    await signIn(second, email, password);
    await second.getByText("Engine 2.2", { exact: true }).waitFor();
    assert.equal(await action(second, "next-view-week").isDisabled(), true);
    await action(second, "generate-next").click();
    await second.getByText(/Следующая неделя доступна с/).waitFor();
    assert.equal(await second.locator("#adaptiveForm").count(), 0);
    assert.deepEqual(await getRecords(), after);
    await trainingDay(page);
    const check = page.locator("[data-task-check]").first();
    const actual = page.locator("[data-task-actual]").first();
    await check.check();
    assert.equal(await actual.inputValue(), "", "Adaptive tasks must not invent actual repetitions");
    await page.locator("#sessionExertion").selectOption("7");
    await action(page, "save-session").click();
    await page.getByText(/^Введи число повторений:/).waitFor();
    assert.deepEqual((await getRecords()).results, before.results);
    await saveResult(page, "Explicit adaptive result", "0");
    await until(page, "#syncStatus", "synced");
    const recorded = (await getRecords()).results;
    assert.equal(recorded.length, before.results.length + 1);
    const explicit = recorded.find(entry => entry.notes === "Explicit adaptive result");
    assert.ok(explicit);
    assert.ok(Object.values(explicit.actual).every(amount => amount === 0));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally {
    await first.close();
    await peer.close();
  }
});


test("Simplified UI preserves historical detailed feedback and WOD on ordinary result edits", { timeout: 45000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 } });
  try {
    const page = await pageFor(context);
    await page.goto(origin);
    await until(page, "#syncStatus", "local");
    const seeded = await page.evaluate(async () => {
      const { initialApplication } = await import("./src/initial.mjs");
      const { createTraining } = await import("./src/training.mjs");
      const { previewNextAdaptiveWeek, applyNextAdaptiveWeek } = await import("./src/adaptive-next-week.mjs");
      const application = initialApplication();
      application.settings.startDate = "2026-03-02";
      application.settings.bandsEnabled = false;
      application.baseline = { pulls: 25, pushes: 36, squats: 80 };
      application.strictPulls = 20;
      const previous = createTraining(() => application).generateWeek(0);
      application.plans.push(previous);
      for (const day of previous.days.filter(entry => entry.crossfit)) {
        application.logs[`0-${day.index}`] = { saved: true, checks: {}, actual: {}, crossfit: { completed: false } };
      }
      const input = { asOf: "2026-03-09", reference: { pulls: 150, pushes: 200, squats: 400 },
        forecast: { pulls: 0, pushes: 0, squats: 0 }, readiness: { pulls: 1, pushes: 1, squats: 1 } };
      const next = applyNextAdaptiveWeek(application, previewNextAdaptiveWeek(application, input), input.asOf);
      const day = next.plans.at(-1).days.find(entry => entry.crossfit && entry.tasks.length);
      next.selectedDay = day.index;
      const task = day.tasks.find(entry => entry.exercise === "pushes");
      const targets = task.setTargets;
      next.logs[`1-${day.index}`] = { saved: true, checks: { [task.taskId]: true }, actual: { [task.taskId]: task.target },
        taskExertions: { [task.taskId]: 6 }, exertion: 7,
        taskFeedback: { [task.taskId]: { actualSets: targets, restSeconds: 90, uninterrupted: true,
          dayPrescription: { phase: "before", setTargets: targets, reason: "hold" } } },
        crossfit: { completed: true, rpe: 7, movements: { pulls: { repetitions: 20 }, squats: { repetitions: 40 } } } };
      const serialized = JSON.stringify({ ...next, version: 3 });
      localStorage.setItem("endurance_lab_personal_plan_v3", serialized);
      return { serialized, day: day.index, taskId: day.tasks.find(task => task.exercise === "pushes").taskId, pullsId: day.tasks.find(task => task.exercise === "pulls").taskId, squatsId: day.tasks.find(task => task.exercise === "squats").taskId };
    });
    await page.reload();
    await page.locator("#sessionNotes").waitFor();
    assert.equal(await action(page, "advise-crossfit-day").count(), 0);
    assert.equal(await page.locator("#wodState").count(), 0);
    assert.equal(await page.locator("[data-task-set]").count(), 0);
    const original = JSON.parse(seeded.serialized);
    const oldResult = original.logs[`1-${seeded.day}`];
    await until(page, `[data-task-actual="${seeded.taskId}"]`, String(oldResult.actual[seeded.taskId]));
    await page.locator("#sessionNotes").fill("Legacy details preserved");
    await action(page, "save-session").click();
    await page.waitForFunction(original => localStorage.getItem("endurance_lab_personal_plan_v3") !== original, seeded.serialized);
    const saved = JSON.parse(await page.evaluate(() => localStorage.getItem("endurance_lab_personal_plan_v3")));
    assert.deepEqual(saved.plans, original.plans);
    const result = saved.logs[`1-${seeded.day}`];
    assert.deepEqual(result.crossfit, oldResult.crossfit);
    assert.deepEqual(result.taskFeedback, oldResult.taskFeedback);
    assert.equal(result.actual[seeded.taskId], oldResult.actual[seeded.taskId]);
    await page.reload();
    await until(page, "#sessionNotes", "Legacy details preserved");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally {
    await context.close();
  }
});

test("New service worker shell bypasses stale HTTP cache without removing local training data", { timeout: 45_000 }, async () => {
  const context = await browser.newContext();
  shellCacheProbe = { priming: true, requests: 0 };
  try {
    const page = await pageFor(context);
    await page.goto(origin + "?shell-cache-probe");
    const prime = await page.evaluate(async () => {
      localStorage.setItem("endurance-shell-test", "training-data");
      const response = await fetch("./src/app.mjs");
      return response.text();
    });
    assert.equal(prime, "/* stale-http-cache-probe */");
    shellCacheProbe.priming = false;
    const cached = await page.evaluate(async () => (await fetch("./src/app.mjs")).text());
    assert.equal(cached, prime, "The old HTTP-cache response must actually be present");
    assert.equal(shellCacheProbe.requests, 1);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register("./sw.js");
      await navigator.serviceWorker.ready;
    });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    const result = await page.evaluate(async () => {
      const response = await caches.match(new URL("./src/app.mjs", location.href));
      return {
        fresh: Boolean(response && (await response.text()).includes("progress-forecast.mjs")),
        preserved: localStorage.getItem("endurance-shell-test")
      };
    });
    assert.equal(result.fresh, true, "The installed shell must contain the current app module");
    assert.equal(result.preserved, "training-data");
    assert.ok(shellCacheProbe.requests >= 2, "Installation must fetch the current app module");
  } finally {
    shellCacheProbe = null;
    await context.close();
  }
});

test("Engine 2.2 control week saves a real continuous result without adding WOD", { timeout: 45000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 375, height: 812 } });
  try {
    const page = await pageFor(context);
    await page.goto(origin);
    await until(page, "#syncStatus", "local");
    const controlDay = await page.evaluate(async () => {
      const { initialApplication } = await import("./src/initial.mjs");
      const { previewSimpleWeek, applyNextAdaptiveWeek } = await import("./src/adaptive-next-week.mjs");
      const { addDays } = await import("./src/shared.mjs");
      let application = initialApplication();
      application.settings.startDate = "2026-03-02";
      application.settings.bandsEnabled = false;
      application.baseline = { pulls: 25, pushes: 36, squats: 80 };
      application.strictPulls = 20;
      for (let week = 0; week < 8; week++) {
        const input = { simple: true, firstWeek: week === 0, asOf: addDays(application.settings.startDate, week * 7) };
        application = applyNextAdaptiveWeek(application, previewSimpleWeek(application, input), input.asOf);
        if (week === 7) break;
        for (const day of application.plans.at(-1).days.filter(day => day.tasks.length)) {
          application.logs[`${week}-${day.index}`] = { saved: true, exertion: 5,
            checks: Object.fromEntries(day.tasks.map(task => [task.taskId, true])),
            actual: Object.fromEntries(day.tasks.map(task => [task.taskId, task.target])),
            taskExertions: Object.fromEntries(day.tasks.map(task => [task.taskId, 5])),
            taskFeedback: Object.fromEntries(day.tasks.map(task => [task.taskId, { uninterrupted: true }])) };
        }
      }
      const day = application.plans.at(-1).days.find(day => day.tasks.some(task => task.exercise === "pulls"));
      application.selectedDay = day.index;
      localStorage.setItem("endurance_lab_personal_plan_v3", JSON.stringify({ ...application, version: 3 }));
      return day.index;
    });
    await page.reload();
    await page.getByText("Engine 2.2", { exact: true }).waitFor();
    await page.locator('[data-task-check="test_pulls"]').check();
    await page.locator('[data-task-actual="test_pulls"]').fill("29");
    await page.locator("#sessionExertion").selectOption("7");
    await action(page, "save-session").click();
    await page.getByText("Тренировка сохранена. Прогресс обновлён.").waitFor();
    const recorded = JSON.parse(await page.evaluate(() => localStorage.getItem("endurance_lab_personal_plan_v3")));
    assert.equal(recorded.logs[`7-${controlDay}`].actual.test_pulls, 29);
    assert.equal(recorded.logs[`7-${controlDay}`].taskFeedback.test_pulls.uninterrupted, true);
    const taskCounter = page.locator(".mini-stat").filter({hasText:/^Задания/}).locator("strong");
    assert.equal(await taskCounter.innerText(), "1/3");
    for (const [exercise, amount, completed] of [["pushes",40,2],["squats",90,3]]) {
      const dayIndex = recorded.plans.at(-1).days.find(day=>day.tasks.some(task=>task.exercise===exercise)).index;
      await selectDay(page, page.locator(`.day-chip[data-index="${dayIndex}"]`));
      await page.locator(`[data-task-check="test_${exercise}"]`).check();
      await page.locator(`[data-task-actual="test_${exercise}"]`).fill(String(amount));
      await page.locator("#sessionExertion").selectOption("9");
      if(exercise==="squats")await page.locator('[data-task-pain="test_squats"]').check();
      await action(page,"save-session").click();
      await page.waitForFunction(count=>[...document.querySelectorAll(".mini-stat")].some(row=>row.textContent===`Задания${count}/3`),completed);
      assert.equal(await taskCounter.innerText(),`${completed}/3`);
    }
    const confirmed=await page.evaluate(async()=>{
      const {createTraining}=await import("./src/training.mjs");
      const current=JSON.parse(localStorage.getItem("endurance_lab_personal_plan_v3"));
      return createTraining(()=>current).currentMaxima();
    });
    assert.deepEqual(confirmed,{pulls:29,pushes:40,squats:80});
    assert.equal(await page.locator("#wodState").count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally {
    await context.close();
  }
});


test("Engine 2.2 resumes the current week after an expired calendar interval", { timeout: 45000 }, async () => {
  const context = await browser.newContext({ serviceWorkers: "block", timezoneId: "UTC", viewport: { width: 375, height: 812 } });
  try {
    const page = await pageFor(context);
    await page.clock.setFixedTime(new Date("2026-12-18T12:00:00Z"));
    await page.goto(origin);
    await until(page, "#syncStatus", "local");
    const original = await page.evaluate(async () => {
      const { initialApplication } = await import("./src/initial.mjs");
      const { previewSimpleWeek, applyNextAdaptiveWeek } = await import("./src/adaptive-next-week.mjs");
      const profile = initialApplication();
      profile.settings.startDate = "2026-10-01";
      profile.settings.bandsEnabled = false;
      profile.baseline = { pulls: 25, pushes: 36, squats: 80 };
      profile.strictPulls = 20;
      const options = { simple: true, firstWeek: true, asOf: profile.settings.startDate };
      const application = applyNextAdaptiveWeek(profile, previewSimpleWeek(profile, options), options.asOf);
      for (const day of application.plans[0].days.filter(day => day.tasks.length)) {
        application.logs[`0-${day.index}`] = { saved: true, exertion: 6,
          checks: Object.fromEntries(day.tasks.map(task => [task.taskId, true])),
          actual: Object.fromEntries(day.tasks.map(task => [task.taskId, task.target])),
          taskExertions: Object.fromEntries(day.tasks.map(task => [task.taskId, 6])),
          taskFeedback: Object.fromEntries(day.tasks.filter(task => day.role === "long").map(task => [task.taskId, { uninterrupted: true }])) };
      }
      localStorage.setItem("endurance_lab_personal_plan_v3", JSON.stringify(application));
      return application;
    });
    await page.reload();
    await page.getByText("Engine 2.2", { exact: true }).waitFor();
    await action(page, "generate-next").click();
    assert.match(await page.locator("#confirmationText").innerText(), /Пропущенных календарных недель: 10/);
    assert.match(await page.locator("#confirmationTitle").innerText(), /12/);
    await action(page, "confirm-pending").click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("endurance_lab_personal_plan_v3")).plans.length === 12);
    const saved = JSON.parse(await page.evaluate(() => localStorage.getItem("endurance_lab_personal_plan_v3")));
    assert.deepEqual(saved.plans[0], original.plans[0]);
    assert.deepEqual(saved.logs, original.logs);
    assert.equal(saved.plans.at(-1).startDate, "2026-12-17");
    assert.deepEqual(saved.plans.at(-1).days.filter(day => day.tasks.length).map(day => day.date), ["2026-12-19", "2026-12-22"]);
    assert.equal(saved.selectedDay, 5);
    await page.reload();
    await page.getByText("Engine 2.2", { exact: true }).waitFor();
    await action(page, "previous-week").click();
    await page.getByText("Календарный пропуск", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally {
    await context.close();
  }
});
test("Engine 2.2 calendar notice distinguishes dirty draft and deadline; strength heading reflects actual bands", {timeout:45000}, async()=>{
  const context=await browser.newContext({serviceWorkers:"block",timezoneId:"UTC"});
  try {
    const page=await pageFor(context);
    await page.clock.setFixedTime(new Date("2026-03-05T12:00:00Z"));
    await page.goto(origin);
    await until(page,"#syncStatus","local");
    const first=await page.evaluate(async()=>{
      const {initialApplication}=await import("./src/initial.mjs");
      const {previewSimpleWeek,applyNextAdaptiveWeek}=await import("./src/adaptive-next-week.mjs");
      const source=initialApplication();
      source.settings.startDate="2026-03-02";source.settings.bandsEnabled=false;
      source.baseline={pulls:25,pushes:36,squats:80};source.strictPulls=20;
      const options={simple:true,firstWeek:true,asOf:source.settings.startDate};
      const application=applyNextAdaptiveWeek(source,previewSimpleWeek(source,options),options.asOf);
      const day=application.plans[0].days.find(day=>day.role==="strength");
      application.selectedDay=day.index;
      localStorage.setItem("endurance_lab_personal_plan_v3", JSON.stringify(application));
      return day.index;
    });
    await page.reload();
    await page.getByText("Engine 2.2",{exact:true}).waitFor();
    await selectDay(page,page.locator(`.day-chip[data-index="${first}"]`));
    assert.equal(await page.locator(".session-top h3").innerText(),"Сила");
    await action(page,"generate-next").click();
    assert.match(await page.locator("#toastMessage").innerText(),/Следующая неделя доступна с/);
    assert.doesNotMatch(await page.locator("#toastMessage").innerText(),/сохрани/i);
    await page.locator("#sessionNotes").fill("Несохранённая заметка");
    await action(page,"generate-next").click();
    await page.getByText(/Сначала сохрани редактируемую тренировку/).waitFor();
    assert.match(await page.locator("#toastMessage").innerText(),/Следующая неделя доступна с/);
    await page.clock.setFixedTime(new Date("2026-03-09T12:00:00Z"));
    await action(page,"generate-next").click();
    await page.waitForFunction(()=>document.getElementById("toastMessage").textContent==="Сначала сохрани редактируемую тренировку.");
    assert.doesNotMatch(await page.locator("#toastMessage").innerText(),/Следующая неделя доступна с/);
  } finally { await context.close(); }
});

test("Engine 2.2 requires explicit movement-specific recovery and blocks unconfirmed legacy clearance", {timeout:45000}, async()=>{
  const context=await browser.newContext({serviceWorkers:"block",timezoneId:"UTC"});
  try {
    const page=await pageFor(context);
    await page.clock.setFixedTime(new Date("2026-03-06T12:00:00Z"));
    await page.goto(origin);
    await until(page,"#syncStatus","local");
    const seeded=await page.evaluate(async()=>{
      const {initialApplication}=await import("./src/initial.mjs");
      const {previewSimpleWeek,applyNextAdaptiveWeek}=await import("./src/adaptive-next-week.mjs");
      const {inspectTrainingHistory}=await import("./src/adaptive-history.mjs");
      const source=initialApplication();
      source.settings.startDate="2026-03-02";source.settings.bandsEnabled=false;
      source.baseline={pulls:25,pushes:36,squats:80};source.strictPulls=20;
      const options={simple:true,firstWeek:true,asOf:source.settings.startDate};
      const application=applyNextAdaptiveWeek(source,previewSimpleWeek(source,options),options.asOf);
      const healthy=application.plans[0].days.find(day=>day.role==="strength");
      application.logs[`0-${healthy.index}`]={saved:true,exertion:5,checks:Object.fromEntries(healthy.tasks.map(task=>[task.taskId,true])),actual:Object.fromEntries(healthy.tasks.map(task=>[task.taskId,task.target])),taskExertions:Object.fromEntries(healthy.tasks.map(task=>[task.taskId,5]))};
      const first=application.plans[0].days.find(day=>day.role==="density");
      const injured=first.tasks.filter(task=>["squats","pushes"].includes(task.exercise));
      application.logs[`0-${first.index}`]={saved:true,exertion:6,checks:Object.fromEntries(injured.map(task=>[task.taskId,true])),actual:Object.fromEntries(injured.map(task=>[task.taskId,1])),taskFeedback:Object.fromEntries(injured.map(task=>[task.taskId,{pain:true}]))};
      const report=inspectTrainingHistory(application);
      application.plans[0].adaptation.painClearance={squats:report.painEvents.squats};
      delete application.plans[0].adaptation.painRecovery;
      const future=application.plans[0].days.find(day=>day.index!==first.index&&day.date>= "2026-03-06"&&day.tasks.some(task=>task.exercise==="squats"));
      application.selectedDay=future.index;
      localStorage.setItem("endurance_lab_personal_plan_v3",JSON.stringify(application));
      return {day:future.index,blocked:future.tasks.filter(task=>task.exercise==="squats").map(task=>task.taskId),logs:application.logs};
    });
    await page.reload();
    await page.getByText("Engine 2.2",{exact:true}).waitFor();
    await selectDay(page,page.locator(`.day-chip[data-index="${seeded.day}"]`));
    for(const taskId of seeded.blocked)assert.equal(await page.locator(`[data-task-check="${taskId}"]`).count(),0);
    await page.getByText(/задание на паузе из-за боли/).first().waitFor();
    await page.clock.setFixedTime(new Date("2026-03-09T12:00:00Z"));
    await action(page,"generate-next").click();
    assert.equal(await page.locator('[data-pain-clearance="squats"]').isChecked(),false);
    assert.equal(await page.locator('[data-pain-clearance="pushes"]').isChecked(),false);
    await page.locator('[data-pain-clearance="squats"]').check();
    await action(page,"confirm-pending").click();
    assert.match(await page.locator("#confirmationText").innerText(),/На паузе из-за боли:/);
    await action(page,"confirm-pending").click();
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem("endurance_lab_personal_plan_v3")).plans.length===2);
    const result=JSON.parse(await page.evaluate(()=>localStorage.getItem("endurance_lab_personal_plan_v3")));
    assert.deepEqual(result.logs,seeded.logs);
    const next=result.plans.at(-1);
    assert.ok(next.adaptation.painRecovery.squats.returning);
    assert.equal(next.days.flatMap(day=>day.tasks).some(task=>task.exercise==="pushes"),false);
    const returning=next.days.flatMap(day=>day.tasks).filter(task=>task.exercise==="squats");
    assert.ok(returning.length>0&&returning.every(task=>task.targetRPE<=5));
  } finally {await context.close();}
});
