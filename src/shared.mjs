export const exerciseInfo = {
  pulls: {title:"Подтягивания",short:"Подтягивания",color:"#c3f66c",description:"Без схода с перекладины"},
  pushes: {title:"Отжимания",short:"Отжимания",color:"#8cbdff",description:"Грудь касается пола"},
  squats: {title:"Воздушные приседания",short:"Приседания",color:"#ffbc83",description:"Таз ниже уровня коленей"}
};
export const exerciseKeys = ["pulls","pushes","squats"];
export const bandOptions = [
  {code:"off",label:"Без резинки",short:"Без резинки"},
  {code:"light",label:"Лёгкая",short:"Лёгкая"},
  {code:"mediumLight",label:"Средне-лёгкая",short:"Средне-лёгкая"},
  {code:"mediumHeavy",label:"Средне-тяжёлая",short:"Средне-тяжёлая"},
  {code:"heavy",label:"Тяжёлая",short:"Тяжёлая"}
];
export const daysInfo = [
  {name:"Понедельник",short:"ПН",kind:"recovery",dayKey:"monday"},
  {name:"Вторник",short:"ВТ",kind:"training",dayKey:"tuesday"},
  {name:"Среда",short:"СР",kind:"rest",dayKey:"wednesday"},
  {name:"Четверг",short:"ЧТ",kind:"training",dayKey:"thursday"},
  {name:"Пятница",short:"ПТ",kind:"recovery",dayKey:"friday"},
  {name:"Суббота",short:"СБ",kind:"training",dayKey:"saturday"},
  {name:"Воскресенье",short:"ВС",kind:"rest",dayKey:"sunday"}
];
export function localISOString(dateValue){
  const yearValue=dateValue.getFullYear();
  const monthValue=String(dateValue.getMonth()+1).padStart(2,"0");
  const dayValue=String(dateValue.getDate()).padStart(2,"0");
  return `${yearValue}-${monthValue}-${dayValue}`;
}
export function dateFromISO(dateString){
  const parts=String(dateString).split("-").map(Number);
  return new Date(parts[0],parts[1]-1,parts[2],12);
}
export function validISODate(dateString){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(dateString))return false;
  const dateValue=dateFromISO(dateString);
  return !Number.isNaN(dateValue.getTime())&&localISOString(dateValue)===dateString;
}
export function weekdayIndex(dateString){
  return (dateFromISO(dateString).getDay()+6)%7;
}
export function weekdayName(dateString){
  return new Intl.DateTimeFormat("ru-RU",{weekday:"long"}).format(dateFromISO(dateString));
}
export function makeChronologicalDays(startDate,previousDays=[]){
  const firstWeekday=weekdayIndex(startDate);
  return Array.from({length:7},(unusedSlot,dayOffset)=>{
    const weekdayNumber=(firstWeekday+dayOffset)%7;
    const previousDay=previousDays.find(entry=>entry.index===weekdayNumber);
    return {...daysInfo[weekdayNumber],...(previousDay||{}),index:weekdayNumber,date:addDays(startDate,dayOffset),tasks:previousDay?.tasks||[]};
  });
}
export function getWeekdayEntry(days,weekdayNumber){
  return days.find(entry=>entry.index===weekdayNumber);
}
export function addDays(dateString,daysCount){
  const dateValue=dateFromISO(dateString);
  dateValue.setDate(dateValue.getDate()+daysCount);
  return localISOString(dateValue);
}
export function formatDate(dateString,options={day:"numeric",month:"long"}){
  return new Intl.DateTimeFormat("ru-RU",options).format(dateFromISO(dateString));
}
export function numericValue(value,minimum=1,maximum=9999){
  const parsed=Number(value);
  return Number.isInteger(parsed)&&parsed>=minimum&&parsed<=maximum?parsed:null;
}
export function clamp(value,minimum,maximum){return Math.min(maximum,Math.max(minimum,value));}
export function escapeHTML(value){
  return String(value??"").replace(/[&<>"']/g,character=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"})[character]);
}


export const missedWeekRationale = "Календарный пропуск. Неделя прошла до формирования плана; профильные задания не назначены, результаты не добавлены.";