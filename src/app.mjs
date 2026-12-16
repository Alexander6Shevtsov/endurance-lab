import { addDays, bandOptions, clamp, dateFromISO, daysInfo, escapeHTML, exerciseInfo, exerciseKeys, formatDate, getWeekdayEntry, localISOString, makeChronologicalDays, numericValue, validISODate, weekdayIndex, weekdayName } from "./shared.mjs";
import { createTraining } from "./training.mjs";
import { adviseCrossfitDay } from "./adaptive-crossfit-day.mjs";
import { previewRemainingWeek, applyRemainingWeek } from "./adaptive-replan.mjs";
import { inspectTrainingHistory } from "./adaptive-history.mjs";
import { previewNextAdaptiveWeek, applyNextAdaptiveWeek, adaptationReason } from "./adaptive-next-week.mjs";
import { deloadReasonLabel, weeklyVolumeReason } from "./adaptive-weekly-volume.mjs";
import { inspectProgressForecast, forecastStatusLabel } from "./progress-forecast.mjs";
import { initialApplication } from "./initial.mjs";
import { backupForExport, backupLimit, validateBackup } from "./app-data.mjs";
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
let pendingAdaptive = null;
let dailyPrescriptions = {};
let dailyAdvice = [];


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
  bandSelection, bandName, selectedCrossfitDays, currentMaxima, maximumHistory, generateWeek,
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
  pendingAdaptive=null;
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
  return `<div class="mode-switch" role="group" aria-label="Использование резинок"><span><strong>Резинки</strong><small>Автоповышение при уверенном выполнении</small></span><div class="mode-switch-actions"><label><input type="radio" name="bandsMode" value="on" ${selected?"checked":""}>С резинками</label><label><input type="radio" name="bandsMode" value="off" ${!selected?"checked":""}>Без резинок</label></div></div>`;
}
function renderCrossfitPicker(){
  const chosen=selectedCrossfitDays();
  return `<div class="weekday-picker">${daysInfo.map((entry,index)=>`<label class="weekday-toggle"><input type="checkbox" name="crossfitDay" value="${index}" ${chosen.includes(index)?"checked":""}><span>${entry.short}</span></label>`).join("")}</div>`;
}
function refreshBandVisibility(){
  const selected=document.querySelector('input[name="bandsMode"]:checked')?.value;
  const advanced=document.getElementById("bandInitialSettings");
  if(advanced)advanced.hidden=selected!=="on";
}
function renderIntroduction(){
  const settings=application.settings;
  return `${baseTopbar()}<div class="hero-grid"><section class="hero"><span class="pill">Гибкая 16-недельная система</span><h1>Больше повторений.<br><em>Меньше случайностей.</em></h1><p class="lead">Личный тренер-планировщик для длинных непрерывных подходов. Цель → текущий максимум → тренировки → отметки → корректировка нагрузки.</p><button class="primary-button" data-action="navigate" data-index="1">Настроить мою цель <span aria-hidden="true">↗</span></button></section><aside class="hero-side"><div class="side-title">СТАРТОВЫЙ ОРИЕНТИР</div>${exerciseKeys.map(exerciseKey=>`<div class="goal-counter"><div class="counter-left"><span class="counter-number">${settings.goals[exerciseKey]}</span><span class="counter-unit">повторений подряд</span></div><div class="counter-right">${exerciseInfo[exerciseKey].title}</div></div>`).join("")}</aside></div>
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
    <div id="bandInitialSettings" ${settings.bandsEnabled===false?"hidden":""}>
      <p class="form-tip" style="margin:14px 0 10px">Укажи стартовые резинки. Далее программа сама повысит или снизит сопротивление по фактическим повторениям и RPE каждого упражнения.</p>
      <div class="field-grid band-grid">${["pushes","squats"].map(exercise=>`<div class="field"><label for="band_${exercise}">${exerciseInfo[exercise].short}</label><select id="band_${exercise}" name="band_${exercise}">${bandOptions.filter(option=>option.code!=="off").map(option=>`<option value="${option.code}" ${bandSelection(exercise)===option.code?"selected":""}>${option.label}</option>`).join("")}</select></div>`).join("")}</div>
    </div>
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
function renderCrossfitDayAssistant(plan,dayInfo){
  if(plan.engine!=="adaptive-v2"||!dayInfo.crossfit||plan.testWeek)return "";
  const movements=exerciseKeys.filter(exercise=>dayInfo.tasks.some(task=>task.exercise===exercise));
  const saved=getWeekLog(plan.index,dayInfo.index);
  const phaseFor=exercise=>dayInfo.tasks.filter(task=>task.exercise===exercise).map(task=>saved?.taskFeedback?.[task.taskId]?.dayPrescription?.phase).find(phase=>phase==="before"||phase==="after");
  return `<section class="custom-section" aria-label="Тренировка до и после CrossFit"><h4>До и после CrossFit</h4><p class="task-note">Отметь совпадающие или нагружающие те же мышцы упражнения. После WOD заполни фактическую нагрузку CrossFit ниже и обнови рекомендации. Недельный план не меняется.</p><div class="set-feedback-grid">${movements.map(exercise=>`<label class="set-feedback-field">${exerciseInfo[exercise].short}: нагрузка в WOD<select data-wod-overlap="${exercise}"><option value="">Не выбрано</option><option value="before" ${phaseFor(exercise)==="before"?"selected":""}>Нет — до CrossFit</option><option value="after" ${phaseFor(exercise)==="after"?"selected":""}>Да — после CrossFit</option></select></label>`).join("")}</div><button type="button" class="secondary-button" data-action="advise-crossfit-day">Рассчитать рекомендации</button><div id="crossfitDayAdvice" role="status" aria-live="polite"></div><p class="light-note">Не складывай повторы двух тренировок в поле «Факт, всего». Подтверди рекомендованное задание до выполнения. Если планы или самочувствие изменились, отмени его до записи факта и пересчитай. Оно сохранится вместе с фактом; исходный недельный план не изменится. Не выполняй упражнения через боль. Сохрани итоговую запись после обеих тренировок.</p></section>`;
}
function showCrossfitDayAdvice(after=false){
  const output=document.getElementById(after?"crossfitDayAdviceAfter":"crossfitDayAdvice");
  if(!output)return;
  const plan=application.plans[application.viewWeek];
  const dayInfo=getWeekdayEntry(plan.days,application.selectedDay);
  const overlap={};
  for(const field of mainContent.querySelectorAll("[data-wod-overlap]")){
    if(field.value)overlap[field.dataset.wodOverlap]=field.value==="after";
  }
  let crossfit;
  try{crossfit=readCrossfitFeedback(dayInfo)??null;}
  catch(failure){output.textContent=failure.message;document.querySelector("#wodState")?.closest("details")?.setAttribute("open","");return;}
  const recorded={};
  for(const task of dayInfo.tasks){
    const value=mainContent.querySelector(`[data-task-actual="${task.taskId}"]`)?.value;
    if(value!==undefined&&value!==""&&numericValue(value,0,99999)!==null&&
      (Number(value)>0||mainContent.querySelector(`[data-task-check="${task.taskId}"]`)?.checked))recorded[task.taskId]=Number(value);
  }
  const advice=adviseCrossfitDay(application,{week:plan.index,day:dayInfo.index,overlap,crossfit,recorded,accepted:dailyPrescriptions});
  if(!advice)return;
  dailyAdvice=advice;
  for(const other of mainContent.querySelectorAll("#crossfitDayAdvice,#crossfitDayAdviceAfter"))if(other!==output)other.textContent="";
  const reasons={"recorded":"Результат уже введён — не пересчитываем","pain":"Боль: не выполняй движение","resistance-pain":"Боль: не выполняй движение с сопротивлением или ассистированием; отметь пропуск вручную","choose-overlap":"Укажи наличие нагрузки в WOD","await-wod":"После CrossFit заполни фактические данные WOD","unknown-wod":"Укажи повторы и локальную нагрузку CrossFit; неизвестное не считаем нулём","high-effort":"Высокое усилие — отложи профильную работу","resistance-review":"Сопротивление или ассистированная техника: требуется отдельная оценка","budget":"Доступный недельный бюджет исчерпан","reduced":"Объём уменьшен с учётом нагрузки, неопределённости и бюджета","hold":"Исходный объём в пределах бюджета"};
  const phases={"before":"До CrossFit","after":"После CrossFit","pause":"Отложить","review":"Уточнить","recorded":"Уже записано"};
  output.innerHTML=`<div class="custom-list">${advice.map(entry=>`<div class="custom-item"><div><strong>${exerciseInfo[entry.exercise].short} · ${phases[entry.phase]}</strong><small>${entry.setTargets.length?"Исходно "+entry.original.join(" / ")+" → "+entry.setTargets.join(" / ")+" повт. · ":""}${dailyPrescriptions[entry.taskId]&&entry.reason==="recorded"?"Задание уже принято":reasons[entry.reason]}</small></div>${["hold","reduced","budget","pain","high-effort"].includes(entry.reason)&&!dailyPrescriptions[entry.taskId]?`<button type="button" class="secondary-button small-button" data-action="confirm-day-prescription" data-task-id="${entry.taskId}">${entry.phase==="pause"?"Подтвердить пропуск":"Принять задание"}</button>`:""}</div>`).join("")}</div>`;
}
function updateDayPrescriptionFields(task,prescription){
  const row=mainContent.querySelector(`[data-task-check="${task.taskId}"]`)?.closest(".task-row");
  if(!row)return;
  const targets=prescription.setTargets;
  const note=row.querySelector("[data-day-prescription-note]");
  note.textContent=prescription.phase==="pause"?"Согласованный пропуск":`Принято: ${targets.join(" / ")} повт. · ${prescription.phase==="before"?"до":"после"} CrossFit`;
  const cancellation=row.querySelector("[data-cancel-day-prescription]");
  if(cancellation)cancellation.hidden=false;
  const fields=[...row.querySelectorAll("[data-task-set]")];
  for(const [position,field] of fields.entries()){
    field.closest("label").hidden=position>=targets.length;
    field.disabled=position>=targets.length;
    field.closest("label").firstChild.textContent=`Подход ${position+1} · план ${targets[position]??0}`;
  }
  row.querySelector("[data-task-actual]").placeholder=String(targets.reduce((total,amount)=>total+amount,0));
}
function confirmDayPrescription(taskId){
  const plan=application.plans[application.viewWeek];
  const dayInfo=getWeekdayEntry(plan.days,application.selectedDay);
  const task=dayInfo?.tasks.find(entry=>entry.taskId===taskId);
  const advice=dailyAdvice.find(entry=>entry.taskId===taskId);
  if(!task||!advice||dailyPrescriptions[taskId]||!["hold","reduced","budget","pain","high-effort"].includes(advice.reason))return;
  const row=mainContent.querySelector(`[data-task-check="${taskId}"]`)?.closest(".task-row");
  if(!row)return;
  if(row.querySelector("[data-task-check]").checked||row.querySelector("[data-task-actual]").value!==""||[...row.querySelectorAll("[data-task-set],[data-task-rest],[data-task-time],[data-task-effort],[data-task-continuous]")].some(field=>field.value!=="")||row.querySelector("[data-task-pain]").checked){
    showToast("Задание нужно принять до записи результата.");return;
  }
  if(task.test||task.strengthBand||task.bandCode!=="off"||["assisted","resisted"].includes(task.variant)){
    showToast("Для работы с сопротивлением требуется отдельная оценка.");return;
  }
  const prescription={phase:advice.phase,setTargets:[...advice.setTargets],reason:advice.reason};
  dailyPrescriptions[taskId]=prescription;
  draftIsDirty=true;
  updateDayPrescriptionFields(task,prescription);
  if(prescription.phase==="pause"){
    row.querySelector("[data-task-check]").checked=true;
    row.querySelector("[data-task-actual]").value="0";
  }
  dailyAdvice=[];
  showCrossfitDayAdvice(Boolean(document.getElementById("wodState")?.value));
}
function cancelDayPrescription(taskId){
  const plan=application.plans[application.viewWeek];
  const dayInfo=getWeekdayEntry(plan.days,application.selectedDay);
  const task=dayInfo?.tasks.find(entry=>entry.taskId===taskId);
  const prescription=dailyPrescriptions[taskId];
  const row=mainContent.querySelector(`[data-task-check="${taskId}"]`)?.closest(".task-row");
  if(!task||!prescription||!row||getWeekLog(plan.index,dayInfo.index)?.taskFeedback?.[taskId]?.dayPrescription)return;
  const check=row.querySelector("[data-task-check]");
  const actual=row.querySelector("[data-task-actual]");
  const pause=prescription.phase==="pause";
  if((pause?actual.value!=="0":check.checked||actual.value!=="")||[...row.querySelectorAll("[data-task-set],[data-task-rest],[data-task-time],[data-task-effort],[data-task-continuous]")].some(field=>field.value!=="")||row.querySelector("[data-task-pain]").checked){
    showToast("Нельзя отменить задание с введённым результатом.");return;
  }
  if(pause){check.checked=false;actual.value="";}
  const targets=task.setTargets??Array.from({length:task.sets},()=>task.reps);
  delete dailyPrescriptions[taskId];
  row.querySelector("[data-day-prescription-note]").textContent="";
  row.querySelector("[data-cancel-day-prescription]").hidden=true;
  for(const [position,field] of [...row.querySelectorAll("[data-task-set]")].entries()){
    field.closest("label").hidden=false;
    field.disabled=false;
    field.closest("label").firstChild.textContent=`Подход ${position+1} · план ${targets[position]}`;
  }
  actual.placeholder=String(task.target);
  dailyAdvice=[];
  showCrossfitDayAdvice(Boolean(document.getElementById("wodState")?.value));
}
function renderTrainingSession(plan,dayInfo){
  const saved=getWeekLog(plan.index,dayInfo.index);
  const tasks=dayInfo.tasks.map(task=>{
    const checked=Boolean(saved?.checks?.[task.taskId]);
    const count=saved?.actual?.[task.taskId]??"";
    const exerciseLabel=exerciseInfo[task.exercise]?.title||task.exercise;
    const originalTargets=task.setTargets??Array.from({length:task.sets},()=>task.reps);
    const prescription=saved?.taskFeedback?.[task.taskId]?.dayPrescription;
    if(prescription)dailyPrescriptions[task.taskId]=prescription;
    const targets=prescription?.setTargets??originalTargets;
    const expression=task.test?"1 подход · максимум":!targets.length?"Согласованный пропуск":`${targets.every(amount=>amount===targets[0])?`${targets.length} × ${targets[0]}`:targets.join(" / ")}${task.tag==="EMOM"?" · EMOM":""}`;
    const feedback=saved?.taskFeedback?.[task.taskId];
    const rpeSelect=`<div class="rpe-inline"><label for="effort_${task.taskId}">RPE упражнения</label><select id="effort_${task.taskId}" data-task-effort="${task.taskId}"><option value="">Не указано</option>${[1,2,3,4,5,6,7,8,9,10].map(value=>`<option value="${value}" ${saved?.taskExertions?.[task.taskId]===value?"selected":""}>${value}</option>`).join("")}</select></div>`;
    const detailed=`<details class="task-detail" ${feedback?"open":""}><summary>Записать подходы, время и боль</summary><p class="task-note">Заполняй все подходы (0 — не выполнен) или оставь все пустыми для записи только общего количества. Плановые числа не подставляются автоматически.</p><div class="set-feedback-grid">${originalTargets.map((amount,position)=>`<label class="set-feedback-field" ${position>=targets.length?"hidden":""}>Подход ${position+1}${task.test?"":` · план ${targets[position]??amount}`}<input aria-label="Подход ${position+1}: ${exerciseLabel}" data-task-set="${task.taskId}" type="number" min="0" max="9999" step="1" ${position>=targets.length?"disabled":""} value="${feedback?.actualSets?.[position]??""}" placeholder="Факт"></label>`).join("")}</div><div class="set-feedback-grid"><label class="set-feedback-field">Средний отдых, сек.<input data-task-rest="${task.taskId}" type="number" min="0" max="3600" step="1" value="${feedback?.restSeconds??""}" placeholder="Не указан"></label><label class="set-feedback-field">Время работы без отдыха, сек.<input data-task-time="${task.taskId}" type="number" min="1" max="86400" step="1" value="${feedback?.activeSeconds??""}" placeholder="Не указано"></label></div><label class="set-feedback-field">Все подходы без остановок внутри подхода<select data-task-continuous="${task.taskId}"><option value="">Не указано</option><option value="yes" ${feedback?.uninterrupted===true?"selected":""}>Да</option><option value="no" ${feedback?.uninterrupted===false?"selected":""}>Нет</option></select></label><label class="pain-label"><input type="checkbox" data-task-pain="${task.taskId}" ${feedback?.pain?"checked":""}> Боль при этом упражнении</label></details>`;
    return `<div class="task-row"><input type="checkbox" data-task-check="${task.taskId}" id="task_${task.taskId}" aria-label="Отметить: ${exerciseLabel}" ${checked?"checked":""}><div><label class="task-name" for="task_${task.taskId}">${exerciseLabel}${task.tag?` <span class="task-tag">${escapeHTML(task.tag)}</span>`:""}</label><div class="task-prescription">${expression}${task.targetRPE?` · целевой RPE ${task.targetRPE}`:""}${task.bandCode!=="off"?` · ${escapeHTML(bandName(task.exercise,task.bandCode))}`:""}${task.restSeconds!==undefined&&task.sets>1?` · отдых ${task.restSeconds} сек.`:""}${task.targetCadence?` · ориентир ${task.targetCadence} повт./мин`:""}</div><div class="task-note">${escapeHTML(task.description)}</div><div class="task-note" data-day-prescription-note>${prescription?prescription.phase==="pause"?"Согласованный пропуск":`Принято: ${targets.join(" / ")} повт. · ${prescription.phase==="before"?"до":"после"} CrossFit`:""}</div>${plan.engine==="adaptive-v2"&&dayInfo.crossfit&&!plan.testWeek?`<button type="button" class="ghost-button small-button" data-action="cancel-day-prescription" data-task-id="${task.taskId}" data-cancel-day-prescription hidden>Отменить принятое задание</button>`:""}${rpeSelect}${detailed}</div><div class="actual-field"><label for="actual_${task.taskId}">Факт, всего</label><input id="actual_${task.taskId}" data-task-actual="${task.taskId}" type="number" min="0" max="99999" step="1" placeholder="${task.test?"Повторы":targets.reduce((total,amount)=>total+amount,0)}" value="${escapeHTML(count)}"></div></div>`;
  }).join("");
  return `${dayInfo.crossfit?`<div class="subtle-alert">В этот день CrossFit. Учитывай профильную работу и WOD раздельно в пределах общего недельного бюджета.</div>${renderCrossfitDayAssistant(plan,dayInfo)}`:""}<div class="task-list">${tasks}</div><div class="session-footer"><div class="session-controls"><div><label for="sessionExertion">Общий RPE тренировки</label><select id="sessionExertion"><option value="">Выбери усилие</option>${[1,2,3,4,5,6,7,8,9,10].map(value=>`<option value="${value}" ${saved?.exertion===value?"selected":""}>${value} / ${value<=6?"легко":value===7?"рабочая":value===8?"тяжело":"очень тяжело"}</option>`).join("")}</select></div><div><label for="sessionNotes">Заметки</label><textarea id="sessionNotes" maxlength="1000" placeholder="Самочувствие, техника…">${escapeHTML(saved?.notes||"")}</textarea></div></div>${dayInfo.crossfit?renderCrossfitFeedback(dayInfo,saved):""}${plan.engine&&dayInfo.crossfit&&!plan.testWeek?`<button type="button" class="secondary-button" data-action="advise-crossfit-day-after">Обновить рекомендации после CrossFit</button><div id="crossfitDayAdviceAfter" role="status" aria-live="polite"></div>`:""}<label class="pain-label"><input type="checkbox" id="sessionPain" ${saved?.pain?"checked":""}> Боль во время тренировки</label><div class="session-button-row"><button type="button" class="primary-button" data-action="save-session">${saved?.saved?"Обновить результат":"Сохранить тренировку"}</button><span class="saved-chip">${saved?.saved?"✓ Результат записан":"Отметь выполненные задания и RPE"}</span></div></div>`;
}
function renderRecoverySession(plan,dayInfo){
  const saved=getWeekLog(plan.index,dayInfo.index);
  return `<div class="info-box" style="margin-top:0">20–30 минут спокойной ходьбы, лёгкой аэробной работы или мобилизации. Можно выбрать полный отдых. Не обязательно заполнять этот день нагрузкой.</div><div class="session-footer"><label class="pain-label"><input type="checkbox" id="recoveryComplete" ${saved?.saved?"checked":""}> Отметить восстановление</label><div class="session-button-row"><button type="button" class="secondary-button" data-action="save-recovery">Сохранить отметку</button></div></div>`;
}
function renderCrossfitFeedback(dayInfo,saved){
  const feedback=saved?.crossfit;
  const legacy=dayInfo.kind==="crossfit"&&saved?.saved&&!feedback;
  const state=feedback?feedback.completed?"completed":"skipped":legacy?"completed":"";
  const effortOptions=Array.from({length:10},(_,position)=>position+1);
  return `<details class="task-detail" ${feedback||legacy||dayInfo.kind==="crossfit"?"open":""}><summary>Фактическая нагрузка CrossFit</summary><div class="session-controls"><div><label for="wodState">Занятие</label><select id="wodState"><option value="" ${state===""?"selected":""}>Не записано</option><option value="completed" ${state==="completed"?"selected":""}>Выполнено</option><option value="skipped" ${state==="skipped"?"selected":""}>Пропущено</option></select></div><div><label for="wodMinutes">Длительность, мин.</label><input id="wodMinutes" type="number" min="1" max="300" step="1" placeholder="Неизвестно" value="${feedback?.minutes??""}"></div></div>
  ${dayInfo.kind==="training"?`<div class="rpe-inline"><label for="wodRPE">Общий RPE CrossFit (отдельно)</label><select id="wodRPE"><option value="">Не указан</option>${effortOptions.map(value=>`<option value="${value}" ${feedback?.rpe===value?"selected":""}>${value}/10</option>`).join("")}</select></div><label class="pain-label"><input type="checkbox" id="wodPain" ${feedback?.pain?"checked":""}> Боль на CrossFit без уточнения упражнения</label>`:""}
  <p class="task-note">Укажи только дополнительные повторения без веса и резинок, не записанные выше или в своей тренировке. 0 — точно не было, пустое поле — неизвестно. Локальная нагрузка включает также похожие движения, работу с весом и резинками.</p>
  ${exerciseKeys.map(exercise=>{const movement=feedback?.movements?.[exercise];return `<div class="set-feedback-grid"><label class="set-feedback-field">${exerciseInfo[exercise].short}: дополнительные повторы<input data-wod-reps="${exercise}" type="number" min="0" max="99999" step="1" placeholder="Неизвестно" value="${movement?.repetitions??""}"></label><label class="set-feedback-field">Локальная нагрузка<select data-wod-effort="${exercise}"><option value="">Неизвестно</option>${[0,...effortOptions].map(value=>`<option value="${value}" ${movement?.effort===value?"selected":""}>${value===0?"0 — отсутствует":value+"/10"}</option>`).join("")}</select></label><label class="pain-label"><input type="checkbox" data-wod-pain="${exercise}" ${movement?.pain?"checked":""}> Боль</label></div>`;}).join("")}</details>`;
}
function readCrossfitFeedback(dayInfo){
  const state=document.getElementById("wodState")?.value;
  if(!dayInfo.crossfit)return undefined;
  if(!state){
    const populated=[...mainContent.querySelectorAll("#wodMinutes,#wodRPE,[data-wod-reps],[data-wod-effort]")].some(field=>field.value!=="")||
      [...mainContent.querySelectorAll("#wodPain,[data-wod-pain]")].some(field=>field.checked);
    if(populated)throw new Error("Выбери статус CrossFit или очисти введённые данные.");
    return undefined;
  }
  if(state==="skipped")return {completed:false};
  const rpeField=document.getElementById(dayInfo.kind==="training"?"wodRPE":"crossfitRPE");
  const rpe=numericValue(rpeField?.value,1,10);
  if(rpe===null)throw new Error("Укажи отдельный RPE CrossFit.");
  const feedback={completed:true,rpe,pain:Boolean(document.getElementById(dayInfo.kind==="training"?"wodPain":"crossfitPain")?.checked)};
  const minutesField=document.getElementById("wodMinutes");
  if(minutesField?.value!==""){
    const minutes=numericValue(minutesField.value,1,300);
    if(minutes===null)throw new Error("Проверь длительность CrossFit.");
    feedback.minutes=minutes;
  }
  const movements={};
  for(const exercise of exerciseKeys){
    const repsField=mainContent.querySelector(`[data-wod-reps="${exercise}"]`);
    const effortField=mainContent.querySelector(`[data-wod-effort="${exercise}"]`);
    const movement={};
    if(repsField?.value!==""){
      const repetitions=numericValue(repsField.value,0,99999);
      if(repetitions===null)throw new Error("Проверь число повторений CrossFit.");
      movement.repetitions=repetitions;
    }
    if(effortField?.value!=="")movement.effort=Number(effortField.value);
    if(mainContent.querySelector(`[data-wod-pain="${exercise}"]`)?.checked)movement.pain=true;
    if(Object.keys(movement).length)movements[exercise]=movement;
  }
  if(Object.keys(movements).length)feedback.movements=movements;
  return feedback;
}
function renderCrossfitSession(plan,dayInfo){
  const saved=getWeekLog(plan.index,dayInfo.index);
  const completed=saved?.crossfit?.completed??Boolean(saved?.saved);
  return `<div class="info-box" style="margin-top:0">Сегодня только твой CrossFit без дополнительного профильного задания. Укажи фактическую нагрузку.</div><div class="session-footer"><label class="pain-label"><input type="checkbox" id="crossfitComplete" ${completed?"checked":""}> CrossFit выполнен</label><div class="session-controls"><div><label for="crossfitRPE">Общая тяжесть</label><select id="crossfitRPE"><option value="">Выбери RPE</option>${[1,2,3,4,5,6,7,8,9,10].map(value=>`<option value="${value}" ${(saved?.crossfit?.rpe??saved?.exertion)===value?"selected":""}>${value}/10</option>`).join("")}</select></div></div><label class="pain-label"><input type="checkbox" id="crossfitPain" ${(saved?.crossfit?.pain??saved?.pain)?"checked":""}> Возникала боль без уточнения упражнения</label>${renderCrossfitFeedback(dayInfo,saved)}<div class="session-button-row"><button type="button" class="secondary-button" data-action="save-crossfit">Сохранить CrossFit</button></div></div>`;
}
function renderCustomList(plan,dayInfo){
  if(dayInfo.kind==="training"||dayInfo.kind==="crossfit")return "";
  const entries=application.customSessions?.[`${plan.index}-${dayInfo.index}`]||[];
  return `<div class="custom-section"><div class="custom-heading"><div><h4>Своя тренировка</h4><span class="field-description">Дополнительная работа учитывается при расчёте следующей недели</span></div><button type="button" class="plus-button" title="Добавить упражнение" aria-label="Добавить упражнение" data-action="add-custom"><span aria-hidden="true">+</span></button></div>${entries.length?`<div class="custom-list">${entries.map(entry=>`<div class="custom-item"><div><strong>${escapeHTML(entry.label)}</strong><small>${entry.sets} × ${entry.reps} · ${bandName(entry.exercise,entry.bandCode)} · RPE ${entry.exertion}/10</small></div><button type="button" class="custom-edit" data-action="edit-custom" data-custom-id="${escapeHTML(entry.id)}">Изменить</button><button type="button" class="custom-remove" aria-label="Удалить упражнение" data-action="remove-custom" data-custom-id="${escapeHTML(entry.id)}">×</button></div>`).join("")}</div>`:`<p class="light-note">Можно добавить упражнение, но день отдыха лучше сохранять свободным после тяжёлых занятий.</p>`}</div>`;
}
function renderDayDetail(plan,dayInfo){
  const kind=dayInfo.kind==="training"?"Профильная тренировка":dayInfo.kind==="crossfit"?"CrossFit":dayInfo.kind==="recovery"?"Восстановление":"Отдых";
  const heading=dayInfo.role==="strength"?"Сила и резинки":dayInfo.role==="density"?"Плотность работы":dayInfo.role==="long"?"Непрерывные подходы":dayInfo.role?.startsWith("test")?"Контрольный максимум":kind;
  const content=dayInfo.kind==="training"?renderTrainingSession(plan,dayInfo):dayInfo.kind==="crossfit"?renderCrossfitSession(plan,dayInfo):dayInfo.kind==="recovery"?renderRecoverySession(plan,dayInfo):`<div class="info-box" style="margin-top:0">Полноценный отдых, сон и восстановление. Дополнительная тренировка здесь необязательна.</div>`;
  return `<section class="session-detail"><div class="session-top"><div><div class="eyebrow" style="font-size:10px">${dayInfo.name.toUpperCase()} · ${formatDate(dayInfo.date)}</div><h3>${heading}</h3><p>${dayInfo.crossfit?"День CrossFit":"План на выбранный день"}</p></div><span class="session-kind ${dayInfo.kind}">${kind}</span></div>${content}${renderCustomList(plan,dayInfo)}</section>`;
}
function renderInsight(plan){
  const summary=summaryForWeek(plan.index);
  const recoveryDays=plan.days.filter(entry=>entry.kind==="recovery"||entry.kind==="rest");
  const completedRecovery=recoveryDays.filter(entry=>getWeekLog(plan.index,entry.index)?.saved).length;
  const percentage=Math.round(summary.required?summary.finished/summary.required*100:0);
  const following=estimateNextAdjustment(plan,summary);
  const warning=summary.sessionsWithPain>0||Boolean(plan.engine&&plan.days.some(day=>{const log=getWeekLog(plan.index,day.index);return log?.crossfit?.pain||Object.values(log?.crossfit?.movements??{}).some(row=>row.pain)||Object.values(log?.taskFeedback??{}).some(row=>row.pain);}));
  return `<aside class="insight-panel"><div class="insight-heading"><h3>Итоги недели</h3><span class="week-counter">${plan.weekNumber}/16${plan.index>=16?"+":""}</span></div><div class="big-progress"><div class="ring" style="--progress:${percentage}%"><span>${percentage}%</span></div><div><div class="insight-metric">${summary.finished} / ${summary.required}</div><div class="insight-caption">профильных тренировок</div></div></div><div class="insight-divider"></div><div><div class="mini-stat"><span>Задания</span><strong>${summary.checkedCount}/${summary.taskCount||summary.required}</strong></div>${summary.adjustedCount?`<div class="mini-stat"><span>Скорректированные задания</span><strong>${summary.adjustedCount}</strong></div>`:""}${summary.pausedCount?`<div class="mini-stat"><span>Согласованные пропуски</span><strong>${summary.pausedCount}</strong></div>`:""}<div class="mini-stat"><span>Свои упражнения</span><strong>${summary.extraCount}</strong></div><div class="mini-stat"><span>Средний RPE</span><strong>${summary.averageExertion?summary.averageExertion.toFixed(1):"—"}/10</strong></div><div class="mini-stat"><span>Дни с отметкой восстановления</span><strong>${completedRecovery}/${recoveryDays.length}</strong></div></div><div class="action-panel"><h3>${warning?"Нужна осторожность":"Следующая адаптация"}</h3><p>${warning?"Есть отметка о боли. Не выполняй провоцирующие движения; интенсивность будет снижена.":escapeHTML(plan.engine?"Следующая неделя рассчитывается индивидуально по каждому упражнению.":following.rationale)}</p><div class="progress-tags"><span class="progress-tag ${plan.deloadWeek?"alert":"good"}">${weekTypeLabel(plan)}</span><span class="progress-tag">${plan.engine?(plan.adaptation?.weeklyCeiling?"Engine 2.1":"Engine 2.0"):`${Math.round(plan.crossfitFactor*100||100)}% из-за CrossFit`}</span></div></div><div class="light-note">Прошедшие недели не пересчитываются. Дополнительные упражнения и RPE влияют на следующий план.</div></aside>`;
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
  ${!plan.testWeek&&!plan.deloadWeek?`<div class="info-box" style="margin-top:14px"><strong>Силовой день:</strong> ${strengthSummary}. ${plan.engine?"Сопротивление выбирается вручную, повторения адаптируются отдельно.":"RPE 7–8; повышение резинки только после двух успешных тренировок на верхней границе диапазона."} ${plan.engine?"Если WOD нагружает те же мышцы, скорректируй профильную работу после CrossFit.":"Силовая работа <strong>заменяет</strong> аналогичные упражнения WOD."}</div>`:""}
  ${last&&!plan.testWeek&&plan.days.some(day=>day.date>localISOString(new Date())&&day.tasks.length)?`<section class="chart-panel next-week-panel"><div><h3>Корректировка текущей недели</h3><p class="light-note">Учитывай дополнительную нагрузку и восстановление. Только будущие дни без записей.</p></div><button type="button" class="secondary-button" data-action="replan-week">Пересчитать остаток недели</button></section>`:""}
  ${last?`<section class="chart-panel next-week-panel"><div><h3>Следующая неделя</h3><p class="light-note" style="margin:5px 0 0">${plan.engine?"Engine 2.1: автоматический объём, подтверждение восстановления и прогноза нагрузки.":summary.finished<summary.required?"Не все занятия отмечены: следующая нагрузка станет легче.":"Повторы, RPE, CrossFit и дополнительные упражнения будут учтены."}</p></div><div class="dashboard-actions">${!plan.engine?`<button type="button" class="secondary-button" data-action="activate-adaptive">Перейти на Engine 2.1</button>`:""}<button type="button" class="primary-button" data-action="generate-next">Сформировать неделю ${plan.weekNumber+1} ↗</button></div></section>`:""}
  <details class="history-collapse"><summary>История и график прогресса</summary>${renderLongHistory()}${renderChart()}${renderProgressForecast()}</details>
  <div class="toolbar"><button class="ghost-button small-button" data-action="export-backup">↓ Резервная копия</button><button class="ghost-button small-button" data-action="import-backup">↑ Импорт</button><button class="ghost-button small-button" data-action="print-plan">⎙ Печать</button><button class="ghost-button small-button" data-action="reset-all">Сбросить программу</button></div>
  <div class="footer"><span>Прогрессия — консервативная тренировочная эвристика. При боли или ухудшении техники нагрузку уменьшают.</span></div>`;
}
function renderApplication(){
  draftIsDirty = false;
  dailyAdvice = [];
  dailyPrescriptions = {};
  renderNavigation();
  mainContent.innerHTML=application.step===0?renderIntroduction():application.step===1?renderGoalSettings():application.step===2?renderBaselineSettings():renderDashboard();
  if(application.step===1){updateDatePreview();refreshBandVisibility();}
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
    const chosen=form.elements.namedItem(`band_${exercise}`)?.value||"light";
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
      application.strictPulls=strictAmount;
      const firstPlan=generateWeek(0,1,"Стартовая неделя",latest);
      application.baseline=latest;
      application.plans=[firstPlan];
      application.logs={};
      application.customSessions={};
      application.manualMaxima=[];
      application.viewWeek=0;
      application.selectedDay=weekdayIndex(application.settings.startDate);
      application.step=3;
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
  const checks={};
  const actual={};
  const taskExertions={};
  const taskFeedback={};
  for(const task of dayInfo.tasks){
    const checkbox=mainContent.querySelector(`[data-task-check="${task.taskId}"]`);
    const input=mainContent.querySelector(`[data-task-actual="${task.taskId}"]`);
    const marked=Boolean(checkbox?.checked);
    const observed=input?.value.trim();
    const fields=[...mainContent.querySelectorAll(`[data-task-set="${task.taskId}"]:not(:disabled)`)];
    const setValues=fields.map(field=>field.value.trim());
    const restField=mainContent.querySelector(`[data-task-rest="${task.taskId}"]`);
    const timeField=mainContent.querySelector(`[data-task-time="${task.taskId}"]`);
    const exercisePain=Boolean(mainContent.querySelector(`[data-task-pain="${task.taskId}"]`)?.checked);
    const feedback={};
    const prescription=dailyPrescriptions[task.taskId];
    if(prescription&&!marked){showToast("Подтверди факт для принятого задания, в том числе 0 при пропуске.");return;}
    if(prescription)feedback.dayPrescription=prescription;
    if(setValues.some(value=>value!=="")){
      if(setValues.some(value=>value===""||numericValue(value,0,9999)===null)){showToast("Заполни все подходы или оставь все пустыми.");return;}
      feedback.actualSets=setValues.map(value=>numericValue(value,0,9999));
    }
    if(restField?.value!==""){
      const seconds=numericValue(restField.value,0,3600);
      if(seconds===null){showToast("Проверь время отдыха.");return;}
      feedback.restSeconds=seconds;
    }
    if(timeField?.value!==""){
      const seconds=numericValue(timeField.value,1,86400);
      if(seconds===null){showToast("Проверь время выполнения.");return;}
      feedback.activeSeconds=seconds;
    }
    const continuous=mainContent.querySelector(`[data-task-continuous="${task.taskId}"]`)?.value;
    if(continuous)feedback.uninterrupted=continuous==="yes";
    if(exercisePain)feedback.pain=true;
    if(!marked&&Object.keys(feedback).length){showToast("Отметь упражнение с записанными результатами или очисти подробности.");return;}
    if(marked){
      const amount=feedback.actualSets?feedback.actualSets.reduce((total,value)=>total+value,0):observed===""&&!task.test&&!plan.engine?task.target:observed===""?null:numericValue(observed,task.test?1:0,99999);
      if(feedback.actualSets&&(amount>99999||(task.test&&amount<1)||observed!==String(amount))){showToast("Общее число повторений должно совпадать с суммой подходов.");return;}
      if(prescription?.phase==="pause"&&amount!==0){showToast("Для согласованного пропуска укажи 0.");return;}
      if(amount===null){showToast(`Введи число повторений: ${exerciseInfo[task.exercise].title}`);input?.focus();return;}
      checks[task.taskId]=true;
      actual[task.taskId]=amount;
      const effortField=mainContent.querySelector(`[data-task-effort="${task.taskId}"]`);
      const effortValue=Number(effortField?.value);
      if(effortField?.value&&Number.isInteger(effortValue)&&effortValue>=1&&effortValue<=10)taskExertions[task.taskId]=effortValue;
      if(Object.keys(feedback).length)taskFeedback[task.taskId]=feedback;
    }else{
      checks[task.taskId]=false;
      actual[task.taskId]=observed!==""?(numericValue(observed,0,99999)??0):0;
    }
  }
  const noCompletedTasks=!Object.values(checks).some(Boolean);
  const allPaused=dayInfo.tasks.length>0&&dayInfo.tasks.every(task=>taskFeedback[task.taskId]?.dayPrescription?.phase==="pause");
  const exertion=allPaused?undefined:Number(document.getElementById("sessionExertion")?.value);
  if(!allPaused&&(!Number.isInteger(exertion)||exertion<1||exertion>10)){showToast("Выбери оценку тяжести тренировки (RPE).");return;}
  const pain=Boolean(document.getElementById("sessionPain")?.checked);
  const notes=String(document.getElementById("sessionNotes")?.value||"").slice(0,1000);
  let crossfit;
  try{crossfit=readCrossfitFeedback(dayInfo);}catch(failure){showToast(failure.message);return;}
  if(Object.values(dailyPrescriptions).some(entry=>entry.phase==="after")&&!crossfit){showToast("Для задания после CrossFit сохрани статус и нагрузку WOD.");return;}
  const applySession=async()=>{
    application.logs[`${plan.index}-${dayInfo.index}`]={saved:true,checks,actual,taskExertions,...(crossfit?{crossfit}:{}),...(Object.keys(taskFeedback).length?{taskFeedback}:{}),...(exertion!==undefined?{exertion}:{}),pain,notes,updatedAt:new Date().toISOString()};
    if (!await persistApplication()) return;
    renderApplication();
    showToast(pain?"Результат сохранён. Боль учтётся при снижении следующей нагрузки.":"Тренировка сохранена. Прогресс обновлён.");
  };
  if(noCompletedTasks){
    requestConfirmation({title:"Отметить тренировку пропущенной?",message:"В этот день не отмечено ни одного выполненного задания. Пропуск учтётся при расчёте нагрузки следующей недели.",confirmLabel:"Сохранить пропуск",onConfirm:applySession});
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
async function saveCrossfit(){
  const plan=application.plans[application.viewWeek];
  const entry=getWeekdayEntry(plan.days,application.selectedDay);
  if(!entry||entry.kind!=="crossfit")return;
  const complete=Boolean(document.getElementById("crossfitComplete")?.checked);
  const state=document.getElementById("wodState");
  if(state.value==="")state.value=complete?"completed":"skipped";
  let crossfit;
  try{crossfit=readCrossfitFeedback(entry);}catch(failure){showToast(failure.message);return;}
  application.logs[`${plan.index}-${entry.index}`]={saved:crossfit.completed,checks:{},actual:{},crossfit,...(crossfit.completed?{exertion:crossfit.rpe,pain:crossfit.pain}:{}),updatedAt:new Date().toISOString()};
  if (!await persistApplication()) return;
  renderApplication();showToast("CrossFit учтён при планировании следующей недели.");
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
function openAdaptiveDialog(){
  if(draftIsDirty){showToast("Сначала сохрани редактируемую тренировку.");return;}
  if(syncSession&&syncSession.status().type!=="synced"){showToast("Сначала дождись синхронизации аккаунта.");return;}
  if(!application.plans.length||application.plans.length>=64){showToast("Лимит 64 недель. Экспортируй историю и начни новый цикл.");return;}
  const previous=application.plans.at(-1);
  const report=inspectTrainingHistory(application);
  const previousConfig=previous.adaptation;
  const bands=exerciseKeys.filter(exercise=>exercise!=="pulls"&&application.settings.bandsEnabled&&application.settings.bands[exercise]!=="off");
  pendingAdaptive=null;
  dialogHost.innerHTML=`<div class="dialog-backdrop"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialogTitle"><div class="eyebrow">ENGINE 2.1</div><h2 id="dialogTitle">Неделя ${report.week+1}: адаптивная нагрузка</h2><p>История и уже созданные недели останутся без изменений. Проверь максимумы: ${exerciseKeys.map(exercise=>report.maxima[exercise]).join(" / ")}. Строгие подтягивания: ${report.technique==="strict"?report.maxima.pulls:report.strictPulls}.</p><form id="adaptiveForm" novalidate><p id="adaptiveValidation" class="subtle-alert" role="alert" hidden></p><p>Движок рассчитывает недельный лимит автоматически на основе подтверждённого ориентира, истории и готовности. Проверь исходный ориентир только при калибровке или если он изменился.</p><label class="pain-label"><input id="adaptiveAutomaticVolume" type="checkbox" checked> Автоматический расчёт объёма</label>${exerciseKeys.map(exercise=>{
    const suggestion=report.exposures[exercise][0]?.combinedComparableTotal;
    const knownWod=!report.workload.movements[exercise].unknownVolume;
    const events=report.painEvents[exercise];
    const cleared=events.length&&JSON.stringify(previousConfig?.painClearance?.[exercise])===JSON.stringify(events);
    return `<div class="custom-section"><h4>${exerciseInfo[exercise].short}</h4><div class="set-feedback-grid"><label class="set-feedback-field">Исходный недельный ориентир<input data-adaptive-reference="${exercise}" type="number" min="0" max="999999" step="1" value="${previousConfig?.reference?.[exercise]??suggestion??""}" placeholder="Подтверди"></label><label class="set-feedback-field">Прогноз дополнительных повторений<input data-adaptive-forecast="${exercise}" type="number" min="0" max="999999" step="1" value="${report.crossfitSessions===0?"":knownWod?report.workload.movements[exercise].additionalCrossfitReps:previousConfig?.forecast?.[exercise]??""}" placeholder="0 — точно не будет"></label><label class="set-feedback-field">Готовность<select data-adaptive-readiness="${exercise}"><option value="">Выбери</option><option value="1">Обычная</option><option value="0.9">Умеренная усталость</option><option value="0.75">Сильная усталость</option><option value="0.5">Нужно восстановление</option></select></label><label class="set-feedback-field">Цель темпа, повт./мин (необязательно)<input data-adaptive-cadence="${exercise}" type="number" min="1" max="300" step="1" value="${previousConfig?.cadenceGoals?.[exercise]??""}" placeholder="Без цели темпа"></label>${bands.includes(exercise)?`<label class="set-feedback-field">Переносимый объём с резинкой: ${escapeHTML(bandName(exercise,application.settings.bands[exercise]))}<input data-adaptive-band="${exercise}" type="number" min="0" max="9999" step="1" placeholder="0 — отложить резинку"></label>`:""}</div>${events.length?`<label class="pain-label"><input type="checkbox" data-adaptive-clearance="${exercise}" ${cleared?"checked":""}> ${events.length} отметок о боли. Подтверждаю, что эти симптомы разрешились, движение безболезненно и возвращение к нему допустимо. При сомнениях оставь движение на паузе.</label>`:""}</div>`;}).join("")}<p class="light-note">Прогноз включает дополнительные повторения WOD и собственных тренировок сверх профильного плана. Для подтягиваний общий лимит считает фактические повторения всех техник без коэффициентов эквивалентности. При цели Butterfly или Kipping прогрессия учитывает объёмы строгих и целевых подходов раздельно. Объём резинки — отдельный доступный бюджет на выбранном сопротивлении после другой нагрузки. Уточни максимумы отдельно, если они изменились.</p><label class="pain-label"><input id="adaptiveDeload" type="checkbox"> Запланировать разгрузочную неделю</label><label class="pain-label"><input id="adaptiveAcknowledged" type="checkbox"> Подтверждаю максимумы, объёмы, прогноз и самочувствие.</label><div class="form-actions"><button type="button" class="ghost-button" data-action="close-dialog">Отмена</button><button type="button" class="primary-button" data-action="preview-adaptive">Предпросмотр</button></div></form></div></div>`;
}
function showAdaptivePreview(){
  const form=document.getElementById("adaptiveForm");
  if(!form)return;
  const warning=document.getElementById("adaptiveValidation");
  const invalid=(message,field)=>{warning.textContent=message;warning.hidden=false;if(field){field.setAttribute("aria-invalid","true");field.focus();}else warning.scrollIntoView({block:"nearest"});showToast(message);};
  warning.hidden=true;
  for(const field of form.querySelectorAll("[aria-invalid]"))field.removeAttribute("aria-invalid");
  if(!document.getElementById("adaptiveAcknowledged")?.checked){invalid("Подтверди исходные данные.",document.getElementById("adaptiveAcknowledged"));return;}
  const report=inspectTrainingHistory(application);
  const reference={},forecast={},readiness={},bandReference={},cadenceGoals={},painClearance={};
  for(const exercise of exerciseKeys){
    const volume=form.querySelector(`[data-adaptive-reference="${exercise}"]`).value;
    const external=form.querySelector(`[data-adaptive-forecast="${exercise}"]`).value;
    const ready=form.querySelector(`[data-adaptive-readiness="${exercise}"]`).value;
    const cadence=form.querySelector(`[data-adaptive-cadence="${exercise}"]`).value;
    const bandField=form.querySelector(`[data-adaptive-band="${exercise}"]`);
    const label=exerciseInfo[exercise].short;
    const checks=[
      [volume===""||numericValue(volume,0,999999)===null,"Укажи переносимый недельный объём",form.querySelector(`[data-adaptive-reference="${exercise}"]`)],
      [external===""||numericValue(external,0,999999)===null,"Укажи прогноз дополнительных повторений (0 — только если их точно не будет)",form.querySelector(`[data-adaptive-forecast="${exercise}"]`)],
      [ready==="","Выбери готовность",form.querySelector(`[data-adaptive-readiness="${exercise}"]`)],
      [cadence!==""&&numericValue(cadence,1,300)===null,"Проверь цель темпа",form.querySelector(`[data-adaptive-cadence="${exercise}"]`)],
      [bandField&&(bandField.value===""||numericValue(bandField.value,0,9999)===null),"Укажи отдельный объём с резинкой",bandField]
    ];
    const problem=checks.find(entry=>entry[0]);
    if(problem){invalid(label+": "+problem[1],problem[2]);return;}
    reference[exercise]=Number(volume);forecast[exercise]=Number(external);readiness[exercise]=Number(ready);
    if(cadence!=="")cadenceGoals[exercise]=Number(cadence);
    if(bandField)bandReference[exercise]=Number(bandField.value);
    if(form.querySelector(`[data-adaptive-clearance="${exercise}"]`)?.checked)painClearance[exercise]=report.painEvents[exercise];
  }
  let preview;
  try{preview=previewNextAdaptiveWeek(application,{asOf:localISOString(new Date()),reference,forecast,readiness,bandReference,cadenceGoals,painClearance,
    deloadRequested:document.getElementById("adaptiveDeload").checked,automaticVolume:document.getElementById("adaptiveAutomaticVolume").checked});}
  catch(failure){console.error(failure);invalid("Не удалось рассчитать план. Проверь исходные данные.");return;}
  if(preview.status!=="preview"){invalid("Недостаточно данных для расчёта.");return;}
  pendingAdaptive=preview;
  const planned=preview.proposal.tasks.map(task=>`<div class="custom-item"><div><strong>${escapeHTML(formatDate(task.date))} · ${exerciseInfo[task.exercise].short}${task.variant==="resisted"?" · "+escapeHTML(bandName(task.exercise,task.bandCode)):""}</strong><small>${task.status==="planned"?task.setTargets.join(" / ")+" повт. · RPE "+task.targetRPE+(task.restSeconds?" · отдых "+task.restSeconds+" сек.":"")+(task.targetCadence?" · "+task.targetCadence+" повт./мин":""):escapeHTML(adaptationReason(task.reason))} · ${escapeHTML(adaptationReason(task.reason))}</small></div></div>`).join("");
  const budgets=exerciseKeys.map(exercise=>{const ceiling=preview.plan.adaptation.weeklyCeiling?.[exercise]??(reference[exercise]===0?0:Math.max(reference[exercise]+1,Math.floor(reference[exercise]*1.1+1e-8)));const total=preview.proposal.tasks.filter(task=>task.exercise===exercise&&task.variant!=="resisted").reduce((sum,task)=>sum+task.total,0);
    const resisted=preview.proposal.tasks.filter(task=>task.exercise===exercise&&task.variant==="resisted").reduce((sum,task)=>sum+task.total,0);
    return `<div class="mini-stat"><span>${exerciseInfo[exercise].short}: без резинок / прогноз${resisted?" / резинка":""}</span><strong>${total} / ${forecast[exercise]}${resisted?" / "+resisted:""}</strong></div>${preview.volume?`<p class="light-note">Недельный лимит: ${ceiling} · ${escapeHTML(weeklyVolumeReason(preview.volume[exercise].reason))}. Исходный ориентир: ${preview.volume[exercise].baseline}.</p>`:""}${forecast[exercise]>ceiling?'<p class="light-note">Дополнительная нагрузка превышает недельный ориентир. Профильная работа без резинок отложена; пересмотри прогноз.</p>':""}`;}).join("");
  dialogHost.innerHTML=`<div class="dialog-backdrop"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialogTitle"><div class="eyebrow">ПРЕДПРОСМОТР ENGINE 2.1</div><h2 id="dialogTitle">Неделя ${preview.plan.weekNumber}</h2><p>${preview.plan.deloadWeek?escapeHTML(deloadReasonLabel(preview.deloadAssessment?.reason))+". ":""}Предыдущие недели останутся неизменными. Прошедшие даты не заполняются задним числом.</p>${budgets}<div class="custom-list">${planned}</div><div class="form-actions"><button type="button" class="ghost-button" data-action="close-dialog">Отмена</button><button type="button" class="primary-button" data-action="apply-adaptive">Создать неделю</button></div></div></div>`;
}
async function confirmAdaptiveWeek(){
  const preview=pendingAdaptive;
  if(!preview)return;
  if(draftIsDirty||syncSession&&syncSession.status().type!=="synced"){closeDialog();showToast("Данные изменились или ещё синхронизируются. Повтори расчёт.");return;}
  try{application=applyNextAdaptiveWeek(application,preview,localISOString(new Date()));}
  catch(failure){closeDialog();showToast(failure.message);return;}
  if(!await persistApplication({requireCurrent:true})){closeDialog();return;}
  closeDialog();renderApplication();
  window.scrollTo({top:0,behavior:"smooth"});
  showToast("Неделя Engine 2.1 создана. История сохранена.");
}
async function generateNextWeek(){
  if(application.plans.length>=64){showToast("Лимит 64 недель. Экспортируй историю и начни новый цикл.");return;}
  const previous=application.plans[application.plans.length-1];
  if(!previous){showToast("Сначала сформируй первую неделю.");return;}
  if(previous.engine==="adaptive-v2")return openAdaptiveDialog();
  const summary=summaryForWeek(previous.index);
  const createFollowingWeek=async()=>{
    try{
      const latestWeek=application.plans[application.plans.length-1];
      if(!latestWeek||latestWeek.index!==previous.index)return;
      const latestSummary=summaryForWeek(latestWeek.index);
      const adaptation=estimateNextAdjustment(latestWeek,latestSummary);
      const nextIndex=application.plans.length;
      const newWeek=generateWeek(nextIndex,adaptation.adjustment,adaptation.rationale,currentMaxima(nextIndex),{pain:latestSummary.sessionsWithPain>0});
      application.plans.push(newWeek);
      application.viewWeek=nextIndex;
      application.selectedDay=weekdayIndex(newWeek.startDate);
      application.step=3;
      if (!await persistApplication()) return;
      renderApplication();
      window.scrollTo({top:0,behavior:"smooth"});
      showToast(`Неделя ${newWeek.weekNumber} создана. ${adaptation.rationale}`);
    }catch(error){
      console.error("Ошибка создания следующей недели",error);
      showToast("Не удалось сформировать неделю. Проверь сохранённые данные или восстанови их из резервной копии.");
    }
  };
  if(summary.finished<summary.required){
    const missedSessions=summary.required-summary.finished;
    const adaptationPreview=estimateNextAdjustment(previous,summary);
    requestConfirmation({
      title:`Создать неделю ${previous.weekNumber+1}?`,
      message:`Не завершено профильных тренировок: ${missedSessions} из ${summary.required}. ${adaptationPreview.rationale} Предыдущая неделя и её записи сохранятся.`,
      confirmLabel:`Создать неделю ${previous.weekNumber+1}`,
      onConfirm:createFollowingWeek
    });
    return;
  }
  await createFollowingWeek();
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
  if(action==="confirm-day-prescription"){return confirmDayPrescription(button.dataset.taskId);}
  if(action==="cancel-day-prescription"){return cancelDayPrescription(button.dataset.taskId);}
  if(action==="advise-crossfit-day"){return showCrossfitDayAdvice();}
  if(action==="advise-crossfit-day-after"){return showCrossfitDayAdvice(true);}
  if(action==="save-session"){return saveTrainingSession();}
  if(action==="save-crossfit"){return saveCrossfit();}
  if(action==="add-custom"){renderCustomDialog();return;}
  if(action==="edit-custom"){renderCustomDialog(button.dataset.customId);return;}
  if(action==="save-custom"){return saveCustomExercise();}
  if(action==="remove-custom"){return removeCustomExercise(button.dataset.customId);}
  if(action==="save-recovery"){return saveRecovery();}
  if(action==="generate-next"){return generateNextWeek();}
  if(action==="activate-adaptive"){return openAdaptiveDialog();}
  if(action==="preview-adaptive"){return showAdaptivePreview();}
  if(action==="apply-adaptive"){return confirmAdaptiveWeek();}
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
  if(event.target.matches("[data-task-set]")){
    const taskId=event.target.dataset.taskSet;
    const fields=[...mainContent.querySelectorAll(`[data-task-set="${taskId}"]:not(:disabled)`)];
    const totalField=mainContent.querySelector(`[data-task-actual="${taskId}"]`);
    if(totalField&&fields.every(field=>field.value.trim()!==""&&numericValue(field.value,0,9999)!==null))totalField.value=String(fields.reduce((total,field)=>total+Number(field.value),0));
  }
  if(event.target.id==="goalStartDate"||event.target.name==="crossfitDay")updateDatePreview();
  if(event.target.name==="bandsMode")refreshBandVisibility();
  if(event.target.id==="customExercise"){const field=document.getElementById("customOtherWrap");if(field)field.hidden=event.target.value!=="other";}
  if(event.target.closest("#goalForm, #baselineForm, #maximaForm")){
    event.target.removeAttribute("aria-invalid");
    const warningId=event.target.closest("#goalForm")?"goalValidationMessage":event.target.closest("#baselineForm")?"baselineValidationMessage":"maximaValidationMessage";
    const warning=document.getElementById(warningId);
    if(warning){warning.hidden=true;warning.textContent="";}
  }
});
function invalidateCrossfitAdvice(event){
  if(!mainContent.contains(event.target)||!event.target.matches("input, select, textarea"))return;
  dailyAdvice=[];
  for(const id of ["crossfitDayAdvice","crossfitDayAdviceAfter"]){
    const output=document.getElementById(id);
    if(output?.childElementCount)output.textContent="Данные изменились. Обнови рекомендации перед выполнением.";
  }
}
document.addEventListener("input",invalidateCrossfitAdvice);
document.addEventListener("change",invalidateCrossfitAdvice);
document.addEventListener("change",event=>{
  if (mainContent.contains(event.target) && event.target.matches("input, select, textarea")) draftIsDirty = true;
  if(event.target.id==="goalStartDate")updateDatePreview();
  if(event.target.id==="crossfitComplete")document.getElementById("wodState").value=event.target.checked?"completed":"skipped";
  if(event.target.id==="wodState"&&document.getElementById("crossfitComplete"))document.getElementById("crossfitComplete").checked=event.target.value==="completed";
  if(event.target.matches("[data-task-check]")&&event.target.checked){
    const taskId=event.target.dataset.taskCheck;
    const input=mainContent.querySelector(`[data-task-actual="${taskId}"]`);
    const plan=application.plans[application.viewWeek];
    const task=getWeekdayEntry(plan.days,application.selectedDay)?.tasks.find(entry=>entry.taskId===taskId);
    if(!task)return;
    if(input&&input.value===""&&!task.test&&!plan.engine)input.value=task.target;
  }
});
backupFile.addEventListener("change",event=>{
  void importBackup(event.target.files[0]);
  backupFile.value="";
});
selectScope(null, true);
const offlineWorker = "serviceWorker" in navigator
  ? navigator.serviceWorker.register("./sw.js").then(() => navigator.serviceWorker.ready).catch(() => null)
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
