import { canonicalJSON, exportRecords } from "./app-data.mjs";
import { initialApplication } from "./initial.mjs";
import { loadGuest, openAccountStore, StorageUpgradeBlockedError } from "./local-store.mjs";
import { escapeHTML } from "./shared.mjs";
import { CloudChangedError, CloudDataError, startSync } from "./sync.mjs";

const cleanupLabels = { profile: "Настройки и цели", plans: "Планы", results: "Результаты", exercises: "Упражнения", maxima: "Максимумы" };

const statusNames = {
  local: "Локально",
  restoring: "Восстанавливаем вход…",
  pending: "Синхронизация…",
  synced: "Синхронизировано",
  offline: "Офлайн",
  verify: "Подтверди email",
  conflict: "Конфликт",
  error: "Ошибка"
};

const errorMessages = {
  "auth/invalid-email": "Введи корректный адрес электронной почты.",
  "auth/invalid-credential": "Проверь email и пароль.",
  "auth/user-not-found": "Проверь email и пароль.",
  "auth/wrong-password": "Проверь email и пароль.",
  "auth/weak-password": "Пароль должен содержать не менее шести символов.",
  "auth/email-already-in-use": "Этот email уже используется. Войди или восстанови пароль.",
  "auth/popup-blocked": "Разреши всплывающие окна и повтори вход через Google.",
  "auth/popup-closed-by-user": "Окно входа было закрыто.",
  "auth/cancelled-popup-request": "Предыдущая попытка входа завершилась.",
  "auth/account-exists-with-different-credential": "Для этого email уже настроен другой способ входа. Войди с ним.",
  "auth/credential-already-in-use": "Этот аккаунт Google уже связан с другим аккаунтом Endurance Lab.",
  "auth/provider-already-linked": "Google уже связан с этим аккаунтом.",
  "auth/requires-recent-login": "Войди заново и повтори привязку Google.",
  "auth/too-many-requests": "Слишком много попыток. Попробуй позже.",
  "auth/network-request-failed": "Проверь интернет-соединение и повтори попытку.",
  "auth/operation-not-allowed": "Этот способ входа недоступен.",
  "auth/unauthorized-domain": "Этот адрес сайта не включён в список разрешённых доменов Firebase.",
  "auth/user-disabled": "Доступ к аккаунту отключён.",
  "permission-denied": "Firestore отклонил доступ к данным аккаунта.",
  "resource-exhausted": "Исчерпан лимит Firestore. Локальные изменения останутся в очереди."
};

function describeError(failure) {
  if (failure instanceof CloudChangedError) return "Облачные данные изменились. Проверь актуальную версию и повтори действие.";
  if (failure instanceof CloudDataError) return "Не удалось проверить облачные данные. Локальная копия сохранена.";
  if (failure === "tab") return "Данные этого аккаунта изменились в другой вкладке. Загрузи свежую копию.";
  return errorMessages[failure?.code] ?? "Действие не завершилось. Проверь подключение и повтори попытку.";
}

async function fingerprint(application) {
  const serialized = new TextEncoder().encode(canonicalJSON(exportRecords(application)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", serialized));
  return Array.from(digest, octet => octet.toString(16).padStart(2, "0")).join("");
}

function hasGuestData(guest) {
  const defaults = initialApplication();
  return guest.plans.length > 0 || guest.step >= 2 ||
    canonicalJSON(guest.settings) !== canonicalJSON(defaults.settings) ||
    Object.values(guest.baseline).some(Boolean);
}

export function startAccountUI({ selectScope, onData, canPull, canReplace, lockPresentation, download, requestImport, onFirebaseReady }) {
  const trigger = document.getElementById("accountTrigger");
  const indicator = document.getElementById("syncStatus");
  const dialog = document.getElementById("accountDialog");
  const heading = '<div class="account-heading"><h2 id="accountTitle">Аккаунт</h2><button type="button" class="ghost-button small-button" data-account="close" aria-label="Закрыть">Закрыть</button></div>';
  let firebase;
  let initializing;
  let firebaseFailed = false;
  const sessionMarker = "endurance-lab-account-present";
  let accountPresent = false;
  try { accountPresent = localStorage.getItem(sessionMarker) === "1"; } catch {}
  let authResolved = false;
  let restoreBlocked = false;

  function rememberAccount(present) {
    accountPresent = present;
    try {
      if (present) localStorage.setItem(sessionMarker, "1");
      else localStorage.removeItem(sessionMarker);
    } catch {}
  }
  let user;
  let session;
  let cloud;
  let cleanup;
  let accountView = "sign-in";
  let migrationNotice;
  let migrationChoice;
  let signOutDraft = false;
  let message = "";
  let messageIsError = false;
  let busy = false;
  let changing = false;
  let generation = 0;
  let syncStatus = { type: "local" };

  function updateStatus(next) {
    syncStatus = next;
    indicator.textContent = statusNames[next.type];
    indicator.dataset.state = next.type;
  }

  function button(action, label, style = "ghost-button") {
    return `<button type="button" class="${style} small-button" data-account="${action}">${label}</button>`;
  }

  function guestCandidate() {
    try {
      const guest = loadGuest();
      return hasGuestData(guest) ? guest : null;
    } catch {
      return null;
    }
  }

  async function checkMigration() {
    const current = session;
    if (!current) return;
    const source = guestCandidate();
    const [guestHash, accountHash] = await Promise.all([source && fingerprint(source), fingerprint(current.getApplication())]);
    if (session === current) {
      migrationNotice = guestHash && guestHash !== accountHash && guestHash !== current.migratedGuest() ? { source, guestHash } : null;
      drawAccount();
    }
  }

  async function changeUser(person, force = false) {
    if (!authResolved && !person && accountPresent && !navigator.onLine) {
      restoreBlocked = true;
      changing = false;
      updateStatus({ type: "restoring" });
      setMessage("Не удалось восстановить вход без сети. Подключись к интернету и обнови страницу.", true);
      return;
    }
    if (!force && authResolved && user?.uid === person?.uid && (session || !person)) return;
    authResolved = true;
    restoreBlocked = false;
    rememberAccount(Boolean(person));
    const token = ++generation;
    user = person;
    changing = true;
    migrationNotice = null;
    migrationChoice = null;
    signOutDraft = false;
    session?.close();
    session = undefined;
    cleanup = undefined;
    cloud = undefined;
    selectScope(null, Boolean(person));
    updateStatus({ type: person ? "pending" : "local" });
    if (!person) {
      changing = false;
      accountView = "sign-in";
      drawAccount();
      return;
    }
    drawAccount();
    let store;
    try {
      store = await openAccountStore(person.uid);
      if (token !== generation) {
        store.close();
        return;
      }
      const remote = firebase.cloudFor(person.uid);
      const connected = await startSync({
        store,
        remote,
        canPull,
        lockPresentation,
        notify({ status, application }) {
          if (token !== generation) return;
          updateStatus(status);
          if (application) {
            onData(application);
            void checkMigration().catch(() => {});
          }
          drawAccount();
        }
      });
      if (token !== generation) {
        connected.close();
        return;
      }
      session = connected;
      cloud = remote;
      selectScope(session);
      updateStatus(session.status());
      const verified = await firebase.verifiedAccess(person).catch(() => false);
      if (token !== generation) return;
      session.setEnabled(verified);
      await checkMigration();
    } catch (failure) {
      if (token !== generation) return;
      if (!session) store?.close();
      updateStatus({ type: "error", error: "storage" });
      setMessage(failure instanceof StorageUpgradeBlockedError
        ? "Закрой остальные вкладки Endurance Lab, включая старую версию, и нажми «Повторить». Локальные записи сохранятся."
        : "Не удалось открыть хранилище аккаунта. Проверь разрешения браузера или выйди, чтобы продолжить локально.", true);
    } finally {
      if (token === generation) {
        changing = false;
        drawAccount();
      }
    }
  }

  function init() {
    if (!initializing) {
      firebaseFailed = false;
      initializing = import("./firebase-client.mjs").then(({ initializeFirebase }) => {
        firebase = initializeFirebase();
        firebase.watchUser(person => { void changeUser(person); }, failure => {
          changing = false;
          if (!authResolved) {
            if (!accountPresent) {
              authResolved = true;
              selectScope(null);
            } else restoreBlocked = true;
            updateStatus({ type: accountPresent ? "restoring" : "local" });
          }
          setMessage(describeError(failure), true);
        });
        onFirebaseReady();
        drawAccount();
      }).catch(() => {
        initializing = undefined;
        firebaseFailed = true;
        changing = false;
        if (!accountPresent) {
          if (!authResolved) {
            authResolved = true;
            selectScope(null);
          }
          updateStatus({ type: "local" });
        } else {
          restoreBlocked = true;
          updateStatus({ type: "restoring" });
        }
        drawAccount();
      });
    }
    return initializing;
  }

  function cleanupContent() {
    if (!cleanup) return "";
    const { candidates, cursor, selected, downloaded } = cleanup;
    if (selected) {
      const names = Object.keys(selected.records);
      const counts = Object.entries(cleanupLabels).map(([group, label]) => {
        const count = names.filter(name => name.startsWith(`${group}/`)).length;
        return count ? `<li>${label} · ${count}</li>` : "";
      }).join("");
      return `<section class="account-conflict"><h3>Удалить облачную копию безвозвратно?</h3>
        <p>Поколение <code>${escapeHTML(selected.program)}</code>. Документов к удалению — ${names.length}.</p>${counts ? `<ul>${counts}</ul>` : ""}
        <p>${selected.history ? "Эти записи совпадают с активной программой." : "В копии нет тренировочной истории."}
        Сохрани файл перед подтверждением.</p>
        <div class="account-actions">${button("cleanup-backup", "Скачать резервную копию")}
        ${downloaded ? button("cleanup-delete", "Файл сохранён, удалить копию", "danger-button") : ""}
        ${button("cleanup-back", "Назад")}</div></section>`;
    }
    const items = candidates.map((candidate, index) => {
      const description = candidate.metadata.state === "staging" ? "Незавершённый импорт" : "Старые настройки";
      const size = Object.keys(candidate.records).length;
      return `<li>${description} · ${size} док. ${button(`cleanup-select-${index}`, "Просмотр")}</li>`;
    });
    return `<section class="account-conflict"><h3>Очистка облачных копий</h3>
      <p>Доступны копии без истории и лишние дубликаты из устаревших импортов.</p>
      ${items.length ? `<ul>${items.join("")}</ul>` : "<p>На этой странице подходящих копий нет.</p>"}
      <div class="account-actions">${cursor ? button("cleanup-next", "Следующая страница") : ""}
      ${button("cleanup-close", "Закрыть список")}</div></section>`;
  }

  async function loadCleanup(cursor = null) {
    const current = session;
    if (current?.status().type !== "synced") return setMessage("Дождись завершения синхронизации.", true);
    const page = await cloud.previewCleanup(cursor, () => session === current);
    if (session === current && dialog.open) cleanup = page;
  }

  function drawAccount() {
    if (!dialog.open) return;
    const focused = dialog.contains(document.activeElement) ? document.activeElement.dataset.account : null;
    const previousEmail = dialog.querySelector("#accountEmail")?.value;
    let content;
    if (!user && (!authResolved && changing || restoreBlocked)) {
      content = `<p>${restoreBlocked ? "Сессия аккаунта не восстановлена. Локальные данные аккаунта не изменены. Подключись к интернету и обнови страницу." : "Восстанавливаем сессию аккаунта…"}</p>`;
    } else if (!user) {
      const registration = accountView === "register";
      content = `<p>Войди, чтобы синхронизировать тренировочный прогресс между устройствами.</p>
        <form id="accountForm">
          <div class="field"><label for="accountEmail">Email</label><input id="accountEmail" name="email" type="email" autocomplete="email" required></div>
          <div class="field"><label for="accountPassword">Пароль</label><input id="accountPassword" name="password" type="password" minlength="6" autocomplete="${registration ? "new-password" : "current-password"}" required></div>
          <button type="submit" class="primary-button">${registration ? "Создать аккаунт" : "Войти"}</button>
        </form>
        <div class="account-actions">
          ${button("google", "Войти через Google")}
          ${button(registration ? "sign-in" : "register", registration ? "Уже есть аккаунт" : "Регистрация")}
          ${registration ? "" : button("reset-password", "Восстановить пароль")}
          ${button("import", "Импорт JSON")}
        </div>`;
    } else {
      const cloudConflict = session?.conflictBackup();
      const whole = syncStatus.type === "conflict" && syncStatus.whole;
      const guarded = syncStatus.type === "conflict" && syncStatus.guarded;
      const linkGoogle = user.emailVerified && user.providerData.some(provider => provider.providerId === "password") &&
        !user.providerData.some(provider => provider.providerId === "google.com");
      content = `<p class="account-email"><strong>${escapeHTML(user.email ?? "Аккаунт Firebase")}</strong></p>
        <p>${statusNames[syncStatus.type]}${syncStatus.type === "offline" ? ". Изменения сохранены в этом браузере и отправятся при подключении." : ""}</p>
        ${syncStatus.type !== "verify" ? "" : '<p>Открой ссылку из письма и проверь подтверждение. Если письма нет, проверь папку «Спам». До подтверждения изменения сохраняются на устройстве.</p>'}
        ${cloudConflict ? `<section class="account-conflict">
          <h3>Данные изменились на другом устройстве</h3>
          <p>${guarded ? "Во время перерасчёта появились новые облачные данные. Скачай локальную копию при необходимости, прими облачную версию и повтори расчёт. Перезапись облачной истории запрещена." : whole ? "Выбери программу, которая будет активной. Можно скачать обе версии." : "Выбери версию для совпадающих записей. Независимые правки объединятся."}</p>
          <div class="account-actions">${button("export-local", "Скачать локальную")}${button("export-cloud", "Скачать облачную")}</div>
          <div class="account-actions">${button("keep-cloud", "Применить облачную")}${guarded ? "" : button("keep-local", "Применить локальную")}</div>
        </section>` : ""}
        ${migrationChoice ? `<section class="account-conflict"><h3>Скопировать локальный прогресс?</h3>
          <p>Данные из локального режима останутся в браузере. Если записи расходятся с данными аккаунта, приложение предложит выбрать версию.</p>
          <div class="account-actions">${button("confirm-migration", "Скопировать", "primary-button")}${button("cancel-migration", "Отмена")}</div></section>` : ""}
        ${cleanupContent()}
        ${signOutDraft ? '<p>В открытой форме остались несохранённые изменения.</p>' : ""}
        <div class="account-actions">
          ${syncStatus.type === "verify" ? button("verify", "Проверить подтверждение") + (user.emailVerified ? "" : button("resend", "Отправить письмо ещё раз")) : ""}
          ${syncStatus.type === "synced" && !cleanup ? button("cleanup-preview", "Очистка облачных копий") : ""}
          ${migrationNotice && syncStatus.type === "synced" && !migrationChoice ? button("migrate", "Скопировать локальный прогресс") : ""}
          ${syncStatus.type === "error" ? button("retry", "Повторить") : ""}
          ${linkGoogle ? button("link-google", "Привязать Google") : ""}
          ${session ? button("import", "Импорт JSON") : ""}
          ${signOutDraft ? button("discard-and-sign-out", "Выйти без сохранения") : button("sign-out", "Выйти")}
        </div>`;
    }
    const errorText = message || (syncStatus.type === "error" && user && syncStatus.error !== "storage" ? describeError(syncStatus.error) : "");
    const visibleMessage = !firebase && !user
      ? errorText || (firebaseFailed ? "Сервис входа недоступен. Проверь подключение и обнови страницу." : "Подключаем сервис входа. Локальный режим доступен.")
      : errorText;
    dialog.innerHTML = heading + content + `<p role="status" class="account-message" data-error="${messageIsError || syncStatus.type === "error"}">${escapeHTML(visibleMessage)}</p>`;
    if (previousEmail && dialog.querySelector("#accountEmail")) dialog.querySelector("#accountEmail").value = previousEmail;
    for (const control of dialog.querySelectorAll("button, form input")) {
      if (control.dataset.account !== "close") control.disabled = busy || changing || (!firebase && control.dataset.account !== "import");
    }
    if (focused && /^[a-z-]+$/.test(focused)) dialog.querySelector(`[data-account="${focused}"]`)?.focus();
  }

  function setMessage(next, isError = false) {
    message = next;
    messageIsError = isError;
    drawAccount();
  }

  function runAccountAction(callback) {
    if (busy) return;
    busy = true;
    setMessage("");
    void (async () => {
      try {
        await callback();
      } catch (failure) {
        setMessage(describeError(failure), true);
      } finally {
        busy = false;
        drawAccount();
      }
    })();
  }

  trigger.addEventListener("click", () => {
    dialog.showModal();
    drawAccount();
    void init();
    void checkMigration().catch(() => {});
  });

  dialog.addEventListener("close", () => {
    dialog.replaceChildren();
    cleanup = undefined;
    migrationChoice = null;
    signOutDraft = false;
    message = "";
    messageIsError = false;
  });

  dialog.addEventListener("submit", event => {
    if (event.target.id !== "accountForm") return;
    event.preventDefault();
    const fields = new FormData(event.target);
    const email = String(fields.get("email")).trim();
    const password = String(fields.get("password"));
    const registration = accountView === "register";
    runAccountAction(async () => {
      if (registration) {
        const credentials = await firebase.register(email, password);
        await firebase.sendVerification(credentials.user);
        setMessage("Письмо с подтверждением отправлено. Если письма нет, проверь папку «Спам».");
      } else {
        await firebase.emailSignIn(email, password);
      }
    });
  });

  dialog.addEventListener("click", event => {
    const action = event.target.closest("[data-account]")?.dataset.account;
    if (action === "close") dialog.close();
    if (action === "import") {
      dialog.close();
      requestImport();
      return;
    }
    if (!firebase || !action || busy) return;
    if (action === "register" || action === "sign-in") {
      accountView = action;
      setMessage("");
    }
    if (action === "reset-password") {
      const email = dialog.querySelector("#accountEmail");
      if (!email.reportValidity()) return;
      const address = email.value.trim();
      runAccountAction(async () => {
        await firebase.resetPassword(address);
        setMessage("Если аккаунт существует, на указанный email придёт ссылка для восстановления. Проверь также папку «Спам».");
      });
    }
    if (action === "google") runAccountAction(() => firebase.googleSignIn());
    if (action === "link-google") runAccountAction(async () => {
      const credentials = await firebase.linkGoogle(user);
      if (credentials.user.uid === user?.uid) setMessage("Google связан с этим аккаунтом.");
    });
    if (action === "sign-out") {
      if (canReplace()) runAccountAction(() => firebase.signOut());
      else {
        signOutDraft = true;
        drawAccount();
      }
    }
    if (action === "discard-and-sign-out") runAccountAction(() => firebase.signOut());
    if (action === "resend") runAccountAction(async () => {
      await firebase.sendVerification(user);
      setMessage("Письмо с подтверждением отправлено. Если письма нет, проверь папку «Спам».");
    });
    if (action === "verify") runAccountAction(async () => {
      const current = session;
      const verified = await firebase.verifiedAccess(user, true);
      if (session !== current) return;
      session?.setEnabled(verified);
      setMessage(verified ? "Email подтверждён." : "Подтверждение пока не получено.");
    });
    if (action === "cleanup-preview") runAccountAction(() => loadCleanup());
    if (action === "cleanup-next" && cleanup?.cursor) runAccountAction(() => loadCleanup(cleanup.cursor));
    if (action === "cleanup-close") {
      cleanup = undefined;
      drawAccount();
    }
    if (action?.startsWith("cleanup-select-") && cleanup) {
      const position = Number(action.slice("cleanup-select-".length));
      cleanup = { ...cleanup, selected: cleanup.candidates[position], downloaded: false };
      drawAccount();
    }
    if (action === "cleanup-back" && cleanup) {
      cleanup = { ...cleanup, selected: null, downloaded: false };
      drawAccount();
    }
    if (action === "cleanup-backup" && cleanup?.selected) {
      const { program, records, backup } = cleanup.selected;
      download({ format: "endurance-cloud-archive-v1", program, records, backup }, "облачный-архив");
      cleanup = { ...cleanup, downloaded: true };
      drawAccount();
    }
    if (action === "cleanup-delete" && cleanup?.downloaded) {
      const current = session;
      const selected = cleanup.selected;
      runAccountAction(async () => {
        if (current?.status().type !== "synced") return setMessage("Дождись завершения синхронизации.", true);
        let count;
        try {
          count = await cloud.confirmCleanup(selected, () => session === current);
        } catch (failure) {
          if (failure instanceof CloudChangedError && session === current) cleanup = undefined;
          throw failure;
        }
        if (session === current) {
          cleanup = undefined;
          setMessage(`Облачная копия удалена. Документов — ${count}.`);
        }
      });
    }
    if (action === "retry") runAccountAction(async () => {
      if (!session?.retry()) await changeUser(user, true);
    });
    if (action === "migrate") {
      if (!canReplace()) return setMessage("Сохрани редактируемую запись и повтори действие.", true);
      migrationChoice = { ...migrationNotice, revision: session.revision() };
      drawAccount();
    }
    if (action === "cancel-migration") {
      migrationChoice = null;
      drawAccount();
    }
    if (action === "confirm-migration" && migrationChoice) {
      const selected = migrationChoice;
      runAccountAction(async () => {
        if (!canReplace()) return setMessage("Сохрани редактируемую запись и повтори действие.", true);
        await session.migrate(selected.source, selected.revision, selected.guestHash);
        migrationChoice = null;
        migrationNotice = null;
        setMessage("Копия сохранена. Проверь состояние синхронизации.");
      });
    }
    if (action === "export-local") download(session.getApplication(), "локальная-версия");
    if (action === "export-cloud") download(session.conflictBackup().application, "облачная-версия");
    if (action === "keep-cloud" || action === "keep-local") {
      const revision = session.conflictBackup()?.revision;
      runAccountAction(async () => {
        if (!canReplace()) return setMessage("Сохрани редактируемую запись и повтори действие.", true);
        await session.resolve(action === "keep-local", revision);
        setMessage("Версия выбрана.");
      });
    }
  });

  window.addEventListener("online", () => {
    session?.requestChanges();
    checkVerification();
  });
  window.addEventListener("offline", () => {
    if (session) updateStatus(session.status());
    drawAccount();
  });
  function checkVerification() {
    const person = user;
    const current = session;
    if (!person || current?.status().type !== "verify" || !navigator.onLine || busy) return;
    void firebase.verifiedAccess(person, true).then(verified => {
      if (session === current) {
        session.setEnabled(verified);
        drawAccount();
      }
    }).catch(() => {});
  }
  window.addEventListener("focus", checkVerification);

  changing = true;
  updateStatus({ type: "restoring" });
  void init();
  return { wake: () => session?.requestChanges() };
}
