import { localISOString } from "./shared.mjs";

export function initialApplication(){
  return {version:1,step:0,settings:{goals:{pulls:100,pushes:200,squats:300},technique:"butterfly",bandsEnabled:true,bands:{pushes:"light",squats:"light"},bandOverrideWeek:0,crossfitDays:[1,3,5],startDate:localISOString(new Date())},strictPulls:0,baseline:{pulls:0,pushes:0,squats:0},manualMaxima:[],plans:[],logs:{},customSessions:{},viewWeek:0,selectedDay:1};
}
