import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const {vehicleInfo}=await import('../backend-build/arrivals.js');

const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
function fixture(fetcher) {
 const calls=[],markers={};
 const context=vm.createContext({console,Date,Number,encodeURIComponent,
  vehicleMarkers:markers,selectionEpoch:0,sessionPaused:false,
  vehicleFocusRequest:0,pendingVehicleFocus:null,
  hideArrivalsPanel(){},getApiUrl:p=>p,
  map:{getZoom:()=>14,setView:(point,zoom,options)=>calls.push({point,zoom,options})},
  livePolling:{invalidate:()=>calls.push('poll')},fetch:fetcher});
 const start=source.indexOf('function cancelVehicleFocus(')>=0?source.indexOf('function cancelVehicleFocus('):source.indexOf('function focusOnVehicle(');
 vm.runInContext(source.slice(start,source.indexOf('const savedPanel',start)),context);
 return {context,calls,markers};
}
const position=()=>{
 const now=Date.now()/1000;
 const snapshot={feeds:{positions:{raw:{entity:[{id:'VU-599',vehicle:{position:{latitude:-27.41,longitude:153.06},timestamp:now}}]},feedTimestamp:now,lastSuccessfulCheck:now}}};
 const data=vehicleInfo({prepare:()=>({get:()=>undefined})},snapshot,'VU-599',now);
 return {ok:true,json:async()=>data};
};

test('arrival selection locates an off-screen vehicle and selects it after the viewport poll',async()=>{
 const requests=[];const {context,calls,markers}=fixture(async url=>{requests.push(url);return position();});
 await context.focusOnVehicle('VU-599');
 assert.equal(requests[0],'/vehicle-info?vehicleId=VU-599');
 assert.equal(calls[0].point[0],-27.41);
 assert.equal(calls[0].options.animate,false);
 assert.equal(calls[1],'poll');
 let clicked=0;markers['VU-599']={fire:()=>clicked++};
 context.completeVehicleFocus();context.completeVehicleFocus();
 assert.equal(clicked,1);
});

test('an existing vehicle is selected immediately without another lookup',async()=>{
 const {context,calls,markers}=fixture(()=>{throw Error('unexpected lookup');});let clicked=0;
 markers.existing={getLatLng:()=>[1,2],fire:()=>clicked++};
 await context.focusOnVehicle('existing');
 assert.equal(clicked,1);assert.equal(calls.length,1);
});

test('a late lookup cannot override a newer arrival click or a changed stop selection',async()=>{
 const resolvers=[];const {context,calls}=fixture(()=>new Promise(resolve=>resolvers.push(resolve)));
 const first=context.focusOnVehicle('first'),second=context.focusOnVehicle('second');
 resolvers[0](position());await first;assert.equal(calls.length,0);
 context.selectionEpoch++;
 resolvers[1](position());await second;assert.equal(calls.length,0);
});

test('stale or invalid positions never move the map',async()=>{
 for(const changes of [{timestamp:Date.now()/1000-201},{position:{latitude:null,longitude:153}},{position:{latitude:100,longitude:153}}]) {
  const {context,calls}=fixture(async()=>{const response=position();const data=await response.json();Object.assign(data.vehicle,changes);return {ok:true,json:async()=>data};});
  await context.focusOnVehicle('bad');assert.equal(calls.length,0);
 }
});

test('processing the viewport response completes a pending arrival selection',()=>{
 let completed=0;
 const context=vm.createContext({window:{},showAllMap:false,vehicleMarkers:{},startupPositionFeed:null,
  startupTiming:{vehicles(){}},
  announcer:{invalidate(){}},completeVehicleFocus:()=>completed++});
 const start=source.indexOf('function processVehicleData(');
 vm.runInContext(source.slice(start,source.indexOf('function startSSE(',start)),context);
 context.processVehicleData({vehicle_positions:[]},{});
 assert.equal(completed,1);
});

test('startup map renders independently and survives an older arrivals response', async () => {
 const now = Math.floor(Date.now()/1000);
 const early = [{id:'vehicle', lat:1, lon:2}];
 const positions = timestamp => ({status:'fresh', feedTimestamp:timestamp, lastSuccessfulCheck:now});
 const rendered = [], arrivals = [];
 const context = vm.createContext({
  window:{transitStartupPositions:Promise.resolve({positions:early, freshness:positions(now)})},
  showAllMap:true, fullMapReceived:false, startupPositionFeed:null, isResetting:false, sessionPaused:false,
  vehicleMarkers:{}, map:{}, TransitMapView:{startupPositions:(_,rows)=>rows}, markStartup(){},
  startupTiming:{scheduled(){},predicted(){}},
  announcer:{invalidate(){}}, completeVehicleFocus(){},
  renderArrivalTable:rows=>arrivals.push(rows), renderVehiclePositions:rows=>rendered.push(rows)
 });
 vm.runInContext(source.slice(source.indexOf('function processVehicleData('),source.indexOf('function renderVehiclePositions(')),context);
 await context.showStartupPositions();
 const next = {next_five_arrivals:[{route:'42'}], vehicle_positions:[{id:'vehicle', lat:3, lon:4}]};
 context.processVehicleData(next,{feeds:{positions:positions(now-10)}});
 assert.deepEqual(rendered,[early]);
 assert.deepEqual(arrivals,[next.next_five_arrivals]);
 context.processVehicleData(next,{feeds:{positions:positions(now)}});
 await context.showStartupPositions();
 assert.deepEqual(rendered,[early,next.vehicle_positions]);
});

test('scheduled arrival clicks show notice without hiding panel or fetching vehicle-info', async () => {
 let hidden=0, notices=[];
 const context=vm.createContext({console,Date,Number,encodeURIComponent,
  vehicleMarkers:{},selectionEpoch:0,sessionPaused:false,
  vehicleFocusRequest:0,pendingVehicleFocus:null,
  hideArrivalsPanel(){hidden++;},
  showMapNotice(msg){notices.push(msg);},
  getApiUrl:p=>p,
  map:{getZoom:()=>14,setView(){throw new Error('unexpected move');}},
  livePolling:{invalidate(){}},
  fetch(){throw new Error('unexpected lookup');}});
 const start=source.indexOf('function cancelVehicleFocus(');
 vm.runInContext(source.slice(start,source.indexOf('const savedPanel',start)),context);
 await context.focusOnVehicle('sched_trip1_20261228');
 assert.equal(hidden,0);
 assert.equal(notices.length,1);
 assert.match(notices[0],/Scheduled trip/);
});

test('focusOnVehicle falls back to feedTimestamp when entity timestamp is omitted', async () => {
 const now=Date.now()/1000;
 const {context,calls}=fixture(async()=>({
  ok:true,
  json:async()=>({
   status:'ok',
   vehicle:{position:{latitude:-27.47,longitude:153.02}},
   freshness:{positions:{status:'fresh',feedTimestamp:now}}
  })
 }));
 await context.focusOnVehicle('VU-no-ts');
 assert.equal(calls[0].point[0],-27.47);
 assert.equal(calls[1],'poll');
});
