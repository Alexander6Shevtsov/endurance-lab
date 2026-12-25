import { addDays, bandOptions, clamp, exerciseKeys, getWeekdayEntry, makeChronologicalDays, missedWeekRationale, numericValue } from "./shared.mjs";

export function createTraining(getApplication) {
  const strengthRanges={pushes:{minimum:6,maximum:10},squats:{minimum:8,maximum:12}};
  function normalizeBand(code){
    const aliases={medium:"mediumLight",extra:"heavy"};
    return bandOptions.some(option=>option.code===code)?code:aliases[code]||"off";
  }
  function bandSelection(exercise){
    const chosen=getApplication().settings.bands?.[exercise]??"light";
    return normalizeBand(chosen);
  }
  function bandName(exercise,code){
    return bandOptions.find(option=>option.code===normalizeBand(code))?.label||"Без резинки";
  }
  function bandRank(code){return Math.max(0,bandOptions.findIndex(option=>option.code===normalizeBand(code)));}
  function bandWithRank(rank){return bandOptions[clamp(rank,0,bandOptions.length-1)].code;}
  function selectedCrossfitDays(){
    const days=getApplication().settings.crossfitDays;
    return Array.isArray(days)?days.filter(value=>Number.isInteger(value)&&value>=0&&value<7):[1,3,5];
  }
  const weekIntensity = [.60,.65,.70,.40,.65,.70,.75,1,.65,.70,.75,.40,.70,.75,.80,1];
  function validControl(plan,task,log){
    if(plan.adaptation?.revision!==22)return true;
    return !log.pain&&log.taskFeedback?.[task.taskId]?.uninterrupted===true&&
      !task.strengthBand&&task.bandCode==="off"&&
      task.variant===(task.exercise==="pulls"?getApplication().settings.technique:"bodyweight");
  }
  function currentMaxima(beforeWeek=999){
    const maxima={...getApplication().baseline};
    const maximumEvents=[];
    for(const entry of getApplication().manualMaxima||[]){
      if(Number.isInteger(entry.week)&&entry.week<=beforeWeek)maximumEvents.push({...entry,priority:1});
    }
    for(let weekIndex=0;weekIndex<Math.min(beforeWeek,getApplication().plans.length);weekIndex++){
      const plan=getApplication().plans[weekIndex];
      if(!plan||!plan.testWeek)continue;
      for(const dayInfo of plan.days){
        const logEntry=getApplication().logs[`${weekIndex}-${dayInfo.index}`];
        if(!logEntry||!logEntry.saved)continue;
        for(const task of dayInfo.tasks){
          if(!task.test||!logEntry.checks?.[task.taskId]||logEntry.taskFeedback?.[task.taskId]?.uninterrupted===false||logEntry.taskFeedback?.[task.taskId]?.pain===true||!validControl(plan,task,logEntry))continue;
          const observed=numericValue(logEntry.actual?.[task.taskId]);
          if(observed)maximumEvents.push({week:weekIndex,key:task.exercise,amount:observed,priority:2});
        }
      }
    }
    maximumEvents.sort((first,second)=>first.week-second.week||first.priority-second.priority);
    for(const entry of maximumEvents){
      if(exerciseKeys.includes(entry.key)&&numericValue(entry.amount))maxima[entry.key]=entry.amount;
    }
    return maxima;
  }
  function maximumHistory(){
    const history=[{week:0,maxima:{...getApplication().baseline},label:"Старт"}];
    let latest={...getApplication().baseline};
    for(let weekIndex=0;weekIndex<getApplication().plans.length;weekIndex++){
      let changed=false;
      for(const entry of getApplication().manualMaxima||[]){
        if(entry.week===weekIndex){latest[entry.key]=entry.amount;changed=true;}
      }
      const plan=getApplication().plans[weekIndex];
      if(plan.testWeek){
        for(const dayInfo of plan.days){
          const logEntry=getApplication().logs[`${weekIndex}-${dayInfo.index}`];
          if(!logEntry||!logEntry.saved)continue;
          for(const task of dayInfo.tasks){
            if(task.test&&logEntry.checks?.[task.taskId]&&logEntry.taskFeedback?.[task.taskId]?.uninterrupted!==false&&logEntry.taskFeedback?.[task.taskId]?.pain!==true&&validControl(plan,task,logEntry)){
              const actualCount=numericValue(logEntry.actual?.[task.taskId]);
              if(actualCount){latest[task.exercise]=actualCount;changed=true;}
            }
          }
        }
      }
      if(changed)history.push({week:weekIndex+1,maxima:{...latest},label:`Нед. ${weekIndex+1}`});
    }
    const pendingEntries=(getApplication().manualMaxima||[]).filter(entry=>entry.week===getApplication().plans.length);
    if(pendingEntries.length){
      const following={...latest};
      for(const entry of pendingEntries){
        if(exerciseKeys.includes(entry.key)&&numericValue(entry.amount))following[entry.key]=entry.amount;
      }
      history.push({week:getApplication().plans.length,maxima:following,label:`Обновлено перед нед. ${getApplication().plans.length+1}`});
    }
    return history;
  }
  function makeTask(taskId,exercise,sets,reps,description,options={}){
    const numberSets=Number(sets);
    const numberReps=Number(reps);
    const test=Boolean(options.test);
    return {taskId,exercise,sets:numberSets,reps:numberReps,target:test?0:numberSets*numberReps,description,test,tag:options.tag||"",bandCode:options.bandCode||"off",strengthBand:Boolean(options.strengthBand),targetRPE:options.targetRPE||null,rangeMax:options.rangeMax||null};
  }
  function chooseTrainingSlots(startDate,crossfitDays,sessionCount){
    const possible=[];
    function choose(current,nextWeekday){
      if(current.length===sessionCount){possible.push([...current]);return;}
      for(let weekday=nextWeekday;weekday<7;weekday++){
        current.push(weekday);choose(current,weekday+1);current.pop();
      }
    }
    choose([],0);
    const ranked=possible.map(days=>{
      const ordered=[...days].sort((first,second)=>first-second);
      let penalty=0;
      for(const weekday of ordered){
        if(!crossfitDays.includes(weekday))penalty+=crossfitDays.length?4:0;
        if(!crossfitDays.includes(weekday)&&crossfitDays.some(other=>Math.min(Math.abs(other-weekday),7-Math.abs(other-weekday))===1))penalty+=3;
      }
      for(let position=0;position<ordered.length;position++){
        const current=ordered[position];
        const next=position===ordered.length-1?ordered[0]+7:ordered[position+1];
        const dayGap=next-current;
        if(dayGap===1)penalty+=20;
        if(dayGap===2)penalty+=0;
        if(dayGap===3)penalty+=1;
        if(dayGap>=4)penalty+=(dayGap-3)*3;
      }
      if(ordered.includes(1)&&ordered.includes(3)&&ordered.includes(5))penalty-=1;
      return {days:ordered,penalty};
    }).sort((first,second)=>first.penalty-second.penalty || first.days.join("").localeCompare(second.days.join("")));
    return ranked[0]?.days||[];
  }
  function lastBandState(exercise,upcomingWeek){
    const threshold=getApplication().settings.bandOverrideWeek||0;
    const range=strengthRanges[exercise];
    const state={code:bandSelection(exercise),reps:range.minimum,streak:0,reason:"Стартовая нагрузка"};
    for(const previous of getApplication().plans){
      if(previous.index>=upcomingWeek||previous.index<threshold)continue;
      for(const entry of previous.days){
        const resistanceTask=entry.tasks?.find(task=>task.exercise===exercise&&task.strengthBand);
        if(!resistanceTask)continue;
        const session=getWeekLog(previous.index,entry.index);
        if(!session?.saved||!session.checks?.[resistanceTask.taskId]){
          state.streak=0;state.reason="Закрепляем нагрузку после пропуска";continue;
        }
        const observed=Number(session.actual?.[resistanceTask.taskId])||0;
        const effort=Number(session.taskExertions?.[resistanceTask.taskId]||session.exertion||8);
        const attained=observed>=resistanceTask.target;
        const pain=Boolean(session.pain);
        state.code=normalizeBand(resistanceTask.bandCode);
        state.reps=resistanceTask.reps;
        if(pain||effort>=9||observed<resistanceTask.target*.85){
          if(pain||effort>=9){state.code=bandWithRank(Math.max(0,bandRank(state.code)-1));state.reps=range.minimum;state.reason=pain?"Боль: более лёгкая резинка и осторожность":"RPE 9–10: сопротивление снижено";}
          else if(state.reps<=range.minimum){state.code=bandWithRank(Math.max(0,bandRank(state.code)-1));state.reason="Сильный недобор на нижней границе: уменьшено сопротивление";}
          else{state.reps=Math.max(range.minimum,state.reps-1);state.reason="Недобор: повторения снижены";}
          state.streak=0;continue;
        }
        if(!attained||effort===8){state.streak=0;state.reason="Закрепляем текущую нагрузку";continue;}
        if(effort<=7&&state.reps<range.maximum){
          state.reps++;state.streak=0;state.reason="Подходы выполнены легко: +1 повтор на подход";continue;
        }
        if(effort<=7&&state.reps>=range.maximum){
          state.streak++;
          if(state.streak>=2&&bandRank(state.code)<4){state.code=bandWithRank(bandRank(state.code)+1);state.reps=range.minimum;state.streak=0;state.reason="Два успешных выхода на верх диапазона: резинка усилена";}
          else state.reason="Удерживаем верх диапазона, чтобы подтвердить готовность";
        }
      }
    }
    return state;
  }
  function generateWeek(index,adjustment=1,rationale="Стартовая нагрузка",maxima=currentMaxima(index),safety={pain:false}){
    const cycleWeek=index%16;
    const testWeek=cycleWeek===7||cycleWeek===15;
    const deloadWeek=cycleWeek===3||cycleWeek===11;
    const startDate=addDays(getApplication().settings.startDate,index*7);
    const days=makeChronologicalDays(startDate).map(entry=>({...entry,tasks:[],role:null,crossfit:false,kind:"recovery"}));
    const crossfitDays=selectedCrossfitDays();
    const crossfitCount=crossfitDays.length;
    const crossfitFactor=crossfitCount>=5?.6:crossfitCount===4?.7:crossfitCount===3?.8:crossfitCount===2?.9:1;
    for(const entry of days){
      entry.crossfit=crossfitDays.includes(entry.index);
      entry.kind=entry.crossfit?"crossfit":(entry.index===6||entry.index===2?"rest":"recovery");
    }
    const roles=testWeek?["testPulls","testPushes","testSquats"]:crossfitCount>=4?["strength","long"]:["strength","density","long"];
    const selected=chooseTrainingSlots(startDate,crossfitDays,roles.length);
    for(let position=0;position<roles.length;position++){
      const entry=getWeekdayEntry(days,selected[position]);
      entry.role=roles[position];entry.kind="training";
    }
    const maximum=exercise=>Math.max(1,Number(maxima[exercise])||1);
    const volume=(exercise,ratio,limit=999)=>roundTarget(Math.min(limit,maximum(exercise)*ratio*adjustment*crossfitFactor));
    const strengthDay=days.find(entry=>entry.role==="strength");
    const densityDay=days.find(entry=>entry.role==="density");
    const longDay=days.find(entry=>entry.role==="long");
    if(testWeek){
      for(const entry of days.filter(item=>item.role?.startsWith("test"))){
        const exercise=entry.role==="testPulls"?"pulls":entry.role==="testPushes"?"pushes":"squats";
        entry.tasks=[makeTask(`test_${exercise}`,exercise,1,0,"После разминки — один технически правильный максимум подряд. Замени аналогичную нагрузку CrossFit.",{test:true,tag:"Контроль"})];
      }
    }else if(deloadWeek){
      for(const entry of days.filter(item=>item.role)){
        if(entry.role==="strength")entry.tasks=exerciseKeys.map(exercise=>makeTask(`light_${exercise}`,exercise,2,volume(exercise,.15,25),"Без резинки, без отказа. Целевой RPE 5–6.",{tag:"Восстановление"}));
        if(entry.role==="density")entry.tasks=exerciseKeys.map(exercise=>makeTask(`light_${exercise}`,exercise,3,volume(exercise,.12,20),"Лёгкие подходы, полный контроль техники.",{tag:"Восстановление"}));
        if(entry.role==="long")entry.tasks=exerciseKeys.map(exercise=>makeTask(`easy_${exercise}`,exercise,1,volume(exercise,.35,100),"Один облегчённый подход, RPE 5–6.",{tag:"Восстановление"}));
      }
    }else{
      const strictMaximum=getApplication().settings.technique==="strict"?maximum("pulls"):Math.max(0,Number(getApplication().strictPulls)||0);
      const strictReps=strictMaximum>0?clamp(Math.floor(strictMaximum*.45*crossfitFactor),1,5):1;
      const strengthPull=makeTask("strength_strict","pulls",3,strictReps,strictMaximum?"Строгая техника. RPE 7–8, 2–3 повтора в запасе; отдых 2–3 минуты.":"Если строгие пока не получаются — используй контролируемую ассистированную версию; без отказа.",{tag:"Строгие · сила"});
      const strengthTasks=[strengthPull];
      for(const exercise of ["pushes","squats"]){
        if(getApplication().settings.bandsEnabled!==false&&!safety.pain){
          const progress=lastBandState(exercise,index);
          const previousPlan=getApplication().plans[index-1];
          if(previousPlan&&adjustment<previousPlan.adjustment){
            const previousTask=previousPlan.days.flatMap(entry=>entry.tasks||[]).find(task=>task.exercise===exercise&&task.strengthBand);
            if(previousTask&&(progress.reps>previousTask.reps||bandRank(progress.code)>bandRank(previousTask.bandCode))){
              progress.code=previousTask.bandCode;
              progress.reps=previousTask.reps;
              progress.reason="Накопилась усталость: повышение силы резинки отложено";
            }
          }
          const amount=progress.reps;
          const label=bandName(exercise,progress.code);
          const bandDescription=exercise==="pushes"?"Лента на верхней части спины и под ладонями. Не на шее.":"Лента под стопами и на верхней части плеч. Не на шее.";
          strengthTasks.push(makeTask(`strength_${exercise}`,exercise,3,amount,`${bandDescription} RPE 7–8, отдых 2–3 минуты. ${progress.reason}.`,{tag:label,bandCode:progress.code,strengthBand:true,targetRPE:7,rangeMax:strengthRanges[exercise].maximum}));
        }else{
          const amount=volume(exercise,.16,exercise==="pushes"?35:55);
          strengthTasks.push(makeTask(`strength_${exercise}`,exercise,2,amount,safety.pain?"Отмечена боль: не выполняй провоцирующее движение; нагрузка временно без резинки.":"Без резинки, контролируй паузу и амплитуду. RPE 7–8.",{tag:"Собственный вес"}));
        }
      }
      if(strengthDay){strengthDay.tasks=strengthTasks;}
      if(densityDay){densityDay.tasks=[
        makeTask("density_pulls","pulls",4,volume("pulls",.18,24),"Субмаксимальная работа. Перерыв 2–3 минуты.",{tag:"Техника"}),
        makeTask("density_pushes","pushes",8,volume("pushes",.1,25),"EMOM 8 минут, остальная часть минуты — отдых. RPE около 7.",{tag:"EMOM"}),
        makeTask("density_squats","squats",8,volume("squats",.085,35),"EMOM 8 минут, остаток каждой минуты — отдых.",{tag:"EMOM"})
      ];}
      if(longDay){
        const ratio=weekIntensity[cycleWeek];
        longDay.tasks=exerciseKeys.map(exercise=>makeTask(`long_${exercise}`,exercise,1,roundTarget(maximum(exercise)*Math.min(.85,ratio*adjustment*crossfitFactor)),"Один непрерывный подход с запасом. Между упражнениями 8–10 минут. Без резинок.",{tag:"Длинный подход"}));
      }
    }
    return {index,weekNumber:index+1,startDate,maxima:{...maxima},adjustment,rationale,testWeek,deloadWeek,days,crossfitDays:[...crossfitDays],crossfitFactor};
  }
  function getWeekLog(weekIndex,dayIndex){return getApplication().logs[`${weekIndex}-${dayIndex}`]||null;}
  function summaryForWeek(weekIndex){
    const plan=getApplication().plans[weekIndex];
    const trainingDays=plan.days.filter(entry=>Array.isArray(entry.tasks)&&entry.tasks.length>0);
    const savedSessions=trainingDays.map(entry=>getWeekLog(weekIndex,entry.index));
    const finished=savedSessions.filter(entry=>entry?.saved&&Object.entries(entry.checks||{}).some(([taskId,checked])=>checked&&entry.taskFeedback?.[taskId]?.dayPrescription?.phase!=="pause")).length;
    const allSessions=plan.days.map(entry=>getWeekLog(weekIndex,entry.index));
    const sessionsWithPain=allSessions.filter(entry=>entry?.pain||entry?.crossfit?.pain||Object.values(entry?.taskFeedback??{}).some(feedback=>feedback.pain)||Object.values(entry?.crossfit?.movements??{}).some(movement=>movement.pain)).length;
    let expectedTotal=0,observedTotal=0,checkedCount=0,taskCount=0,adjustedCount=0,pausedCount=0;
    for(const entry of trainingDays){
      const session=getWeekLog(weekIndex,entry.index);
      for(const task of entry.tasks){
        if(task.test){
          if(plan.adaptation?.revision===22){
            taskCount++;
            if(session?.saved&&session.checks?.[task.taskId])checkedCount++;
          }
          continue;
        }
        taskCount++;
        const prescription=session?.saved&&session.checks?.[task.taskId]?session.taskFeedback?.[task.taskId]?.dayPrescription:undefined;
        const target=prescription?prescription.setTargets.reduce((total,amount)=>total+amount,0):task.target;
        expectedTotal+=target;
        if(prescription?.phase==="pause"){pausedCount++;continue;}
        if(prescription?.reason==="reduced")adjustedCount++;
        if(session?.saved&&session.checks?.[task.taskId]){
          observedTotal+=Math.min(target*1.5,Number(session.actual?.[task.taskId])||0);
          checkedCount++;
        }
      }
    }
    const efforts=allSessions.filter(entry=>entry?.saved&&Number.isInteger(entry.exertion)).map(entry=>entry.exertion);
    const averageExertion=efforts.length?efforts.reduce((total,number)=>total+number,0)/efforts.length:0;
    const extras=plan.days.flatMap(entry=>getApplication().customSessions?.[`${weekIndex}-${entry.index}`]||[]);
    const demandingExtras=extras.filter(entry=>entry.exertion>=8).length;
    const severeExtras=extras.filter(entry=>entry.exertion>=9).length;
    const highCrossfitDays=plan.days.filter(entry=>entry.kind==="crossfit"&&(getWeekLog(weekIndex,entry.index)?.exertion||0)>=9).length;
    const extraReps=extras.reduce((total,entry)=>total+entry.sets*entry.reps,0);
    const extraVolumeRatio=expectedTotal?extraReps/expectedTotal:extraReps?1:0;
    const extraPain=extras.filter(entry=>entry.pain).length;
    return {finished,highCrossfitDays,extraVolumeRatio,required:trainingDays.length,completion:trainingDays.length?finished/trainingDays.length:0,sessionsWithPain:sessionsWithPain+extraPain,taskCount,checkedCount,...(plan.engine?{adjustedCount,pausedCount}:{}),volumeRatio:expectedTotal?observedTotal/expectedTotal:1,averageExertion,extraCount:extras.length,demandingExtras,severeExtras};
  }
  function estimateNextAdjustment(lastPlan,lastSummary){
    const previousFactor=Number(lastPlan.adjustment)||1;
    let multiplier=1,rationale="Нагрузка закреплена: качество важнее постоянного увеличения.";
    if(lastSummary.sessionsWithPain){multiplier=.8;rationale="Отмечена боль: план снижен на 20%. Не продолжай болезненные движения.";}
    else if(lastSummary.finished<lastSummary.required){multiplier=.9;rationale="Есть пропущенные профильные тренировки: объём снижен на 10%.";}
    else if(lastSummary.severeExtras||lastSummary.demandingExtras>=2||lastSummary.highCrossfitDays>=2||lastSummary.extraVolumeRatio>=.3){multiplier=.9;rationale="Высокая нагрузка в дополнительные дни: снизили объём на 10%.";}
    else if(lastSummary.volumeRatio<.8||lastSummary.averageExertion>=9){multiplier=.9;rationale="Высокий RPE или недобор: рабочий объём снижен на 10%.";}
    else if(lastSummary.highCrossfitDays||lastSummary.extraVolumeRatio>=.15){multiplier=.95;rationale="Тяжёлый CrossFit или дополнительный объём: нагрузка снижена на 5%.";}
    else if(lastSummary.demandingExtras){multiplier=1;rationale="Была дополнительная тяжёлая работа: сохраняем объём без повышения.";}
    else if(lastPlan.testWeek||lastPlan.deloadWeek){multiplier=1;rationale="Контрольная или разгрузочная неделя: коэффициент сохранён.";}
    else if(lastSummary.extraCount>=3){multiplier=.97;rationale="Было несколько дополнительных занятий: без автоматического повышения.";}
    else if(lastSummary.volumeRatio>=.98&&lastSummary.averageExertion>0&&lastSummary.averageExertion<=7.5){multiplier=1.05;rationale="План выполнен при умеренном RPE: базовый объём +5%. Резинки корректируются отдельно.";}
    else if(lastSummary.volumeRatio<.98){multiplier=.97;rationale="Повторы выполнены частично: небольшое снижение для закрепления техники.";}
    return {adjustment:clamp(Number((previousFactor*multiplier).toFixed(3)),.65,1.18),rationale};
  }
  function weekTypeLabel(plan){return plan.rationale===missedWeekRationale?"Календарный пропуск":plan.testWeek?"Контрольные максимумы":plan.deloadWeek?"Облегчённая неделя":"Рабочая неделя";}

  function roundTarget(value){return Math.max(1,Math.floor(value));}
  return {bandSelection, bandName, selectedCrossfitDays, currentMaxima, maximumHistory, generateWeek, getWeekLog, summaryForWeek, estimateNextAdjustment, weekTypeLabel};
}
