import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('arrivals header stays quiet at startup and shows reconnecting after data arrives',()=>{
 const src=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const label={closest:()=>null};
 const document={getElementById:id=>id==='forecast-label'?label:null};
 const render=vm.runInNewContext(src.slice(src.indexOf('function updateForecastStatus('),src.indexOf('function processVehicleData('))+';updateForecastStatus',{document});
 const fresh={feeds:{trips:{status:'fresh'}}};
 const data={next_five_arrivals:[{prediction_type:'scheduled',route:'590*'}], forecast_health:'healthy'};
 render(false,undefined,null);
 assert.equal(label.textContent,'Waiting for arrivals');
 render(true,fresh,data);
 assert.equal(label.textContent,'Timetable');
 data.forecast_health='mismatch';
 render(true,fresh,data);
 assert.equal(label.textContent,'Timetable');
 data.next_five_arrivals[0].prediction_type='predicted';
 render(true,fresh,data);
 assert.equal(label.textContent,'Live forecasts');
 render(false,undefined,data);
 assert.equal(label.textContent,'Reconnecting');
 render(true,{feeds:{trips:{status:'stale'}}},{...data,next_five_arrivals:[{prediction_type:'scheduled'}]});
 assert.equal(label.textContent,'Timetable');
 render(true,fresh,{next_five_arrivals:[]});
 assert.equal(label.textContent,'No upcoming arrivals');
 render(true,fresh,null);
 assert.equal(label.textContent,'Waiting for arrivals');
});

test('relative arrival times handle 12 to 16 hour horizons, epochs and countdown refreshes',()=>{
 const ui=readFileSync(new URL('../ui-handlers.js',import.meta.url),'utf8');
 const helpers=ui.slice(ui.indexOf('function arrivalDiffSeconds('), ui.indexOf('// --- Table Rendering ---'));
 const rows=[];
 const makeRow=(epoch,secs)=>{
  const pill={textContent:'',className:''};
  return {
   pill,
   querySelector:s=>s==='.time-pill'?pill:null,
   getAttribute:k=>k==='data-predicted-epoch'?String(epoch):k==='data-predicted-seconds'?String(secs):null
  };
 };
 const row=makeRow(1700000300,300); rows.push(row);
 const ctx=vm.createContext({
  Date, Math, Number,
  document:{querySelectorAll:()=>rows}
 });
 vm.runInContext(helpers,ctx);
 const nowMs=1700000000*1000;
 // 14 hours away must never wrap to Due / urgent
 assert.equal(ctx.secondsToRelative(null, 1700000000 + 14*3600, nowMs), '14h');
 assert.equal(ctx.getTimePillClass(null, 1700000000 + 14*3600, nowMs), 'time-pill time-pill--later');
 // 5 minutes away via epoch
 assert.equal(ctx.secondsToRelative(null, 1700000300, nowMs), '5 min');
 assert.equal(ctx.getTimePillClass(null, 1700000300, nowMs), 'time-pill time-pill--soon');
 // Countdown ticks down to urgent without requiring a table re-render
 ctx.refreshArrivalCountdowns((1700000300 - 90)*1000);
 assert.equal(row.pill.textContent, '2 min');
 assert.equal(row.pill.className, 'time-pill time-pill--urgent');
});

test('empty arrivals message stays visible when stops are selected and hidden when none selected',()=>{
 const ui=readFileSync(new URL('../ui-handlers.js',import.meta.url),'utf8');
 const fn=ui.slice(ui.indexOf('function renderArrivalTable('), ui.indexOf('function wireArrivalRowInteractions('));
 const escape=ui.slice(ui.indexOf('function escapeHtml('), ui.indexOf('function escapeHtmlAttr('));
 const section={style:{display:'none'}};
 const container={innerHTML:''};
 const noStops={style:{display:'none'}};
 const panel={classList:{toggle(){}}};
 const ctx=vm.createContext({
  document:{getElementById:id=>({'arrivals-container':container,'arrivals-section':section,'no-stops-message':noStops,'bottom-panel-container':panel})[id]}
 });
 vm.runInContext(escape+'\n'+fn,ctx);
 ctx.renderArrivalTable([],'arrivals-container','arrivals-header','No upcoming arrivals in the next 16 hours.');
 assert.equal(section.style.display,'block');
 assert.match(container.innerHTML,/No upcoming arrivals/);
 noStops.style.display='flex';
 ctx.renderArrivalTable([],'arrivals-container','arrivals-header');
 assert.equal(section.style.display,'none');
});
