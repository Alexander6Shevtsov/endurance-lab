import { addDays, bandOptions, clamp, dateFromISO, daysInfo, escapeHTML, exerciseInfo, exerciseKeys, formatDate, getWeekdayEntry, localISOString, makeChronologicalDays, numericValue, validISODate, weekdayIndex, weekdayName } from "./shared.mjs";
import { createTraining } from "./training.mjs";
import { previewRemainingWeek, applyRemainingWeek } from "./adaptive-replan.mjs";
import { inspectTrainingHistory } from "./adaptive-history.mjs";
import { previewNextAdaptiveWeek, applyNextAdaptiveWeek } from "./adaptive-next-week.mjs";
import { inspectProgressForecast, forecastStatusLabel } from "./progress-forecast.mjs";
import { initialApplication } from "./initial.mjs";
import { backupForExport, backupLimit, validateBackup, canonicalJSON } from "./app-data.mjs";
import { guestBackupSource, loadGuest, saveGuest, StoreChangedError } from "./local-store.mjs";
import { startAccountUI } from "./account-ui.mjs";
const stepLabels = ["Рекомендации","Цель","Максимумы","Мой план"];
const mainContent = document.getElementById("mainContent");
const stepNavigation = document.getElementById("stepNavigation");
const toastMessage = document.getElementById("toastMessage");
const dialogHost = document.getElementById("dialogHost");
const backupFile = document.getElementById("backupFile");
let toastHandle;
let pendingConfirmation = null;
let pendingReplan = null;


let application = initialApplication();
let savedApplication = application;
let syncSession;
let account;
let scopeVersion = 0;
let scopeLocked = false;
let actionInProgress = false;
let draftIsDirty = false;
let guestReadFailed = false;
let guestSnapshot = null;
let importRequest = 0;
const {
  bandSelection, bandName, selectedCrossfitDays, currentMaxima, maximumHistory,
  getWeekLog, summaryForWeek, estimateNextAdjustment, weekTypeLabel
} = createTraining(() => application);

function adopt(next) {
  savedApplication = next;
  application = structuredClone(next);
  renderApplication();
}

function selectScope(session, locked = false) {
  scopeVersion++;
  scopeLocked = locked;
  syncSession = session;
  mainContent.inert = false;
  stepNavigation.inert = false;
  closeDialog();
  if (locked) {
    stepNavigation.replaceChildren();
    mainContent.innerHTML = '<p>Загружаем данные аккаунта…</p>';
    return;
  }
  if (session) {
    adopt(session.getApplication());
    return;
  }
  try {
    guestSnapshot = guestBackupSource();
    const guest = loadGuest(guestSnapshot);
    guestReadFailed = false;
    adopt(guest);
  } catch {
    guestReadFailed = true;
    adopt(initialApplication());
    showToast("Не удалось прочитать локальный прогресс. Его можно скачать в исходном виде.");
  }
}

async function persistApplication(options = {}) {
  const scope = scopeVersion;
  try {
    const candidate = validateBackup(application);
    if (syncSession) await syncSession.save(candidate, savedApplication, options);
    else {
      if (guestReadFailed && !options.replace) throw new Error("Сохранение недоступно");
      const serialized = await saveGuest(candidate, guestSnapshot, () => scope === scopeVersion);
      if (scope !== scopeVersion) return false;
      guestSnapshot = serialized;
      guestReadFailed = false;
    }
    if (scope !== scopeVersion) return false;
    savedApplication = candidate;
    application = structuredClone(candidate);
    return true;
  } catch (failure) {
    if (scope !== scopeVersion) return false;
    application = structuredClone(savedApplication);
    console.error("Ошибка сохранения данных", failure);
    showToast(failure instanceof StoreChangedError
      ? "Данные изменились в другой вкладке. Скопируй несохранённый ввод и обнови страницу."
      : "Не удалось сохранить изменения. Проверь данные и доступ к хранилищу.");
    return false;
  }
}

function runAction(callback) {
  if (scopeLocked || actionInProgress) return;
  actionInProgress = true;
  void (async () => {
    try {
      await callback();
    } catch (failure) {
      console.error("Ошибка действия", failure);
      showToast("Действие не завершилось. Попробуй ещё раз.");
    } finally {
      actionInProgress = false;
      account?.wake();
    }
  })();
}

function lockPresentation() {
  const scope = scopeVersion;
  mainContent.inert = true;
  stepNavigation.inert = true;
  return () => {
    if (scope === scopeVersion) {
      mainContent.inert = false;
      stepNavigation.inert = false;
    }
  };
}
function updateDatePreview(){
  const dateField=document.getElementById("goalStartDate");
  const preview=document.getElementById("datePreview");
  if(!dateField||!preview)return;
  if(!validISODate(dateField.value)){
    preview.textContent="Укажи действительную дату начала программы.";
    return;
  }
  const chosenDays=[...document.querySelectorAll('input[name="crossfitDay"]:checked')].map(field=>Number(field.value));
  const crossfitText=chosenDays.length?chosenDays.map(index=>daysInfo[index].short).join(" · "):"Без CrossFit";
  const count=chosenDays.length>=4?2:3;
  preview.innerHTML=`<strong>${weekdayName(dateField.value)}, ${formatDate(dateField.value,{day:"numeric",month:"long",year:"numeric"})}</strong><div>Неделя: ${formatDate(dateField.value,{day:"numeric",month:"short"})} — ${formatDate(addDays(dateField.value,6),{day:"numeric",month:"short"})}</div><div>CrossFit: ${crossfitText} · ${count} профильные тренировки в обычную неделю</div>`;
}
function reschedulePlans(newStartDate){
  application.plans=application.plans.map(existingPlan=>{
    const startDate=addDays(newStartDate,existingPlan.index*7);
    return {...existingPlan,startDate,days:makeChronologicalDays(startDate,existingPlan.days)};
  });
  application.selectedDay=weekdayIndex(newStartDate);
}
function showToast(message){
  toastMessage.textContent=message;
  toastMessage.classList.add("show");
  clearTimeout(toastHandle);
  toastHandle=setTimeout(()=>toastMessage.classList.remove("show"),3500);
}
function closeDialog(){
  pendingConfirmation=null;
  pendingReplan=null;
  dialogHost.innerHTML="";
  account?.wake();
}
function requestConfirmation({title,message,confirmLabel="Продолжить",danger=false,onConfirm}){
  if(typeof onConfirm!=="function")return;
  pendingConfirmation=onConfirm;
  dialogHost.innerHTML=`<div class="dialog-backdrop"><div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirmationTitle" aria-describedby="confirmationText"><div class="eyebrow">ПОДТВЕРЖДЕНИЕ</div><h2 id="confirmationTitle">${escapeHTML(title)}</h2><p id="confirmationText" style="font-size:14px;line-height:1.7">${escapeHTML(message)}</p><div class="form-actions"><button type="button" class="ghost-button" data-action="close-dialog">Отмена</button><button type="button" class="${danger?"danger-button":"primary-button"}" data-action="confirm-pending">${escapeHTML(confirmLabel)}</button></div></div></div>`;
  dialogHost.querySelector('[data-action="confirm-pending"]')?.focus();
}
async function runConfirmedAction(){
  const confirmedAction=pendingConfirmation;
  closeDialog();
  if(!confirmedAction)return;
  try{await confirmedAction();}
  catch(error){console.error("Ошибка подтверждённого действия",error);showToast("Действие не выполнено. Попробуй ещё раз или восстанови страницу из резервной копии.");}
}
async function setStep(nextStep){
  if (nextStep === application.step || (nextStep === 3 && !application.plans.length)) return;
  application.step=nextStep;
  if (!await persistApplication()) return;
  renderApplication();
  window.scrollTo({top:0,behavior:"smooth"});
}
function renderNavigation(){
  stepNavigation.innerHTML=stepLabels.map((label,index)=>{
    const available=index!==3||application.plans.length>0;
    return `<button class="step-button ${application.step===index?"active":""}" data-action="navigate" data-index="${index}" ${available?"":"disabled"} aria-current="${application.step===index?"step":"false"}"><span class="step-count">${index+1}</span>${label}</button>`;
  }).join("");
}
function baseTopbar(rightText="ПОДГОТОВКА / ПЕРСОНАЛЬНЫЙ ПЛАН"){
  return `<header class="topbar"><div class="eyebrow">ENDURANCE LAB <span style="color:#557151"> / </span> ${application.step===3?"МОЙ ПРОГРЕСС":"ПЛАНИРОВАНИЕ"}</div><div class="micro">${rightText}</div></header>`;
}
function renderBandMode(){
  const selected=application.settings.bandsEnabled!==false;
  return `<div class="mode-switch" role="group" aria-label="Использование резинок"><span><strong>Резинки</strong></span><div class="mode-switch-actions"><label><input type="radio" name="bandsMode" value="on" ${selected?"checked":""}>С резинками</label><label><input type="radio" name="bandsMode" value="off" ${!selected?"checked":""}>Без резинок</label></div></div>`;
}
function renderCrossfitPicker(){
  const chosen=selectedCrossfitDays();
  return `<div class="weekday-picker">${daysInfo.map((entry,index)=>`<label class="weekday-toggle"><input type="checkbox" name="crossfitDay" value="${index}" ${chosen.includes(index)?"checked":""}><span>${entry.short}</span></label>`).join("")}</div>`;
}
function renderIntroduction(){
  const settings=application.settings;
  return `${baseTopbar()}<div class="hero-grid"><section class="hero"><span class="pill">Гибкая 16-недельная система</span><h1>Нужно <em>больше повторений.</em></h1><p class="lead">Личный тренер-планировщик для длинных непрерывных подходов. Цель → текущий максимум → тренировки → отметки → корректировка нагрузки.</p><button class="primary-button" data-action="navigate" data-index="1">Настроить мою цель <span aria-hidden="true">↗</span></button></section><aside class="hero-side"><div class="side-title">СТАРТОВЫЙ ОРИЕНТИР</div>${exerciseKeys.map(exerciseKey=>`<div class="goal-counter"><div class="counter-left"><span class="counter-number">${settings.goals[exerciseKey]}</span><span class="counter-unit">повторений подряд</span></div><div class="counter-right">${exerciseInfo[exerciseKey].title}</div></div>`).join("")}</aside></div>
  <div class="section-heading"><div><div class="eyebrow">ПРИНЦИПЫ</div><h2>Четыре опоры прогресса</h2></div><p>План предлагает постепенную нагрузку. Это ориентир, а не гарантия достижения максимума за конкретный срок.</p></div>
  <div class="rules-grid"><article class="rule"><div class="rule-number">01 / КАЧЕСТВО</div><h3>Техника прежде объёма</h3><p>Считай только корректные повторения. Сохраняй одинаковые критерии на тестах.</p></article><article class="rule"><div class="rule-number">02 / ЗАПАС</div><h3>Не каждый день — рекорд</h3><p>Обычные подходы выполняй с запасом 2–3 повторения. Максимумы проверяй на контрольных неделях.</p></article><article class="rule"><div class="rule-number">03 / РИТМ</div><h3>По твоему расписанию</h3><p>Выбери дни CrossFit: программа распределит силовую работу, плотность и длинные подходы, а при 4+ занятиях CrossFit сократит профильный объём.</p></article><article class="rule"><div class="rule-number">04 / АДАПТАЦИЯ</div><h3>Нагрузка по факту</h3><p>Отмечай реальные повторы, ощущение усилия и боль. Следующая неделя учитывает результаты.</p></article></div>
  <div class="warning-strip"><b>!</b><div><strong>Безопасность.</strong> Резинка подбирается по запасу 2–3 повторений; цвет и указанные килограммы не равны точной нагрузке в упражнении. Отжимания: лента поверх верхней части спины и под ладонями, не на шее. Приседания: под стопами и на верхней части плеч, не на шее. Не используй повреждённые ленты; контролируй их положение.  Не добавляй этот объём поверх тяжёлых WOD с теми же движениями. При боли в плечах или локтях прекрати провоцирующее упражнение; при сохраняющейся боли обратись к специалисту. Непривычный объём наращивай постепенно.</div></div>`;
}
function renderGoalSettings(){
  const settings=application.settings;
  return `${baseTopbar()}<section class="content-header"><div class="eyebrow">ШАГ 01 / НАСТРОЙКА</div><h1>Настрой <em style="color:var(--green);font-style:normal">неделю.</em></h1><p>Выбери стартовую дату, дни CrossFit и способ силовой работы. Программа распределит профильные тренировки по твоему расписанию.</p></section>
  <form class="form-panel" id="goalForm" novalidate>
  <div class="compact-section"><div class="section-title"><span class="section-number">01</span><h3>Расписание</h3></div>
    <div class="field" style="max-width:460px"><label for="goalStartDate">Дата старта</label><div class="date-layout"><input id="goalStartDate" name="goalStartDate" type="date" required value="${settings.startDate}"><button type="button" class="ghost-button" data-action="use-today-date">Сегодня</button></div></div>
    <div class="field" style="margin-top:18px"><label>В какие дни CrossFit?</label>${renderCrossfitPicker()}<span class="field-description">CrossFit — основная нагрузка. Профильные упражнения заменяют аналогичный объём WOD, а не добавляются сверху.</span></div>
    <div class="date-preview" id="datePreview" role="status"></div>
  </div>
  <div class="compact-section"><div class="section-title"><span class="section-number">02</span><h3>Использование резинок</h3></div>
    ${renderBandMode()}

  </div>
  <div class="compact-section"><div class="section-title"><span class="section-number">03</span><h3>Цель за один подход</h3></div>
    <div class="field-grid">${exerciseKeys.map(exercise=>`<div class="field"><label for="goal_${exercise}">${exerciseInfo[exercise].title}</label><input id="goal_${exercise}" name="goal_${exercise}" type="number" min="1" max="9999" step="1" required value="${settings.goals[exercise]}"></div>`).join("")}</div>
    <div class="field" style="max-width:430px;margin-top:18px"><label for="goalTechnique">Техника подтягиваний</label><select id="goalTechnique" name="goalTechnique"><option value="butterfly" ${settings.technique==="butterfly"?"selected":""}>Butterfly</option><option value="kipping" ${settings.technique==="kipping"?"selected":""}>Kipping</option><option value="strict" ${settings.technique==="strict"?"selected":""}>Строгие</option></select></div>
  </div>
  <div class="form-tip" style="margin-top:15px">В рабочем цикле тренируем качество и запас повторений, а не отказ каждый день. При 4+ днях CrossFit число профильных занятий снижается до двух. Уже созданные недели не меняются при редактировании расписания или резинок.</div>
  <div class="form-error" id="goalValidationMessage" role="alert" hidden></div><div class="form-actions"><button type="button" class="ghost-button" data-action="navigate" data-index="0">← Рекомендации</button><button type="button" class="primary-button" data-action="continue-to-maxima">Далее: максимумы →</button></div></form>`;
}
function renderBaselineSettings(){
  const baseline=application.baseline;
  return `${baseTopbar()}<section class="content-header"><div class="eyebrow">ШАГ 02 / НАЧАЛЬНАЯ ТОЧКА</div><h1 style="font-size:clamp(36px,5vw,60px)">Где ты <em style="font-style:normal;color:var(--green)">сейчас?</em></h1><p>Введи последние достоверные максимумы подряд <strong>с правильной техникой</strong>. Не обязательно проходить три теста за один день: лучше разделить их хотя бы на 48 часов.</p></section><form id="baselineForm" class="form-panel" novalidate><h3 style="margin-bottom:18px">Текущие рекорды за один подход</h3><div class="field-grid">${exerciseKeys.map(exerciseKey=>`<div class="field"><label for="baseline_${exerciseKey}">${exerciseInfo[exerciseKey].title}</label><input id="baseline_${exerciseKey}" name="baseline_${exerciseKey}" type="number" min="1" max="9999" step="1" required placeholder="Например, ${exerciseKey==="pulls"?20:exerciseKey==="pushes"?50:100}" value="${baseline[exerciseKey]||""}"><span class="field-description">Повторений без остановки</span></div>`).join("")}</div>
  ${application.settings.technique!=="strict"?`<div class="field" style="max-width:440px;margin-top:21px"><label for="baseline_strictPulls">Строгие подтягивания подряд (необязательно)</label><input id="baseline_strictPulls" name="baseline_strictPulls" type="number" min="0" max="999" step="1" placeholder="0 — пока неизвестно" value="${application.strictPulls||""}"><span class="field-description">Помогает подобрать силовые подходы. Если максимум неизвестен, приложение предложит облегчённый старт.</span></div>`:""}
  <div class="info-box">Если текущий максимум неизвестен — сначала протестируй его отдельно, после разминки. Строгие подтягивания не приравниваются к butterfly или kipping. Без корректного повторения сначала укрепляй технику с помощью ассистированного варианта.</div>
  <div class="form-error" id="baselineValidationMessage" role="alert" hidden></div><div class="form-actions"><button type="button" class="ghost-button" data-action="navigate" data-index="1">← Изменить цель</button><button type="button" class="primary-button" data-action="calculate-first-week">Рассчитать первую неделю ↗</button></div></form>`;
}
function renderMetricCards(){
  const maxima=currentMaxima();
  return `<div class="metric-strip">${exerciseKeys.map(exerciseKey=>{
    const goal=application.settings.goals[exerciseKey];
    const value=maxima[exerciseKey];
    const progress=clamp(Math.round(value/goal*100),0,100);
    return `<article class="metric-card"><div class="metric-header"><span>${exerciseInfo[exerciseKey].short}</span><span class="metric-dot" style="background:${exerciseInfo[exerciseKey].color}"></span></div><div class="metric-value">${value}<span style="font-size:13px;color:var(--muted);font-weight:550"> / ${goal}</span></div><div class="metric-footer">Подтверждённый максимум · ${progress}% цели</div><div class="metric-progress"><span style="width:${progress}%;background:${exerciseInfo[exerciseKey].color}"></span></div></article>`;
  }).join("")}</div>`;
}
function renderDayChip(plan,dayInfo){
  const completed=Boolean(getWeekLog(plan.index,dayInfo.index)?.saved)||Boolean((application.customSessions?.[`${plan.index}-${dayInfo.index}`]||[]).length);
  const selected=application.selectedDay===dayInfo.index;
  const isToday=dayInfo.date===localISOString(new Date());
  const monthName=formatDate(dayInfo.date,{month:"short"});
  return `<button class="day-chip ${selected?"selected":""} ${completed?"complete":""} ${dayInfo.kind==="rest"?"skip":""} ${isToday?"today":""}" data-action="select-day" data-index="${dayInfo.index}" title="${dayInfo.name} · ${formatDate(dayInfo.date,{day:"numeric",month:"long",year:"numeric"})}" aria-pressed="${selected}"><span>${dayInfo.short}</span><strong>${dateFromISO(dayInfo.date).getDate()}</strong><span class="day-month">${monthName}</span><span class="day-circle"></span></button>`;
}
function unresolvedPain(plan){
  if(plan.index!==application.plans.length-1)return [];
  const report=inspectTrainingHistory(application);
  return exerciseKeys.filter(exercise=>report.painEvents[exercise].length&&
    (!plan.adaptation?.painRecovery?.[exercise]||canonicalJSON(report.painEvents[exercise])!==canonicalJSON(plan.adaptation?.painClearance?.[exercise]??[])));
}
function renderTrainingSession(plan,dayInfo){
  const saved=getWeekLog(plan.index,dayInfo.index);
  const blocked=dayInfo.date>=localISOString(new Date())?unresolvedPain(plan):[];
  const pausedTask=task=>blocked.includes(task.exercise)&&!(saved?.saved&&saved.checks?.[task.taskId]);
  const tasks=dayInfo.tasks.map(task=>{
    if(pausedTask(task))return `<div class="subtle-alert" role="status"><strong>${escapeHTML(exerciseInfo[task.exercise].title)}</strong>: задание на паузе из-за боли. Не выполняй провоцирующее движение до явного подтверждения восстановления.</div>`;
    const checked=Boolean(saved?.checks?.[task.taskId]);
    const count=saved?.actual?.[task.taskId]??"";
    const exerciseLabel=exerciseInfo[task.exercise]?.title||task.exercise;
    const techniqueLabel=task.exercise==="pulls"?({strict:"Строгие",butterfly:"Butterfly",kipping:"Kipping",assisted:"С помощью"}[task.variant]??(task.taskId==="strength_strict"?"Строгие":"")):"";
    const name=exerciseLabel+(techniqueLabel?" · "+techniqueLabel:"")+(task.test&&plan.adaptation?.revision===22?" · один подход без боли":"");
    const originalTargets=task.setTargets??Array.from({length:task.sets},()=>task.reps);
    const prescription=saved?.taskFeedback?.[task.taskId]?.dayPrescription;
    const targets=prescription?.setTargets??originalTargets;
    const expression=task.test?"1 подход · максимум":!targets.length?"Согласованный пропуск":targets.every(amount=>amount===targets[0])?targets.length+" × "+targets[0]:targets.join(" / ");
    const tag=task.tag==="EMOM"?"Выносливость":task.tag;
    const continuous=task.test||dayInfo.role==="long";
    const actualLabel=continuous?"Повторения подряд (1 подход)":"Факт, всего";
    const description=task.tag==="EMOM"?"Выполняй обычные подходы с отдыхом между ними.":task.description;
    return `<div class="task-row"><input type="checkbox" data-task-check="${task.taskId}" id="task_${task.taskId}" aria-label="Отметить: ${escapeHTML(name)}" ${checked?"checked":""}><div><label class="task-name" for="task_${task.taskId}">${escapeHTML(name)}${tag?` <span class="task-tag">${escapeHTML(tag)}</span>`:""}</label><div class="task-prescription">${expression}${task.bandCode!=="off"?` · ${escapeHTML(bandName(task.exercise,task.bandCode))}`:""}${task.restSeconds!==undefined&&task.sets>1?` · отдых ${task.restSeconds} сек.`:""}</div><div class="task-note">${escapeHTML(description)}</div>${plan.adaptation?.painRecovery?.[task.exercise]?.returning?'<div class="subtle-alert" role="status">Возвращение после боли: не выше RPE 5. Остановись при появлении боли.</div>':""}<label class="pain-label"><input type="checkbox" data-task-pain="${task.taskId}" ${saved?.taskFeedback?.[task.taskId]?.pain?"checked disabled":""}> Боль в этом упражнении</label><div class="rpe-inline"><label for="effort_${task.taskId}">RPE упражнения</label><select id="effort_${task.taskId}" data-task-effort="${task.taskId}"><option value="">Не указано</option>${[1,2,3,4,5,6,7,8,9,10].map(value=>`<option value="${value}" ${saved?.taskExertions?.[task.taskId]===value?"selected":""}>${value}</option>`).join("")}</select></div></div><div class="actual-field"><label for="actual_${task.taskId}">${actualLabel}</label><input id="actual_${task.taskId}" data-task-actual="${task.taskId}" type="number" min="0" max="99999" step="1" placeholder="${task.test?"Повторы":targets.reduce((total,amount)=>total+amount,0)}" value="${escapeHTML(count)}"></div></div>`;
  }).join("");
  if(dayInfo.tasks.length&&dayInfo.tasks.every(pausedTask))return `<div class="task-list">${tasks}</div>`;
  return `${dayInfo.crossfit?'<div class="subtle-alert">День CrossFit. Записывай только повторения нашей тренировки, без WOD. Если WOD нагружает те же мышцы, выполни профильное упражнение после него только при достаточном восстановлении.</div>':""}<div class="task-list">${tasks}</div><div class="session-footer"><div class="session-controls"><div><label for="sessionExertion">Общий RPE тренировки</label><select id="sessionExertion"><option value="">Выбери усилие</option>${[1,2,3,4,5,6,7,8,9,10].map(value=>`<option value="${value}" ${saved?.exertion===value?"selected":""}>${value} / ${value<=6?"легко":value===7?"рабочая":value===8?"тяжело":"очень тяжело"}</option>`).join("")}</select></div><div><label for="sessionNotes">Заметки</label><textarea id="sessionNotes" maxlength="1000" placeholder="Самочувствие, техника…">${escapeHTML(saved?.notes||"")}</textarea></div></div><label class="pain-label"><input type="checkbox" id="sessionPain" ${saved?.pain?"checked disabled":""}> Боль во время тренировки (если невозможно указать упражнение)</label><div class="session-button-row"><button type="button" class="primary-button" data-action="save-session">${saved?.saved?"Обновить результат":"Сохранить тренировку"}</button><span class="saved-chip">${saved?.saved?"✓ Результат записан":"Отметь выполненные задания и RPE"}</span></div></div>`;
}
function renderRecoverySession(plan,dayInfo){
  const saved=getWeekLog(plan.index,dayInfo.index);
  return `<div class="info-box" style="margin-top:0">20–30 минут спокойной ходьбы, лёгкой аэробной работы или мобилизации. Можно выбрать полный отдых. Не обязательно заполнять этот день нагрузкой.</div><div class="session-footer"><label class="pain-label"><input type="checkbox" id="recoveryComplete" ${saved?.saved?"checked":""}> Отметить восстановление</label><div class="session-button-row"><button type="button" class="secondary-button" data-action="save-recovery">Сохранить отметку</button></div></div>`;
}
function renderCrossfitSession(){
  return '<div class="info-box" style="margin-top:0">Сегодня CrossFit без дополнительной профильной тренировки. Заполнять результаты WOD не нужно.</div>';
}
function renderCustomList(plan,dayInfo){
  if(dayInfo.kind==="training"||dayInfo.kind==="crossfit")return "";
  const entries=application.customSessions?.[`${plan.index}-${dayInfo.index}`]||[];
  return `<div class="custom-section"><div class="custom-heading"><div><h4>Своя тренировка</h4><span class="field-description">Дополнительная работа учитывается при расчёте следующей недели</span></div><button type="button" class="plus-button" title="Добавить упражнение" aria-label="Добавить упражнение" data-action="add-custom"><span aria-hidden="true">+</span></button></div>${entries.length?`<div class="custom-list">${entries.map(entry=>`<div class="custom-item"><div><strong>${escapeHTML(entry.label)}</strong><small>${entry.sets} × ${entry.reps} · ${bandName(entry.exercise,entry.bandCode)} · RPE ${entry.exertion}/10</small></div><button type="button" class="custom-edit" data-action="edit-custom" data-custom-id="${escapeHTML(entry.id)}">Изменить</button><button type="button" class="custom-remove" aria-label="Удалить упражнение" data-action="remove-custom" data-custom-id="${escapeHTML(entry.id)}">×</button></div>`).join("")}</div>`:`<p class="light-note">Можно добавить упражнение, но день отдыха лучше сохранять свободным после тяжёлых занятий.</p>`}</div>`;
}
function renderDayDetail(plan,dayInfo){
  const kind=dayInfo.kind==="training"?"Профильная тренировка":dayInfo.kind==="crossfit"?"CrossFit":dayInfo.kind==="recovery"?"Восстановление":"Отдых";
  const heading=dayInfo.role==="strength"?(dayInfo.tasks.some(task=>task.bandCode&&task.bandCode!=="off")?"Сила и резинки":"Сила"):dayInfo.role==="density"?"Плотность работы":dayInfo.role==="long"?"Непрерывные подходы":dayInfo.role?.startsWith("test")?"Контрольный максимум":kind;
  const blocked=dayInfo.date>=localISOString(new Date())&&!getWeekLog(plan.index,dayInfo.index)?.saved?unresolvedPain(plan):[];
  const missingBlocked=blocked.filter(exercise=>!dayInfo.tasks.some(task=>task.exercise===exercise));
  const blockedNotice=missingBlocked.length?`<div class="subtle-alert" role="status">На паузе до подтверждения восстановления: ${missingBlocked.map(exercise=>escapeHTML(exerciseInfo[exercise].short)).join(", ")}.</div>`:"";
  const content=dayInfo.kind==="training"?renderTrainingSession(plan,dayInfo):dayInfo.kind==="crossfit"?renderCrossfitSession(plan,dayInfo):dayInfo.kind==="recovery"?renderRecoverySession(plan,dayInfo):`<div class="info-box" style="margin-top:0">Полноценный отдых, сон и восстановление. Дополнительная тренировка здесь необязательна.</div>`;
  return `<section class="session-detail"><div class="session-top"><div><div class="eyebrow" style="font-size:10px">${dayInfo.name.toUpperCase()} · ${formatDate(dayInfo.date)}</div><h3>${heading}</h3><p>${dayInfo.crossfit?"День CrossFit":"План на выбранный день"}</p></div><span class="session-kind ${dayInfo.kind}">${kind}</span></div>${blockedNotice}${content}${renderCustomList(plan,dayInfo)}</section>`;
}
function renderInsight(plan){
  const summary=summaryForWeek(plan.index);
  const recoveryDays=plan.days.filter(entry=>entry.kind==="recovery"||entry.kind==="rest");
  const completedRecovery=recoveryDays.filter(entry=>getWeekLog(plan.index,entry.index)?.saved).length;
  const percentage=Math.round(summary.required?summary.finished/summary.required*100:0);
  const following=estimateNextAdjustment(plan,summary);
  const warning=summary.sessionsWithPain>0||Boolean(plan.engine&&plan.days.some(day=>{const log=getWeekLog(plan.index,day.index);return log?.crossfit?.pain||Object.values(log?.crossfit?.movements??{}).some(row=>row.pain)||Object.values(log?.taskFeedback??{}).some(row=>row.pain);}));
  return `<aside class="insight-panel"><div class="insight-heading"><h3>Итоги недели</h3><span class="week-counter">${plan.weekNumber}/16${plan.index>=16?"+":""}</span></div><div class="big-progress"><div class="ring" style="--progress:${percentage}%"><span>${percentage}%</span></div><div><div class="insight-metric">${summary.finished} / ${summary.required}</div><div class="insight-caption">профильных тренировок</div></div></div><div class="insight-divider"></div><div><div class="mini-stat"><span>Задания</span><strong>${summary.checkedCount}/${summary.taskCount||summary.required}</strong></div>${summary.adjustedCount?`<div class="mini-stat"><span>Скорректированные задания</span><strong>${summary.adjustedCount}</strong></div>`:""}${summary.pausedCount?`<div class="mini-stat"><span>Согласованные пропуски</span><strong>${summary.pausedCount}</strong></div>`:""}<div class="mini-stat"><span>Свои упражнения</span><strong>${summary.extraCount}</strong></div><div class="mini-stat"><span>Средний RPE</span><strong>${summary.averageExertion?summary.averageExertion.toFixed(1):"—"}/10</strong></div><div class="mini-stat"><span>Дни с отметкой восстановления</span><strong>${completedRecovery}/${recoveryDays.length}</strong></div></div><div class="action-panel"><h3>${warning?"Нужна осторожность":"Следующая адаптация"}</h3><p>${warning?"Есть отметка о боли. Провоцирующие движения на паузе до явного подтверждения восстановления.":escapeHTML(plan.adaptation?.revision===22?plan.rationale:plan.engine?"Следующая неделя рассчитывается индивидуально по каждому упражнению.":following.rationale)}</p><div class="progress-tags"><span class="progress-tag ${plan.deloadWeek?"alert":"good"}">${weekTypeLabel(plan)}</span><span class="progress-tag">${plan.engine?(plan.adaptation?.revision===22?"Engine 2.2":plan.adaptation?.weeklyCeiling?"Engine 2.1":"Engine 2.0"):`${Math.round(plan.crossfitFactor*100||100)}% из-за CrossFit`}</span></div></div><div class="light-note">Прошедшие недели не пересчитываются. Дополнительные упражнения и RPE влияют на следующий план.</div></aside>`;
}
function renderLongHistory(){
  const measured=[];
  for(const plan of application.plans){
    if(plan.testWeek)continue;
    const dayInfo=plan.days.find(entry=>entry.role==="long"||entry.tasks?.some(task=>task.taskId.startsWith("sat_")));
    if(!dayInfo)continue;
    const entry=getWeekLog(plan.index,dayInfo.index);
    if(entry?.saved)measured.push({plan,day: dayInfo,entry});
  }
  if(!measured.length)return "";
  const rows=measured.slice(-10).reverse().map(({plan,day: dayInfo,entry})=>{
    const columns=exerciseKeys.map(exercise=>{
      const task=dayInfo.tasks.find(item=>item.exercise===exercise);
      if(!task||!entry.checks?.[task.taskId])return "<td>—</td>";
      const observed=Number(entry.actual?.[task.taskId])||0;
      const prescription=entry.taskFeedback?.[task.taskId]?.dayPrescription;
      if(prescription?.phase==="pause")return "<td>Пропуск</td>";
      const target=prescription?prescription.setTargets.reduce((total,amount)=>total+amount,0):task.target;
      return `<td><strong>${observed}</strong> <span style="color:var(--soft)">/ ${target}${target!==task.target?` (исх. ${task.target})`:""}</span></td>`;
    }).join("");
    return `<tr><td><strong>${plan.weekNumber}</strong></td><td>${formatDate(dayInfo.date)}</td>${columns}<td>${entry.exertion??"—"}/10</td></tr>`;
  }).join("");
  return `<section class="chart-panel"><div class="chart-heading"><div><h3>Непрерывные подходы</h3><p>Факт / план в длинных подходах · последние 10 записей</p></div></div><div class="history-table-wrap"><table class="history-table"><thead><tr><th>Неделя</th><th>Дата</th><th>Подтягивания</th><th>Отжимания</th><th>Приседания</th><th>RPE</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}
function renderChart(){
  const history=maximumHistory();
  const size={width:880,height:215,left:48,right:17,top:20,bottom:36};
  const graphWidth=size.width-size.left-size.right;
  const graphHeight=size.height-size.top-size.bottom;
  const maxWeek=Math.max(16,application.plans.length);
  const coordinateX=week=>size.left+graphWidth*(week/maxWeek);
  const coordinateY=percentage=>size.top+graphHeight*(1-clamp(percentage,0,120)/120);
  const gridLines=[0,25,50,75,100].map(level=>`<g><line x1="${size.left}" x2="${size.width-size.right}" y1="${coordinateY(level)}" y2="${coordinateY(level)}" stroke="#35434c" stroke-dasharray="3 7"/><text x="${size.left-10}" y="${coordinateY(level)+3}" text-anchor="end" font-size="11" fill="#8f9eab">${level}%</text></g>`).join("");
  const ticks=[0,4,8,12,16].filter(week=>week<=maxWeek).map(week=>`<text x="${coordinateX(week)}" y="${size.height-10}" text-anchor="middle" font-size="11" fill="#8f9eab">${week}</text>`).join("");
  const lines=exerciseKeys.map(exerciseKey=>{
    const color=exerciseInfo[exerciseKey].color;
    const segments=[];
    for(const entry of history){
      const pointX=coordinateX(entry.week);
      const pointY=coordinateY(entry.maxima[exerciseKey]/application.settings.goals[exerciseKey]*100);
      if(segments.length)segments.push(`${pointX},${segments.at(-1).split(",")[1]}`);
      segments.push(`${pointX},${pointY}`);
    }
    const points=segments.join(" ");
    const circles=history.map(entry=>`<circle cx="${coordinateX(entry.week)}" cy="${coordinateY(entry.maxima[exerciseKey]/application.settings.goals[exerciseKey]*100)}" r="4.5" fill="${color}" stroke="#152027" stroke-width="2"><title>${escapeHTML(entry.label)}: ${entry.maxima[exerciseKey]} из ${application.settings.goals[exerciseKey]}</title></circle>`).join("");
    return `<polyline fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${points}"/>${circles}`;
  }).join("");
  return `<section class="chart-panel"><div class="chart-heading"><div><h3>Динамика подтверждённых максимумов</h3><p>Процент от цели · обновляется после контрольных тестов или ручного ввода</p></div><div class="chart-legend">${exerciseKeys.map(exerciseKey=>`<span><i class="legend-color" style="background:${exerciseInfo[exerciseKey].color}"></i>${exerciseInfo[exerciseKey].short}</span>`).join("")}</div></div><div class="chart-container"><svg viewBox="0 0 ${size.width} ${size.height}" role="img" aria-label="График подтверждённых максимумов относительно целей по неделям">${gridLines}${ticks}${lines}</svg></div><div class="history-note">Линии соединяют только зарегистрированные результаты. Между тестами значение остаётся последним подтверждённым, а не прогнозом.</div></section>`;
}
function renderProgressForecast(){
  const forecast=inspectProgressForecast(application,localISOString(new Date()));
  const techniqueLabel={strict:"строгие",kipping:"Kipping",butterfly:"Butterfly"}[forecast.technique];
  const rows=exerciseKeys.map(exercise=>{
    const movement=forecast.movements[exercise];
    const current=movement.latest?movement.latest.amount+" / "+movement.goal+" · "+formatDate(movement.latest.date):"Исходный ориентир: "+movement.baseline+" / "+movement.goal;
    const checkpoints=movement.checkpoints.map(point=>`<div class="mini-stat"><span>Через ${point.weeks} нед. от замера</span><strong>${point.low===point.high?point.low:point.low+"–"+point.high}</strong></div>`).join("");
    const window=movement.goalWindow;
    const timing=movement.status==="scenario"?(window?`Условный срок: ${window.earliest===window.latest?window.latest:window.earliest+"–"+window.latest} нед. от замера.`:"Цель за пределами 12-недельного сценария; срок не рассчитывается."):"";
    return `<div class="custom-section"><h4>${exerciseInfo[exercise].short}${exercise==="pulls"?" · "+techniqueLabel:""}</h4><p>${escapeHTML(current)}</p><p class="light-note">${escapeHTML(forecastStatusLabel(movement.status))} · замеров за 112 дней: ${movement.observations}.</p>${checkpoints}${timing?`<p class="light-note">${escapeHTML(timing)}</p>`:""}</div>`;
  }).join("");
  return `<section class="chart-panel" id="progressForecast"><div class="chart-heading"><div><h3>Сценарий достижения цели</h3><p>До 12 недель от последнего сопоставимого замера. Не гарантия результата и не назначение нагрузки.</p></div></div><p class="light-note">Нужно минимум три замера за период от 28 дней. Используются введённые проверенные максимумы и подходящие контрольные подходы без резинок, боли и пауз. Обычные тренировочные повторения не считаются максимумами.</p>${rows}${forecast.strictPulls!==null?`<p class="light-note">Строгие подтягивания: отдельный текущий ориентир ${forecast.strictPulls}. История строгих максимумов для независимого прогноза не сохраняется; сценарий подтягиваний выше относится только к выбранной технике ${techniqueLabel}.</p>`:""}</section>`;
}
function renderDashboard(){
  const plan=application.plans[application.viewWeek];
  if(!plan)return renderIntroduction();
  const dayInfo=getWeekdayEntry(plan.days,application.selectedDay)||plan.days[0];
  const last=application.viewWeek===application.plans.length-1;
  const summary=summaryForWeek(plan.index);
  const strengthDay=plan.days.find(entry=>entry.role==="strength")||plan.days.find(entry=>entry.tasks?.some(task=>task.taskId==="tue_technique"));
  const strengthSummary=strengthDay?.tasks.filter(task=>task.strengthBand||task.bandCode&&task.bandCode!=="off").map(task=>`${exerciseInfo[task.exercise].short}: ${bandName(task.exercise,task.bandCode)}`).join(" · ")||"Собственный вес";
  return `${baseTopbar("АДАПТИВНЫЙ ПЛАН")}
  <div class="dashboard-title"><div><div class="eyebrow">НЕДЕЛЯ ${String(plan.weekNumber).padStart(2,"0")} · ${weekTypeLabel(plan).toUpperCase()}</div><h1>Твой план<span style="color:var(--green)">.</span></h1><p>${formatDate(plan.startDate,{day:"numeric",month:"long",year:"numeric"})} — ${formatDate(addDays(plan.startDate,6),{day:"numeric",month:"long",year:"numeric"})}</p><span class="week-date-caption">CrossFit: ${(plan.crossfitDays||[1,3,5]).map(index=>daysInfo[index].short).join(" · ")||"нет"} · Профильных тренировок: ${summary.required}</span></div><div class="dashboard-actions"><button class="ghost-button small-button" data-action="previous-week" ${application.viewWeek===0?"disabled":""}>← Назад</button><button class="ghost-button small-button" data-action="next-view-week" ${last?"disabled":""}>Вперёд →</button><button class="secondary-button small-button" data-action="edit-date">Настройки</button><button class="secondary-button small-button" data-action="edit-maxima">Максимумы</button></div></div>
  ${renderMetricCards()}
  <div class="week-layout"><section class="weekly-panel"><div class="week-panel-heading"><h3>Твоя неделя</h3><span class="week-counter">${plan.testWeek?"Контрольные подходы":plan.deloadWeek?"Снижение нагрузки":`${summary.required} профильных занятия`}</span></div><div class="day-list">${plan.days.map(entry=>renderDayChip(plan,entry)).join("")}</div>${renderDayDetail(plan,dayInfo)}</section>${renderInsight(plan)}</div>
  ${dayInfo.kind==="training"&&dayInfo.role==="strength"&&!plan.testWeek&&!plan.deloadWeek?`<div class="info-box" style="margin-top:14px"><strong>Силовой день:</strong> ${strengthSummary}. ${plan.engine?"Сопротивление выбирается вручную, повторения адаптируются отдельно.":"RPE 7–8; повышение резинки только после двух успешных тренировок на верхней границе диапазона."} ${plan.engine?"Если WOD нагружает те же мышцы, скорректируй профильную работу после CrossFit.":"Силовая работа <strong>заменяет</strong> аналогичные упражнения WOD."}</div>`:""}
  ${last&&!plan.testWeek&&plan.days.some(day=>day.date>localISOString(new Date())&&day.tasks.length)?`<section class="chart-panel next-week-panel"><div><h3>Корректировка текущей недели</h3><p class="light-note">Учитывай дополнительную нагрузку и восстановление. Только будущие дни без записей.</p></div><button type="button" class="secondary-button" data-action="replan-week">Пересчитать остаток недели</button></section>`:""}
  ${last?`<section class="chart-panel next-week-panel"><div><h3>Следующая неделя</h3><p class="light-note" style="margin:5px 0 0">Нагрузка автоматически рассчитывается по максимумам, повторениям и RPE.</p></div><div class="dashboard-actions"><button type="button" class="primary-button" data-action="generate-next">${addDays(plan.startDate,13)<localISOString(new Date())?"Возобновить план":"Сформировать неделю "+(plan.weekNumber+1)} ↗</button></div></section>`:""}
  <details class="history-collapse"><summary>История и график прогресса</summary>${renderLongHistory()}${renderChart()}${renderProgressForecast()}</details>
  <div class="toolbar"><button class="ghost-button small-button" data-action="export-backup">↓ Резервная копия</button><button class="ghost-button small-button" data-action="import-backup">↑ Импорт</button><button class="ghost-button small-button" data-action="print-plan">⎙ Печать</button><button class="ghost-button small-button" data-action="reset-all">Сбросить программу</button></div>
  <div class="footer"><span>Прогрессия — консервативная тренировочная эвристика. При боли или ухудшении техники нагрузку уменьшают.</span></div>`;
}
function renderApplication(){
  draftIsDirty = false;
  renderNavigation();
  mainContent.innerHTML=application.step===0?renderIntroduction():application.step===1?renderGoalSettings():application.step===2?renderBaselineSettings():renderDashboard();
  if(application.step===1){updateDatePreview();}
  if (!syncSession && guestReadFailed) {
    mainContent.insertAdjacentHTML("beforeend", '<div class="toolbar"><button class="ghost-button small-button" data-action="export-backup">Скачать исходное сохранение</button><button class="ghost-button small-button" data-action="import-backup">Восстановить из JSON</button></div>');
  }
}
function showGoalValidation(message,field){
  const warning=document.getElementById("goalValidationMessage");
  if(warning){warning.textContent=message;warning.hidden=false;}
  if(field){field.setAttribute("aria-invalid","true");field.focus();}
  showToast(message);
}
async function storeGoals(form){
  if(!form)return;
  const goals={};
  for(const exercise of exerciseKeys){
    const field=form.elements.namedItem(`goal_${exercise}`);
    const amount=numericValue(field?.value);
    if(amount===null){showGoalValidation(`Укажи корректную цель для упражнения «${exerciseInfo[exercise].title}».`,field);return;}
    goals[exercise]=amount;
  }
  const dateField=form.elements.namedItem("goalStartDate");
  const startDate=dateField?.value||"";
  if(!validISODate(startDate)){showGoalValidation("Укажи корректную дату.",dateField);return;}
  const technique=form.elements.namedItem("goalTechnique")?.value;
  if(!["strict","kipping","butterfly"].includes(technique)){showGoalValidation("Выбери технику подтягиваний.");return;}
  const bandsEnabled=document.querySelector('input[name="bandsMode"]:checked')?.value==="on";
  const bands={};
  for(const exercise of ["pushes","squats"]){
    const chosen=bandsEnabled&&application.plans.length&&application.settings.bandsEnabled?bandSelection(exercise):"light";
    if(!bandOptions.some(option=>option.code===chosen&&chosen!=="off")){showGoalValidation("Укажи доступный уровень резинки.");return;}
    bands[exercise]=chosen;
  }
  const crossfitDays=[...form.querySelectorAll('input[name="crossfitDay"]:checked')].map(field=>Number(field.value)).sort((first,second)=>first-second);
  const hasPlans=application.plans.length>0;
  const restart=hasPlans&&technique!==application.settings.technique;
  const reschedule=hasPlans&&startDate!==application.settings.startDate;
  const changedBands=bandsEnabled!==application.settings.bandsEnabled||bands.pushes!==bandSelection("pushes")||bands.squats!==bandSelection("squats");
  const apply=async()=>{
    if(restart){application.plans=[];application.logs={};application.customSessions={};application.manualMaxima=[];application.viewWeek=0;}
    else if(reschedule)reschedulePlans(startDate);
    application.settings={...application.settings,goals,technique,bandsEnabled,bands,crossfitDays,startDate,bandOverrideWeek:changedBands?application.plans.length:(application.settings.bandOverrideWeek||0)};
    application.step=application.plans.length?3:2;
    if (!await persistApplication({replace:restart})) return;
    renderApplication();
    window.scrollTo({top:0,behavior:"smooth"});
    showToast(hasPlans?"Настройки сохранены. Новое расписание и резинки применятся к следующим неделям.":"Настройки сохранены. Введи максимумы.");
  };
  if(restart){requestConfirmation({title:"Перезапустить программу?",message:"Изменение техники подтягиваний сбросит тренировочную историю. Сначала экспортируй резервную копию.",danger:true,confirmLabel:"Начать заново",onConfirm:apply});return;}
  if(reschedule){requestConfirmation({title:"Перенести календарь?",message:"Все даты уже созданных недель и записей сдвинутся вслед за датой начала. Фактические результаты сохранятся.",confirmLabel:"Изменить даты",onConfirm:apply});return;}
  await apply();
}
function showBaselineValidation(message,field){
  const warning=document.getElementById("baselineValidationMessage");
  if(warning){warning.hidden=false;warning.textContent=message;}
  if(field){field.setAttribute("aria-invalid","true");field.focus();}
  showToast(message);
}
async function storeBaseline(form){
  if(!form)return;
  const latest={};
  for(const exerciseKey of exerciseKeys){
    const field=form.elements.namedItem(`baseline_${exerciseKey}`);
    const amount=numericValue(field?.value);
    if(amount===null){
      showBaselineValidation(`Укажи максимум для упражнения «${exerciseInfo[exerciseKey].title}»: целое число от 1 до 9999.`,field);
      return;
    }
    latest[exerciseKey]=amount;
  }
  const strictField=form.elements.namedItem("baseline_strictPulls");
  const strictAmount=application.settings.technique==="strict"?latest.pulls:numericValue(strictField?.value===""?0:strictField?.value,0,999);
  if(strictAmount===null){showBaselineValidation("Укажи корректный максимум строгих подтягиваний от 0 до 999.",strictField);return;}
  const createFirstWeek=async()=>{
    const replacesPlan = application.plans.length > 0;
    try{
      const initial={...application,strictPulls:strictAmount,baseline:latest,plans:[],logs:{},customSessions:{},manualMaxima:[],viewWeek:0,step:2};
      const options={simple:true,firstWeek:true,asOf:initial.settings.startDate};
      const preview=previewNextAdaptiveWeek(initial,options);
      if(preview.status!=="preview")throw new Error("Initial plan unavailable");
      application=applyNextAdaptiveWeek(initial,preview,options.asOf);
      if (!await persistApplication({replace:replacesPlan})) return;
      renderApplication();
      window.scrollTo({top:0,behavior:"smooth"});
      showToast("Первая неделя рассчитана. Отмечай выполненные задания!");
    }catch(error){
      console.error("Ошибка расчёта плана",error);
      showBaselineValidation("Не удалось рассчитать план. Проверь максимумы и дату начала, затем попробуй ещё раз.");
    }
  };
  if(application.plans.length){
    requestConfirmation({title:"Начать программу заново?",message:"Все прежние планы и тренировочные отметки будут удалены. Перед продолжением скачай резервную копию.",confirmLabel:"Создать новую программу",danger:true,onConfirm:createFirstWeek});
    return;
  }
  await createFirstWeek();
}
async function saveTrainingSession(){
  const plan=application.plans[application.viewWeek];
  const dayInfo=getWeekdayEntry(plan.days,application.selectedDay);
  if(dayInfo.kind!=="training")return;
  const previous=getWeekLog(plan.index,dayInfo.index);
  const checks={},actual={},taskExertions={},taskFeedback={};
  let invalidatedDetails=false;
  for(const task of dayInfo.tasks){
    const checkbox=mainContent.querySelector(`[data-task-check="${task.taskId}"]`);
    const input=mainContent.querySelector(`[data-task-actual="${task.taskId}"]`);
    if(!checkbox&&!input){
      if(previous?.checks?.[task.taskId]!==undefined)checks[task.taskId]=previous.checks[task.taskId];
      if(previous?.actual?.[task.taskId]!==undefined)actual[task.taskId]=previous.actual[task.taskId];
      if(previous?.taskExertions?.[task.taskId]!==undefined)taskExertions[task.taskId]=previous.taskExertions[task.taskId];
      if(previous?.taskFeedback?.[task.taskId]!==undefined)taskFeedback[task.taskId]=previous.taskFeedback[task.taskId];
      continue;
    }
    const taskPain=Boolean(mainContent.querySelector(`[data-task-pain="${task.taskId}"]`)?.checked);
    const marked=Boolean(checkbox?.checked);
    const observed=input?.value.trim()??"";
    const oldFeedback=previous?.taskFeedback?.[task.taskId];
    const prescription=oldFeedback?.dayPrescription;
    if(prescription&&!marked){showToast("Сохрани отметку ранее принятого задания.");return;}
    if(marked){
      const amount=observed===""?null:numericValue(observed,task.test&&!taskPain?1:0,task.test?9999:99999);
      if(amount===null){showToast("Введи число повторений: "+exerciseInfo[task.exercise].title);input?.focus();return;}
      if(prescription?.phase==="pause"&&amount!==0){showToast("Для согласованного пропуска укажи 0.");return;}
      checks[task.taskId]=true;
      actual[task.taskId]=amount;
      const effortField=mainContent.querySelector(`[data-task-effort="${task.taskId}"]`);
      const effortValue=Number(effortField?.value);
      if(effortField?.value&&Number.isInteger(effortValue)&&effortValue>=1&&effortValue<=10)taskExertions[task.taskId]=effortValue;
      if(oldFeedback){
        const feedback={...oldFeedback};
        if(previous.actual?.[task.taskId]!==amount){
          for(const field of ["actualSets","restSeconds","activeSeconds","uninterrupted"]){
            if(Object.hasOwn(feedback,field)){delete feedback[field];invalidatedDetails=true;}
          }
        }
        if(task.test&&plan.adaptation?.revision===22)feedback.uninterrupted=true;
        if(taskPain)feedback.pain=true;
        if(Object.keys(feedback).length)taskFeedback[task.taskId]=feedback;
      }else if((task.test||dayInfo.role==="long")&&amount>0&&(!previous?.checks?.[task.taskId]||task.test&&plan.adaptation?.revision===22)){
        taskFeedback[task.taskId]={uninterrupted:true};
      }
      if(taskPain)taskFeedback[task.taskId]={...taskFeedback[task.taskId],pain:true};
    }else{
      if(oldFeedback&&Object.keys(oldFeedback).some(key=>key!=="pain")){showToast("Для сохранения ранее записанных подробностей не снимай отметку выполнения.");return;}
      if(taskPain||oldFeedback?.pain)taskFeedback[task.taskId]={pain:true};
      if(observed!==""&&Number(observed)>0){showToast("Отметь упражнение с введёнными повторениями.");return;}
      checks[task.taskId]=false;
      actual[task.taskId]=0;
    }
  }
  const noCompletedTasks=!Object.values(checks).some(Boolean);
  const allPaused=dayInfo.tasks.length>0&&dayInfo.tasks.every(task=>taskFeedback[task.taskId]?.dayPrescription?.phase==="pause");
  const pain=Boolean(previous?.pain||document.getElementById("sessionPain")?.checked);
  const abortedWithPain=noCompletedTasks&&(pain||Object.values(taskFeedback).some(feedback=>feedback.pain));
  const effortField=document.getElementById("sessionExertion");
  const exertion=allPaused||abortedWithPain&&!effortField?.value?undefined:Number(effortField?.value);
  if(!allPaused&&!abortedWithPain&&(!Number.isInteger(exertion)||exertion<1||exertion>10)){showToast("Выбери оценку тяжести тренировки (RPE).");return;}
  const notes=String(document.getElementById("sessionNotes")?.value||"").slice(0,1000);
  const applySession=async()=>{
    application.logs[`${plan.index}-${dayInfo.index}`]={saved:true,checks,actual,taskExertions,
      ...(previous?.crossfit?{crossfit:previous.crossfit}:{}),...(Object.keys(taskFeedback).length?{taskFeedback}:{}),
      ...(exertion!==undefined?{exertion}:{}),pain,notes,updatedAt:new Date().toISOString()};
    if(!await persistApplication())return;
    renderApplication();
    showToast(pain||Object.values(taskFeedback).some(feedback=>feedback.pain)?"Результат сохранён. Провоцирующие упражнения на паузе до подтверждения восстановления.":"Тренировка сохранена. Прогресс обновлён.");
  };
  if(invalidatedDetails){
    requestConfirmation({title:"Изменить прежний результат?",message:"Старые разбивки подходов и измерения времени больше не соответствуют новому количеству повторений. Будет сохранён новый итог, а ранее записанные данные WOD и отметки боли сохранятся.",confirmLabel:"Обновить результат",onConfirm:applySession});
    return;
  }
  if(noCompletedTasks&&!abortedWithPain){
    requestConfirmation({title:"Отметить тренировку пропущенной?",message:"В этот день не отмечено ни одного выполненного задания.",confirmLabel:"Сохранить пропуск",onConfirm:applySession});
    return;
  }
  await applySession();
}
async function saveRecovery(){
  const plan=application.plans[application.viewWeek];
  const dayInfo=getWeekdayEntry(plan.days,application.selectedDay);
  if(dayInfo.kind!=="recovery")return;
  const checked=Boolean(document.getElementById("recoveryComplete")?.checked);
  if(checked)application.logs[`${plan.index}-${dayInfo.index}`]={saved:true,updatedAt:new Date().toISOString()};
  else delete application.logs[`${plan.index}-${dayInfo.index}`];
  if (!await persistApplication()) return;
  renderApplication();showToast(checked?"День восстановления отмечен.":"Отметка восстановления снята.");
}
function customDayKey(){return `${application.viewWeek}-${application.selectedDay}`;}
function renderCustomDialog(entryId=null){
  const plan=application.plans[application.viewWeek];
  const dayInfo=getWeekdayEntry(plan.days,application.selectedDay);
  if(!dayInfo||!["rest","recovery"].includes(dayInfo.kind))return;
  const entry=(application.customSessions[customDayKey()]||[]).find(item=>item.id===entryId);
  const exercise=entry?.exercise||"pushes";
  dialogHost.innerHTML=`<div class="dialog-backdrop"><div class="dialog custom-dialog" role="dialog" aria-modal="true" aria-labelledby="customDialogTitle"><div class="eyebrow">ДОПОЛНИТЕЛЬНАЯ РАБОТА</div><h2 id="customDialogTitle">${entry?"Изменить упражнение":"Добавить упражнение"}</h2><p>Заполняй фактическую работу, включая резинку, если она использовалась. Результат повлияет на следующую неделю.</p>
    <form id="customForm" novalidate><input type="hidden" name="customId" value="${escapeHTML(entry?.id||"")}">
    <div class="field"><label for="customExercise">Упражнение</label><select name="customExercise" id="customExercise">${[...exerciseKeys,"other"].map(option=>`<option value="${option}" ${option===exercise?"selected":""}>${option==="other"?"Другое упражнение":exerciseInfo[option].title}</option>`).join("")}</select></div>
    <div class="field" id="customOtherWrap" ${exercise!=="other"?"hidden":""} style="margin-top:11px"><label for="customOther">Название</label><input id="customOther" name="customOther" type="text" maxlength="70" value="${escapeHTML(exercise==="other"?entry?.label||"":"")}" placeholder="Название упражнения"></div>
    <div class="field-grid custom-inputs"><div class="field"><label for="customSets">Подходы</label><input id="customSets" name="customSets" type="number" min="1" max="30" step="1" required value="${entry?.sets||3}"></div><div class="field"><label for="customReps">Повторения</label><input id="customReps" name="customReps" type="number" min="1" max="2000" step="1" required value="${entry?.reps||10}"></div></div>
    <div class="field-grid custom-inputs"><div class="field"><label for="customBand">Резинка</label><select id="customBand" name="customBand">${bandOptions.map(option=>`<option value="${option.code}" ${entry?.bandCode===option.code?"selected":""}>${option.label}</option>`).join("")}</select></div><div class="field"><label for="customEffort">Усилие RPE</label><select name="customEffort" id="customEffort">${[5,6,7,8,9,10].map(value=>`<option value="${value}" ${value===(entry?.exertion||7)?"selected":""}>${value}/10 · ${value<=6?"легко":value===7?"рабочая":value===8?"тяжело":"предел"}</option>`).join("")}</select></div></div>
    <label class="pain-label" style="margin-top:12px"><input type="checkbox" name="customPain" ${entry?.pain?"checked":""}> Возникала боль</label><div class="form-error" role="alert" id="customValidationMessage" hidden></div><div class="form-actions"><button type="button" class="ghost-button" data-action="close-dialog">Отмена</button><button type="button" class="primary-button" data-action="save-custom">Сохранить упражнение</button></div></form></div></div>`;
  document.getElementById("customExercise")?.focus();
}
async function saveCustomExercise(){
  const form=document.getElementById("customForm");
  if(!form)return;
  const exercise=form.elements.namedItem("customExercise")?.value;
  const sets=numericValue(form.elements.namedItem("customSets")?.value,1,30);
  const reps=numericValue(form.elements.namedItem("customReps")?.value,1,2000);
  const bandCode=form.elements.namedItem("customBand")?.value;
  const exertion=numericValue(form.elements.namedItem("customEffort")?.value,5,10);
  const customName=String(form.elements.namedItem("customOther")?.value||"").trim();
  if(![...exerciseKeys,"other"].includes(exercise)||!sets||!reps||!exertion||!bandOptions.some(option=>option.code===bandCode)||(exercise==="other"&&!customName)){
    const warning=document.getElementById("customValidationMessage");
    warning.hidden=false;warning.textContent="Заполни упражнение, подходы, повторы, резинку и RPE.";return;
  }
  const label=exercise==="other"?customName.slice(0,70):exerciseInfo[exercise].title;
  const dayKey=customDayKey();
  const entries=[...(application.customSessions[dayKey]||[])];
  const oldId=form.elements.namedItem("customId")?.value;
  const id=oldId||`extra_${crypto.randomUUID()}`;
  const position=entries.findIndex(item=>item.id===id);
  const updated={id,exercise,label,sets,reps,bandCode,exertion,pain:Boolean(form.elements.namedItem("customPain")?.checked),createdAt:entries[position]?.createdAt ?? new Date().toISOString()};
  if(position>=0)entries[position]=updated;else entries.push(updated);
  application.customSessions[dayKey]=entries;
  if (!await persistApplication()) return;
  closeDialog();renderApplication();showToast("Дополнительное упражнение записано и повлияет на адаптацию.");
}
async function removeCustomExercise(entryId){
  const dayKey=customDayKey();
  application.customSessions[dayKey]=(application.customSessions[dayKey]||[]).filter(entry=>entry.id!==entryId);
  if (!await persistApplication()) return;
  renderApplication();showToast("Упражнение удалено.");
}
function openReplanDialog(){
  if(draftIsDirty){showToast("Сначала сохрани редактируемую тренировку.");return;}
  if(syncSession&&syncSession.status().type!=="synced"){showToast("Сначала дождись синхронизации аккаунта.");return;}
  const plan=application.plans.at(-1);
  if(!plan||application.viewWeek!==plan.index||plan.testWeek)return;
  const report=inspectTrainingHistory(application,{week:plan.index});
  pendingReplan=null;
  dialogHost.innerHTML=`<div class="dialog-backdrop"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialogTitle"><div class="eyebrow">АДАПТАЦИЯ</div><h2 id="dialogTitle">Пересчитать будущие тренировки</h2><p>Сегодня, прошедшие даты и любые дни с записями останутся неизменными. Внутри недели можно только облегчить назначенные задания.</p><form id="replanForm" novalidate><p>Подтверди переносимый общий объём за обычную неделю. История с резинками и неполными данными не считается точным ориентиром.</p>${exerciseKeys.map(exercise=>{const suggestion=report.exposures[exercise][0]?.combinedComparableTotal;return `<div class="custom-section"><h4>${exerciseInfo[exercise].short}</h4><div class="set-feedback-grid"><label class="set-feedback-field">Подтверждённый недельный объём<input data-replan-reference="${exercise}" type="number" min="0" max="999999" step="1" value="${suggestion??""}" placeholder="Укажи повторы"></label><label class="set-feedback-field">Резерв дополнительных повторов<input data-replan-external="${exercise}" type="number" min="0" max="999999" step="1" placeholder="0 — точно не будет"></label><label class="set-feedback-field">Готовность сейчас<select data-replan-readiness="${exercise}"><option value="">Выбери</option><option value="1">Обычная</option><option value="0.9">Умеренная усталость</option><option value="0.75">Сильная усталость</option><option value="0.5">Нужно восстановление</option></select></label></div></div>`;}).join("")}<p class="light-note">В резерв включи ожидаемые дополнительные повторения CrossFit и своих тренировок, а также возможный недоучтённый объём прошлых дней. Не включай повторно уже записанные дополнительные повторения.</p><label class="pain-label"><input id="replanAcknowledged" type="checkbox"> Я проверил указанные объёмы и резерв.</label><div class="form-actions"><button type="button" class="ghost-button" data-action="close-dialog">Отмена</button><button type="button" class="primary-button" data-action="preview-replan">Предпросмотр</button></div></form></div></div>`;
}
function showReplanPreview(){
  const form=document.getElementById("replanForm");
  if(!form||!document.getElementById("replanAcknowledged")?.checked){showToast("Подтверди исходные объёмы и резерв.");return;}
  const confirmedReferenceVolume={},remainingExternalVolume={},readiness={};
  for(const exercise of exerciseKeys){
    const reference=form.querySelector(`[data-replan-reference="${exercise}"]`).value;
    const external=form.querySelector(`[data-replan-external="${exercise}"]`).value;
    const ready=form.querySelector(`[data-replan-readiness="${exercise}"]`).value;
    if(reference===""||external===""||ready===""||numericValue(reference,0,999999)===null||numericValue(external,0,999999)===null){showToast("Заполни все объёмы и готовность. Ноль указывай явно.");return;}
    confirmedReferenceVolume[exercise]=Number(reference);
    remainingExternalVolume[exercise]=Number(external);
    readiness[exercise]=Number(ready);
  }
  const preview=previewRemainingWeek(application,{asOf:localISOString(new Date()),confirmedReferenceVolume,remainingExternalVolume,readiness});
  if(preview.status!=="preview"){showToast(preview.status==="unchanged"?"План уже соответствует выбранной корректировке.":"Нет будущих заданий для перерасчёта.");return;}
  pendingReplan=preview;
  const summaries=exerciseKeys.map(exercise=>{const summary=preview.summaries[exercise];return `<div class="custom-section"><h4>${exerciseInfo[exercise].short}</h4><p>Лимит: ${summary.ceiling} · Учтено: ${summary.spent} · Резерв: ${summary.external} · Остаток плана: ${summary.scheduled}</p>${summary.unknownCurrent?'<p class="light-note">Есть неполные записи. Для неизвестных профильных результатов учтён план или больший введённый факт. Это не точное измерение.</p>':""}${summary.incompatible?'<p class="light-note">Нагрузка с резинками или неподдерживаемая техника сохраняется отдельно. В адаптивном движке автоматически корректируются задания без резинок.</p>':""}${summary.pain?'<p class="light-note">Отмечена боль: будущие задания этого движения сняты. Не выполняй провоцирующие движения.</p>':""}${summary.overBudget?'<p class="light-note">Указанный лимит превышен уже выполненной или сохраняемой нагрузкой. Не добавляй нагрузку без проверки.</p>':""}</div>`;}).join("");
  const changes=preview.changes.map(change=>`<div class="custom-item"><div><strong>${escapeHTML(formatDate(change.date))} · ${exerciseInfo[change.exercise].short}</strong><small>${change.before} → ${change.after} повт. ${change.reason==="pain-review"?" · Боль":change.after===0?" · Отложено":""}</small></div></div>`).join("");
  dialogHost.innerHTML=`<div class="dialog-backdrop"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialogTitle"><div class="eyebrow">ПРЕДПРОСМОТР</div><h2 id="dialogTitle">Проверить изменения</h2><p>Защищённых дней: ${preview.lockedDates.length}. Изменения ещё не сохранены.</p>${summaries}<div class="custom-list">${changes}</div><div class="form-actions"><button type="button" class="ghost-button" data-action="close-dialog">Отмена</button><button type="button" class="primary-button" data-action="apply-replan">Применить изменения</button></div></div></div>`;
}
async function confirmReplan(){
  const preview=pendingReplan;
  if(!preview)return;
  if(draftIsDirty||syncSession&&syncSession.status().type!=="synced"){closeDialog();showToast("Данные изменились или ещё синхронизируются. Повтори расчёт.");return;}
  let updated;
  try{updated=applyRemainingWeek(application,preview,localISOString(new Date()));}
  catch(failure){closeDialog();showToast(failure.message);return;}
  application=updated;
  if(!await persistApplication({requireCurrent:true})){closeDialog();return;}
  closeDialog();
  renderApplication();
  showToast("Будущие задания обновлены. История сохранена.");
}
async function generateNextWeek(keepPainPaused=false){
  if(application.plans.length>=64){showToast("Лимит 64 недель. Экспортируй историю и начни новый цикл.");return;}
  const previous=application.plans.at(-1);
  if(!previous){showToast("Сначала сформируй первую неделю.");return;}
  const asOf=localISOString(new Date());
  const calendarBlocked=previous.days.at(-1).date>=asOf;
  if(calendarBlocked||draftIsDirty){
    showToast([calendarBlocked?"Следующая неделя доступна с "+formatDate(addDays(previous.startDate,7))+".":"",draftIsDirty?"Сначала сохрани редактируемую тренировку.":""].filter(Boolean).join(" "));
    return;
  }
  if(syncSession&&syncSession.status().type!=="synced"){showToast("Сначала дождись синхронизации аккаунта.");return;}
  const report=inspectTrainingHistory(application);
  const unresolved=unresolvedPain(previous);
  const openPreview=(clearance={})=>{
    const preview=previewNextAdaptiveWeek(application,{simple:true,asOf,painClearance:clearance});
    if(preview.status==="cycle-expired"){showToast("Календарный цикл 64 недель завершился. Экспортируй историю и начни новый цикл.");return;}
    if(preview.status!=="preview"){showToast("Не удалось рассчитать следующую неделю.");return;}
    const unfinished=previous.days.at(-1).date>=asOf;
    const paused=unresolved.filter(exercise=>!clearance[exercise]);
    const message=[unfinished?"Текущая неделя ещё не закончена.":"Нагрузка рассчитана по максимумам, фактическим повторениям и RPE.",
      preview.missedWeeks?("Пропущенных календарных недель: "+preview.missedWeeks+". Они будут сохранены без заданий и результатов. Возобновляем план на текущей неделе."):"",
      preview.calendarLimited?"Все доступные профильные дни уже прошли; дождись следующей недели.":"",
      preview.plan.deloadWeek?"Запланирована разгрузочная неделя.":"",
      preview.plan.testWeek?"Запланированы контрольные замеры вместо обычной нагрузки. Пропусти их при усталости.":"",
      paused.length?"На паузе из-за боли: "+paused.map(exercise=>exerciseInfo[exercise].short).join(", ")+".":"",
      "Предыдущие недели и результаты сохранятся."].filter(Boolean).join(" ");
    requestConfirmation({title:"Создать неделю "+preview.plan.weekNumber+"?",message,confirmLabel:"Создать неделю",onConfirm:async()=>{
      if(draftIsDirty||syncSession&&syncSession.status().type!=="synced"){showToast("Данные изменились. Повтори расчёт.");return;}
      application=applyNextAdaptiveWeek(application,preview,localISOString(new Date()));
      if(!await persistApplication({requireCurrent:true}))return;
      renderApplication();
      window.scrollTo({top:0,behavior:"smooth"});
      showToast("Новая неделя создана. История сохранена.");
    }});
  };
  if(unresolved.length&&!keepPainPaused){
    const selected=new Set();
    requestConfirmation({title:"Есть отметки о боли",message:"Подтверждай восстановление отдельно для каждого движения, если симптомы разрешились и движение безболезненно. Если не уверен, оставь упражнение на паузе.",confirmLabel:"Подтвердить выбранные",onConfirm:()=>openPreview(Object.fromEntries([...selected].map(exercise=>[exercise,report.painEvents[exercise]])))});
    const choices=document.createElement("div");
    choices.innerHTML=unresolved.map(exercise=>`<label class="pain-label"><input type="checkbox" data-pain-clearance="${exercise}"> Восстановление: ${escapeHTML(exerciseInfo[exercise].short)}</label>`).join("");
    choices.addEventListener("change",event=>{
      const exercise=event.target.dataset.painClearance;
      if(!unresolved.includes(exercise))return;
      if(event.target.checked)selected.add(exercise);else selected.delete(exercise);
    });
    dialogHost.querySelector(".form-actions")?.before(choices);
    const cancel=dialogHost.querySelector('[data-action="close-dialog"]');
    if(cancel){cancel.textContent="Создать с паузой";cancel.dataset.action="simple-week-pause";}
    return;
  }
  openPreview();
}

function renderEditMaxima(){
  const latest=currentMaxima();
  dialogHost.innerHTML=`<div class="dialog-backdrop" role="presentation"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialogTitle"><div class="eyebrow">КОРРЕКТИРОВКА</div><h2 id="dialogTitle">Обновить максимумы</h2><p>Введи фактически проверенные максимумы подряд. Они применятся при создании следующей недели; уже созданные тренировки останутся неизменными.</p><form id="maximaForm" novalidate><div class="field-grid">${exerciseKeys.map(exerciseKey=>`<div class="field"><label for="max_${exerciseKey}">${exerciseInfo[exerciseKey].short}</label><input type="number" id="max_${exerciseKey}" name="max_${exerciseKey}" min="1" max="9999" step="1" required value="${latest[exerciseKey]}"></div>`).join("")}</div>${application.settings.technique!=="strict"?`<div class="field" style="max-width:340px;margin-top:18px"><label for="max_strictPulls">Строгие подтягивания</label><input type="number" id="max_strictPulls" name="max_strictPulls" min="0" max="999" step="1" value="${Number(application.strictPulls)||0}"><span class="field-description">Для дозировки силовых подходов будущих недель</span></div>`:""}<div class="form-error" id="maximaValidationMessage" role="alert" hidden></div><div class="form-actions"><button type="button" class="ghost-button" data-action="close-dialog">Отмена</button><button class="primary-button" type="button" data-action="save-maxima">Сохранить максимумы</button></div></form></div></div>`;
  document.getElementById("max_pulls")?.focus();
}
function showMaximaValidation(message,field){
  const warning=document.getElementById("maximaValidationMessage");
  if(warning){warning.textContent=message;warning.hidden=false;}
  if(field){field.setAttribute("aria-invalid","true");field.focus();}
  showToast(message);
}
async function saveUpdatedMaxima(){
  const form=document.getElementById("maximaForm");
  if(!form){showToast("Форма обновления максимумов не найдена.");return;}
  const values={};
  for(const exerciseKey of exerciseKeys){
    const field=form.elements.namedItem(`max_${exerciseKey}`);
    const amount=numericValue(field?.value);
    if(amount===null){
      showMaximaValidation(`Укажи максимум для упражнения «${exerciseInfo[exerciseKey].title}»: целое число от 1 до 9999.`,field);
      return;
    }
    values[exerciseKey]=amount;
  }
  const strictField=form.elements.namedItem("max_strictPulls");
  const updatedStrict=application.settings.technique==="strict"?values.pulls:numericValue(strictField?.value,0,999);
  if(updatedStrict===null){showMaximaValidation("Укажи число строгих подтягиваний от 0 до 999.",strictField);return;}
  const weekIndex=application.plans.length;
  const previousManualMaxima=application.manualMaxima;
  const nextManualMaxima=(previousManualMaxima||[]).filter(entry=>entry.week!==weekIndex);
  for(const exerciseKey of exerciseKeys){
    nextManualMaxima.push({week:weekIndex,key: exerciseKey,amount:values[exerciseKey],date:new Date().toISOString()});
  }
  application.manualMaxima=nextManualMaxima;
  application.strictPulls=updatedStrict;
  if (!await persistApplication()) return;
  renderApplication();
  closeDialog();
  showToast(`Максимумы сохранены: ${values.pulls} / ${values.pushes} / ${values.squats}. Следующая неделя учтёт изменения.`);
}
function downloadJSON(applicationData, label = "progress") {
  const content = typeof applicationData === "string" ? applicationData : JSON.stringify(
    applicationData?.format === "endurance-cloud-archive-v1" && applicationData.backup
      ? { ...applicationData, backup: backupForExport(applicationData.backup) }
      : applicationData?.version === 1 || applicationData?.version === 2 ? backupForExport(applicationData) : applicationData);
  const blob = new Blob([content], {type:"application/json;charset=utf-8"});
  const objectURL = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectURL;
  anchor.download = `endurance-${label}-${localISOString(new Date())}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectURL), 1500);
  showToast("Резервная копия сохранена в JSON.");
}
function exportBackup() {
  downloadJSON(!syncSession && guestReadFailed ? guestBackupSource() : application);
}
async function importBackup(file) {
  if (!file || scopeLocked) return;
  const request = ++importRequest;
  if (file.size > backupLimit) {
    showToast("Файл слишком большой (максимум 8 МБ).");
    return;
  }
  const scope = scopeVersion;
  try {
    const source = JSON.parse(await file.text());
    const parsed = validateBackup(source?.format === "endurance-cloud-archive-v1" ? source.backup : source);
    if (scope !== scopeVersion || request !== importRequest) return;
    requestConfirmation({
      title:"Восстановить резервную копию?",
      message:`Текущая программа и её записи будут заменены содержимым файла «${file.name}».`,
      confirmLabel:"Восстановить данные",
      danger:true,
      onConfirm: async () => {
        if (scope !== scopeVersion || request !== importRequest) return;
        application = parsed;
        application.step = application.plans.length ? 3 : 0;
        if (!await persistApplication({replace:true})) return;
        renderApplication();
        showToast("Резервная копия восстановлена.");
      }
    });
  } catch {
    if (scope === scopeVersion && request === importRequest) showToast("Не удалось прочитать резервную копию. Проверь формат файла.");
  }
}
async function handleAction(button){
  const action=button.dataset.action;
  const index=Number(button.dataset.index);
  if(action==="navigate"){return setStep(index);}
  if(action==="use-today-date"){
    const dateField=document.getElementById("goalStartDate");
    if(dateField){dateField.value=localISOString(new Date());updateDatePreview();}
    return;
  }
  if(action==="edit-date"){await setStep(1);document.getElementById("goalStartDate")?.focus();return;}
  if(action==="continue-to-maxima"){
    const form=document.getElementById("goalForm");
    if(form)await storeGoals(form);
    return;
  }
  if(action==="calculate-first-week"){
    await storeBaseline(document.getElementById("baselineForm"));
    return;
  }
  if(action==="select-day"){
    if (index === application.selectedDay) return;
    application.selectedDay=index;
    if (await persistApplication()) renderApplication();
    return;
  }
  if(action==="previous-week"){application.viewWeek=Math.max(0,application.viewWeek-1);application.selectedDay=weekdayIndex(application.plans[application.viewWeek].startDate);if (await persistApplication()) renderApplication();return;}
  if(action==="next-view-week"){application.viewWeek=Math.min(application.plans.length-1,application.viewWeek+1);application.selectedDay=weekdayIndex(application.plans[application.viewWeek].startDate);if (await persistApplication()) renderApplication();return;}
  if(action==="save-session"){return saveTrainingSession();}
  if(action==="add-custom"){renderCustomDialog();return;}
  if(action==="edit-custom"){renderCustomDialog(button.dataset.customId);return;}
  if(action==="save-custom"){return saveCustomExercise();}
  if(action==="remove-custom"){return removeCustomExercise(button.dataset.customId);}
  if(action==="save-recovery"){return saveRecovery();}
  if(action==="generate-next"){return generateNextWeek();}
  if(action==="simple-week-pause"){closeDialog();return generateNextWeek(true);}
  if(action==="replan-week"){return openReplanDialog();}
  if(action==="preview-replan"){return showReplanPreview();}
  if(action==="apply-replan"){return confirmReplan();}
  if(action==="edit-maxima"){renderEditMaxima();return;}
  if(action==="save-maxima"){return saveUpdatedMaxima();}
  if(action==="confirm-pending"){return runConfirmedAction();}
  if(action==="close-dialog"){closeDialog();return;}
  if(action==="export-backup"){exportBackup();return;}
  if(action==="import-backup"){backupFile.click();return;}
  if(action==="print-plan"){window.print();return;}
  if(action==="reset-all"){
    requestConfirmation({title:"Сбросить активную программу?",message:"Приложение начнёт новую программу. В аккаунте прежняя облачная копия сохранится. Для локального режима сначала скачай резервную копию.",confirmLabel:"Сбросить программу",danger:true,onConfirm:async()=>{
      application=initialApplication();
      if (!await persistApplication({replace:true, clear:true})) return;
      renderApplication();showToast("Программа сброшена.");
    }});
    return;
  }
}
document.addEventListener("click",event=>{
  const button=event.target.closest("[data-action]");
  if(button&&!button.disabled)runAction(() => handleAction(button));
  if(event.target.classList.contains("dialog-backdrop"))closeDialog();
});
document.addEventListener("submit",event=>{
  if(event.target.id==="goalForm"){event.preventDefault();runAction(() => storeGoals(event.target));}
  if(event.target.id==="baselineForm"){event.preventDefault();runAction(() => storeBaseline(event.target));}
  if(event.target.id==="maximaForm"){event.preventDefault();runAction(saveUpdatedMaxima);}
});
document.addEventListener("keydown",event=>{
  if(event.key==="Escape"&&dialogHost.childElementCount){event.preventDefault();closeDialog();return;}
  if(event.key==="Enter"&&event.target.matches("#baselineForm input")){
    event.preventDefault();
    runAction(() => storeBaseline(document.getElementById("baselineForm")));
  }
  if(event.key==="Enter"&&event.target.matches("#customForm input")){event.preventDefault();runAction(saveCustomExercise);}
  if(event.key==="Enter"&&event.target.matches("#maximaForm input")){
    event.preventDefault();
    runAction(saveUpdatedMaxima);
  }
});
document.addEventListener("input",event=>{
  if (mainContent.contains(event.target) && event.target.matches("input, select, textarea")) draftIsDirty = true;
  if(event.target.id==="goalStartDate"||event.target.name==="crossfitDay")updateDatePreview();
  if(event.target.id==="customExercise"){const field=document.getElementById("customOtherWrap");if(field)field.hidden=event.target.value!=="other";}
  if(event.target.closest("#goalForm, #baselineForm, #maximaForm")){
    event.target.removeAttribute("aria-invalid");
    const warningId=event.target.closest("#goalForm")?"goalValidationMessage":event.target.closest("#baselineForm")?"baselineValidationMessage":"maximaValidationMessage";
    const warning=document.getElementById(warningId);
    if(warning){warning.hidden=true;warning.textContent="";}
  }
});
document.addEventListener("change",event=>{
  if (mainContent.contains(event.target) && event.target.matches("input, select, textarea")) draftIsDirty = true;
  if(event.target.id==="goalStartDate")updateDatePreview();
});
backupFile.addEventListener("change",event=>{
  void importBackup(event.target.files[0]);
  backupFile.value="";
});
selectScope(null, true);
const offlineWorker = "serviceWorker" in navigator
  ? navigator.serviceWorker.register("./sw.js").then(registration => {
    const announceUpdate=()=>showToast("Доступно обновление. Сохрани результаты и закрой все вкладки Endurance Lab, затем открой сайт снова.");
    if(registration.waiting&&navigator.serviceWorker.controller)announceUpdate();
    registration.addEventListener("updatefound",()=>{
      const worker=registration.installing;
      worker?.addEventListener("statechange",()=>{
        if(worker.state==="installed"&&navigator.serviceWorker.controller)announceUpdate();
      });
    });
    return navigator.serviceWorker.ready;
  }).catch(() => null)
  : Promise.resolve(null);
account = startAccountUI({
  selectScope,
  onData: adopt,
  canPull: () => !actionInProgress && !draftIsDirty && !dialogHost.childElementCount,
  canReplace: () => !actionInProgress && !draftIsDirty && !dialogHost.childElementCount,
  lockPresentation,
  download: downloadJSON,
  requestImport: () => backupFile.click(),
  onFirebaseReady: () => { void offlineWorker.then(worker => worker?.active?.postMessage("cache-firebase")); }
});
