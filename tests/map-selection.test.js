import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('a map tap away from stops keeps displayed arrivals while checking', async () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const invalidate=source.slice(source.indexOf('function invalidateSelection('), source.indexOf('function queueSelection('));
 const select=source.slice(source.indexOf('function selectAt('), source.indexOf('function handleMapClick('));
 let finish; const response=new Promise(resolve=>finish=resolve); let clears=0, work;
 const context=vm.createContext({window:{_lastArrivalsData:{}}, cancelVehicleFocus(){}, announcer:{invalidate(){}}, renderArrivalTable(){clears++}, livePolling:{invalidate(){}}, updateSaveButton(){}, queueSelection(fn){work=fn()}, fetch:()=>response, getApiUrl:x=>x, sessionId:'s', map:{getZoom:()=>15}, requestSelectionSync(){}, console});
 vm.runInContext('var selectionEpoch=0, selectionDirty=false;\n'+invalidate+'\n'+select,context);
 context.selectAt({latlng:{lat:1,lng:2}},false);
 assert.equal(clears,0);
 finish({ok:true,json:async()=>({status:'none'})}); await work;
 assert.equal(clears,0);
});

test('tapping zoomed out or away from stops does not sync, invalidate polling, or leave selection dirty', async () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const invalidate=source.slice(source.indexOf('function invalidateSelection('), source.indexOf('function queueSelection('));
 const select=source.slice(source.indexOf('function selectAt('), source.indexOf('function handleMapClick('));
 let fetched=0, syncs=0, invalidations=0, notices=[], work, zoom=14;
 const context=vm.createContext({window:{_lastArrivalsData:{}}, cancelVehicleFocus(){}, announcer:{invalidate(){}}, renderArrivalTable(){}, livePolling:{invalidate(){invalidations++;}}, updateSaveButton(){}, showMapNotice(m){notices.push(m);}, queueSelection(fn){work=fn();}, fetch:async()=>{fetched++; return {ok:true,json:async()=>({status:'none'})};}, getApiUrl:x=>x, sessionId:'s', map:{getZoom:()=>zoom}, requestSelectionSync(){syncs++;}, console});
 vm.runInContext('var selectionEpoch=0, selectionResetEpoch=0, selectionDirty=false, isResetting=false;\n'+invalidate+'\n'+select,context);
 context.selectAt({latlng:{lat:1,lng:2}},false);
 assert.equal(fetched,0);
 assert.equal(context.selectionDirty,false);
 assert.equal(notices.length,1);
 zoom=16;
 context.selectAt({latlng:{lat:1,lng:2}},false);
 await work;
 assert.equal(fetched,1);
 assert.equal(syncs,0);
 assert.equal(context.selectionDirty,false);
 assert.equal(invalidations,0);
 assert.equal(notices.length,1);
});

test('rapid sequential stop taps both succeed without dropping the first stop', async () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const invalidate=source.slice(source.indexOf('function invalidateSelection('), source.indexOf('function queueSelection('));
 const queue=source.slice(source.indexOf('function queueSelection('), source.indexOf('function recordSessionSynced('));
 const select=source.slice(source.indexOf('function selectAt('), source.indexOf('function handleMapClick('));
 const added=[]; let syncs=0;
 const stops=[{status:'ok',stop_id:'s1',stop_name:'Stop 1',lat:-27.47,lon:153.02},{status:'ok',stop_id:'s2',stop_name:'Stop 2',lat:-27.48,lon:153.03}];
 let idx=0;
 const context=vm.createContext({
  Object, Promise, console,
  window:{_lastArrivalsData:{}},
  selectedStopMarkers:{}, selectedStopData:{},
  addSelectedStopMarker(s){added.push(s.stop_id); context.selectedStopMarkers[s.stop_id]={}; context.selectedStopData[s.stop_id]=s;},
  cancelVehicleFocus(){}, announcer:{invalidate(){}}, renderArrivalTable(){}, livePolling:{invalidate(){}}, updateSaveButton(){},
  saveStateToLocalStorage(){}, renderStopsList(){}, requestSelectionSync(){syncs++;},
  document:{getElementById:()=>({style:{}})},
  fetch:async()=>{const d=stops[idx++]; return {ok:true,json:async()=>d};},
  getApiUrl:x=>x, sessionId:'s', map:{getZoom:()=>16, removeLayer(){}}
 });
 vm.runInContext('var selectionTail=Promise.resolve(), selectionEpoch=0, selectionResetEpoch=0, selectionDirty=false, isResetting=false;\n'+invalidate+'\n'+queue+'\n'+select,context);
 context.selectAt({latlng:{lat:-27.47,lng:153.02}},false);
 context.selectAt({latlng:{lat:-27.48,lng:153.03}},false);
 await context.selectionTail;
 assert.deepEqual(added,['s1','s2']);
 assert.equal(syncs,2);
});

test('mobile long-press suppresses post-touchend click and cancels on multi-touch', () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const handlers=source.slice(source.indexOf('function handleMapClick('), source.indexOf('// --- Live arrivals'));
 const listeners={}; const timers=new Map(); let nextId=1, now=1000;
 const calls=[];
 const container={
  addEventListener(type,fn){listeners[type]=fn;},
  getBoundingClientRect:()=>({left:0,top:0})
 };
 const context=vm.createContext({
  Date:{now:()=>now}, Math, navigator:{},
  L:{point:(x,y)=>({x,y})},
  map:{getContainer:()=>container, containerPointToLatLng:p=>({lat:p.y,lng:p.x})},
  selectAt:(e,exclusive)=>calls.push({e,exclusive}),
  setTimeout:(fn,ms)=>{const id=nextId++; timers.set(id,{fn,at:now+ms}); return id;},
  clearTimeout:(id)=>{timers.delete(id);}
 });
 vm.runInContext('let _clickTimer = null;\nlet _suppressNextMapClickUntil = 0;\n'+handlers+'\ninitMapLongPress();',context);
 const runDue=()=>{for(const [id,t] of [...timers.entries()]) if(t.at<=now){timers.delete(id);t.fn();}};

 // Complete a long-press, lift finger later, then receive synthetic click
 listeners.touchstart({touches:[{clientX:10,clientY:20}],target:container});
 now=1600; runDue();
 assert.equal(calls.length,1); assert.equal(calls[0].exclusive,true);
 now=2100; listeners.touchend({});
 now=2130; context.handleMapClick({latlng:{lat:20,lng:10}});
 now=2500; runDue();
 assert.equal(calls.length,1);

 // Multi-touch pinch cancels pending long-press
 listeners.touchstart({touches:[{clientX:10,clientY:20}],target:container});
 now=100+2500;
 listeners.touchstart({touches:[{clientX:10,clientY:20},{clientX:30,clientY:40}],target:container});
 now+=1000; runDue();
 assert.equal(calls.length,1);
});

test('tapping map to dismiss open overlays does not trigger stop selection', () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const handleClick=source.slice(source.indexOf('function handleMapClick('), source.indexOf('function handleMapDblClick('));
 let selected=0, dismissed=0;
 const context=vm.createContext({
  Date,
  dismissMapOverlays(){dismissed++; return true;},
  selectAt(){selected++;},
  setTimeout(fn){fn(); return 1;},
  clearTimeout(){}
 });
 vm.runInContext('var _clickTimer = null, _suppressNextMapClickUntil = 0;\n'+handleClick,context);
 context.handleMapClick({latlng:{lat:-27.47,lng:153.02}});
 assert.equal(dismissed,1);
 assert.equal(selected,0);
});

test('stale stop-info response does not reopen a closed stop card', async () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const fn=source.slice(source.indexOf('let stopInfoRequest = 0;'), source.indexOf('function addSelectedStopMarker('));
 let finish, shown=[];
 let visible=true, currentStop='s1';
 const context=vm.createContext({
  console, encodeURIComponent,
  window:{_lastArrivalsData:null},
  sessionId:'sess', initialLocationSet:false,
  map:{setView(){}},
  document:{getElementById:()=>null},
  findNextArrivalForStop:()=>null,
  showStopInfoBox:data=>shown.push(data),
  isMobileVehicleInfoBoxVisible:()=>visible,
  getSelectedStopId:()=>currentStop,
  getApiUrl:p=>p,
  fetch:()=>new Promise(resolve=>{finish=resolve;})
 });
 vm.runInContext(fn,context);
 const pending=context.handleStopClick('s1','Stop 1',-27.47,153.02,false);
 assert.equal(shown.length,1);
 visible=false; currentStop=null;
 finish({json:async()=>({status:'ok',stop_id:'s1',stop_name:'Stop 1',routes:['66']})});
 await pending;
 assert.equal(shown.length,1);
});

test('complete reset sends stops array, removes only TransitView storage keys, and stops polling', async () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const fn=source.slice(source.indexOf('async function performCompleteReset('), source.indexOf('// Modal button listeners'));
 let stopped=0, posted=null, replaced=null, cleared=0;
 const makeStorage=(initial)=>{
  const map=new Map(Object.entries(initial));
  return {
   get length(){return map.size;},
   key(i){return [...map.keys()][i]??null;},
   removeItem(k){map.delete(k);},
   clear(){cleared++; map.clear();},
   keys:()=>[...map.keys()]
  };
 };
 const local=makeStorage({
  translink_tracker_session_id:'sess1',
  translink_tracker_state:'{}',
  translink_show_all_on_map:'true',
  translink_saved_stop_lists:'[]',
  translink_legacy_key:'1',
  other_app_pref:'keep'
 });
 const session=makeStorage({
  translink_tracker_region_dismissed:'true',
  other_session_key:'keep'
 });
 const context=vm.createContext({
  console, Date, Object, JSON,
  isResetting:false, sessionId:'sess1',
  livePolling:{stop(){stopped++;}},
  selectedStopMarkers:{}, selectedStopData:{}, vehicleMarkers:{},
  routeLayer:{clearLayers(){}}, map:{hasLayer:()=>false,removeLayer(){}},
  getApiUrl:p=>p,
  fetch:async(url,init)=>{posted={url,body:JSON.parse(init.body)}; return {ok:true};},
  localStorage:local, sessionStorage:session,
  window:{location:{origin:'https://example.com',pathname:'/btv/',replace(u){replaced=u;}}}
 });
 vm.runInContext(fn,context);
 await context.performCompleteReset();
 assert.equal(stopped,1);
 assert.equal(cleared,0);
 assert.deepEqual(local.keys(),['other_app_pref']);
 assert.deepEqual(session.keys(),['other_session_key']);
 assert.equal(posted.url,'/sync-stops');
 assert.deepEqual(posted.body,{sessionId:'sess1',stops:[]});
 assert.match(replaced,/https:\/\/example\.com\/btv\/\?reset=/);
});

test('api-config derives localhost backend or subpath /api without hardcoding AWS origin', () => {
 const configSource=readFileSync(new URL('../api-config.js',import.meta.url),'utf8');
 assert.doesNotMatch(configSource,/\.on\.aws/);
 const run=(hostname,basePath)=>{
  const ctx=vm.createContext({window:{location:{hostname}}, BASE_PATH:basePath});
  vm.runInContext(configSource,ctx);
  return ctx.window.TRANSIT_API_ORIGIN;
 };
 assert.equal(run('example.com','/btv'),'/btv/api');
 assert.equal(run('example.com',''),'/api');
 assert.equal(run('localhost',''),'http://127.0.0.1:5001');
 assert.equal(run('127.0.0.1',''),'http://127.0.0.1:5001');
});

test('UI status mapping matches GTFS-RT VehicleStopStatus enum and BASE_PATH ignores index.html', () => {
 const ui=readFileSync(new URL('../ui-handlers.js',import.meta.url),'utf8');
 const fn=ui.slice(ui.indexOf('function buildLiveFeedSectionHtml('), ui.indexOf('function buildCsvSectionHtml('));
 const escape=ui.slice(ui.indexOf('function escapeHtml('), ui.indexOf('function escapeHtmlAttr('));
 const ctx=vm.createContext({Set,String,Number,Math,Date});
 vm.runInContext(escape+'\n'+fn,ctx);
 assert.match(ctx.buildLiveFeedSectionHtml({current_status_vp:0}),/INCOMING_AT/);
 assert.match(ctx.buildLiveFeedSectionHtml({current_status_vp:2}),/IN_TRANSIT_TO/);
 const nanHtml=ctx.buildLiveFeedSectionHtml({bearing_vp:'NaN',speed_vp:'Infinity',odometer_vp:'bad',latitude_vp:-27.47,longitude_vp:'NaN'});
 assert.match(nanHtml,/NaN/);
 assert.match(nanHtml,/Infinity/);

 const startup=readFileSync(new URL('../startup.js',import.meta.url),'utf8');
 const calcBase=pathname=>{
  const snippet=startup.slice(startup.indexOf('var pathParts ='), startup.indexOf('try {'));
  const c=vm.createContext({window:{location:{pathname}}});
  vm.runInContext(snippet,c);
  return c.BASE_PATH;
 };
 assert.equal(calcBase('/index.html'),'');
 assert.equal(calcBase('/btv/index.html'),'/btv');
 assert.equal(calcBase('/btv/'),'/btv');
});

test('index.html uses static versioned bundled assets with defer and no inline scripts or document.write', () => {
 const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
 assert.doesNotMatch(html, /document\.write/);
 assert.doesNotMatch(html, /Date\.now\s*\(/);
 assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
 assert.match(html, /<link rel="stylesheet" href="transitview\.min\.css\?v=[^"]+">/);
 assert.match(html, /<script defer src="transitview\.min\.js\?v=[^"]+"><\/script>/);
});

test('DOM HTML sinks escape vehicleId and stop coordinates', () => {
 const ui=readFileSync(new URL('../ui-handlers.js',import.meta.url),'utf8');
 const app=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const escapeBlock=ui.slice(ui.indexOf('function escapeHtml('), ui.indexOf('function formatStopNameForCell('));
 const glowFn=ui.slice(ui.indexOf('let glowOverlayMarker = null;'), ui.indexOf('function removeGlowOverlay('));
 let capturedGlowHtml='';
 const uiCtx=vm.createContext({
  String,
  removeGlowOverlay(){},
  L:{divIcon(o){capturedGlowHtml=o.html; return o;}, marker(){return {addTo(){return {};}}; }},
  map:{}
 });
 vm.runInContext(escapeBlock+'\n'+glowFn, uiCtx);
 uiCtx.createGlowOverlay({lat:-27.47,lng:153.02}, 'v1" onmouseover="alert(1)');
 assert.doesNotMatch(capturedGlowHtml, /" onmouseover="/);
 assert.match(capturedGlowHtml, /&quot; onmouseover=&quot;/);

 const renderStopsFn=app.slice(app.indexOf('function renderStopsList('), app.indexOf('const manageStopsBtn ='));
 const contentEl={innerHTML:'', querySelectorAll:()=>[]};
 const appCtx=vm.createContext({
  String, Number, Object,
  document:{getElementById:id=>id==='stops-list-content'?contentEl:null},
  selectedStopData:{s1:{stop_id:'s1', stop_name:'Central <img src=x>', lat:'-27.47" onclick="x', lon:'153.02'}}
 });
 vm.runInContext(escapeBlock+'\n'+renderStopsFn, appCtx);
 appCtx.renderStopsList();
 assert.match(contentEl.innerHTML, /data-lat=""/);
 assert.match(contentEl.innerHTML, /data-lon="153\.02"/);
 assert.doesNotMatch(contentEl.innerHTML, /onclick="x/);
 assert.match(contentEl.innerHTML, /&lt;img src=x&gt;/);
});

test('panning a selected vehicle out of view keeps its route and data until expiry', () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const functions=source.slice(source.indexOf('function removeVehicle('),source.indexOf('function startMarkerExpiryTimer('));
 let selected='bus', cleared=0, hidden=0, glowRemoved=0;
 const context=vm.createContext({vehicleMarkers:{bus:{}},vehicleData:{bus:{lat:1,lon:1,position_expires_at:Date.now()/1000+60}},map:{removeLayer(){},getBounds(){return {}}},TransitMapView:{contains:()=>false},getSelectedVehicleId:()=>selected,removeGlowOverlay(){glowRemoved++;},routeLayer:{clearLayers(){cleared++}},hideMobileVehicleInfoBox(){hidden++;selected=null},updateVehicleCount(){},Date});
 vm.runInContext('let routeRequest=0, detailRequest=0, routeUnavailableId=null;\n'+functions,context);
 context.pruneVehicles();
 assert.equal(context.vehicleMarkers.bus,undefined);
 assert.ok(context.vehicleData.bus, 'preserved selected vehicleData allows Show more details');
 assert.equal(glowRemoved,1);
 assert.equal(cleared,0);
 assert.equal(hidden,0);
 assert.equal(selected,'bus');
 // Expiring while off-screen cleans up the orphaned selection and route.
 context.vehicleData.bus.position_expires_at = Date.now()/1000 - 1;
 context.pruneVehicles();
 assert.equal(context.vehicleData.bus,undefined);
 assert.equal(cleared,1);
 assert.equal(hidden,1);
});

test('GPS location updates stay client-side without posting to /location', () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const fn=source.slice(source.indexOf('function onLocationFound('), source.indexOf("map.on('locationfound'"));
 let fetched=0, saved=0, viewed=0;
 const marker={setLatLng(){return this;}};
 const circle={setLatLng(){return this;}, setRadius(){return this;}};
 const context=vm.createContext({
  startupTiming:{gps(){}},
  BRISBANE_CENTER:{lat:-27.4698,lon:153.0251},
  MAX_REGION_DISTANCE_KM:150,
  isRegionWarningDismissed:false,
  getDistance:()=>5,
  document:{getElementById:()=>null},
  L:{circle:()=>({addTo:()=>circle}), circleMarker:()=>({addTo:()=>marker})},
  map:{setView(){viewed++;}},
  saveStateToLocalStorage(){saved++;},
  getApiUrl:p=>p,
  fetch:()=>{fetched++; return Promise.resolve({ok:true});},
  console
 });
 vm.runInContext('var gpsError=null, userMarker=null, userCircle=null, lastGpsLatLng=null, initialLocationSet=false, sessionPaused=false;\n'+fn,context);
 context.onLocationFound({latlng:{lat:-27.47,lng:153.02},accuracy:20});
 context.onLocationFound({latlng:{lat:-27.471,lng:153.021},accuracy:15});
 assert.equal(fetched,0);
 assert.equal(saved,1);
 assert.equal(viewed,1);
});

test('stop hover cursor and active stop dots scale across zoom levels, hide below z15, and skip hover listeners on touch devices', async () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const ui=readFileSync(new URL('../ui-handlers.js',import.meta.url),'utf8');
 const escapeBlock=ui.slice(ui.indexOf('function escapeHtml('), ui.indexOf('function escapeHtmlAttr('));
 const fn=source.slice(source.indexOf('function initStopHoverCursor('), source.indexOf('// --- Init ---'));

 function makeStopDotMocks() {
  const pane={style:{}};
  const layers=[];
  const layerGroup={
   addTo(){return this;},
   clearLayers(){layers.length=0;},
   eachLayer(cb){for(const l of layers) cb(l);}
  };
  const canvasOpts=[];
  return {
   pane, layers, canvasOpts,
   L:{
    canvas(opts){canvasOpts.push(opts); return {kind:'canvas'};},
    layerGroup(){return layerGroup;},
    circleMarker(latlng, opts){
     const m={latlng, opts:{...opts}, setRadius(r){this.opts.radius=r;}, setStyle(s){Object.assign(this.opts,s);}, addTo(g){layers.push(this); return this;}};
     return m;
    }
   }
  };
 }

 // 1. Touch device (no fine hover pointer) -> renders stop dots at z>=15, zero mousemove/mouseout listeners
 const touchHandlers={}; const touchTimers=[]; let touchFetches=0, touchZoom=16;
 const touchDots=makeStopDotMocks();
 const touchCtx=vm.createContext({
  window:{matchMedia:()=>({matches:false})},
  URLSearchParams, Math, Number, Array, Promise, Infinity,
  L:touchDots.L,
  TransitMapView:{boundsRect:b=>b},
  getApiUrl:p=>p,
  setTimeout:(cb)=>{touchTimers.push(cb); return touchTimers.length;},
  clearTimeout(){},
  fetch:async()=>{
   touchFetches++;
   return {ok:true, json:async()=>({stops:[[-27.4698, 153.0251, 'Stop A']]})};
  },
  map:{
   createPane:()=>touchDots.pane,
   getZoom:()=>touchZoom,
   getBounds:()=>({south:-27.475, west:153.020, north:-27.465, east:153.030}),
   getContainer:()=>({classList:{toggle(){throw new Error('touch should not toggle over-stop');}}}),
   on(evts,cb){for(const e of evts.split(' ')) touchHandlers[e]=cb;}
  }
 });
 vm.runInContext(fn+'\ninitStopHoverCursor();',touchCtx);
 assert.equal(touchHandlers.mousemove,undefined);
 assert.equal(touchHandlers.mouseout,undefined);
 assert.equal(touchDots.pane.style.zIndex,'380');
 assert.equal(touchDots.pane.style.pointerEvents,'none');
 await touchTimers.shift()();
 assert.equal(touchFetches,1);
 assert.equal(touchDots.layers.length,1);
 assert.equal(touchDots.layers[0].opts.radius,5.5);
 assert.equal(touchDots.layers[0].opts.color,'#0f172a');
 assert.equal(touchDots.layers[0].opts.fillColor,'#10b981');
 assert.equal(touchDots.layers[0].opts.interactive,false);
 // Zoom out to z14 -> immediately clears active stop dots
 touchZoom=14;
 touchHandlers.zoomend();
 assert.equal(touchDots.layers.length,0);
 // Zoom back in to z17 inside cached box -> re-renders at z17 size without extra fetch
 touchZoom=17;
 touchHandlers.zoomend();
 assert.equal(touchDots.layers.length,1);
 assert.equal(touchDots.layers[0].opts.radius,6);
 await touchTimers.pop()();
 assert.equal(touchFetches,1);
 // Zoom to z18 -> resizes existing dots to 6.5
 touchZoom=18;
 touchHandlers.zoomend();
 assert.equal(touchDots.layers[0].opts.radius,6.5);
 // Zoom to z15 -> resizes existing dots to 4.75
 touchZoom=15;
 touchHandlers.zoomend();
 assert.equal(touchDots.layers[0].opts.radius,4.75);

 // 2. Desktop fine pointer -> renders stop dots, toggles over-stop, displays nearest stop tooltip
 const handlers={}; const classes=new Set(); let toggles=0, fetches=0, zoom=16;
 const fetchUrls=[];
 let bounds={south:-27.475, west:153.020, north:-27.465, east:153.030};
 const timers=[];
 let tooltipOptions=null, tooltipOpen=false, tooltipLatLng=null, tooltipContent=null, tooltipUpdates=0;
 const fakeTooltip={
  setLatLng(ll){tooltipLatLng=ll; return this;},
  setContent(c){tooltipContent=c; tooltipUpdates++; return this;},
  openOn(){tooltipOpen=true; return this;},
  close(){tooltipOpen=false; return this;}
 };
 const desktopDots=makeStopDotMocks();
 const desktopCtx=vm.createContext({
  window:{matchMedia:()=>({matches:true})},
  URLSearchParams, Math, Number, Array, Promise, Infinity,
  L:{...desktopDots.L, tooltip(opts){tooltipOptions=opts; return fakeTooltip;}},
  TransitMapView:{boundsRect:b=>b},
  getApiUrl:p=>p,
  setTimeout:(cb)=>{timers.push(cb); return timers.length;},
  clearTimeout(){},
  fetch:async(url)=>{
   fetches++;
   fetchUrls.push(url);
   return {ok:true, json:async()=>({stops:[
    [-27.4698, 153.0251, 'Queen St <Stop 1>'],
    [-27.4699, 153.0252, 'Adelaide St & Creek St']
   ]})};
  },
  map:{
   createPane:()=>desktopDots.pane,
   getZoom:()=>zoom,
   getBounds:()=>bounds,
   getContainer:()=>({classList:{toggle(cls,on){toggles++; if(on) classes.add(cls); else classes.delete(cls);}}}),
   latLngToContainerPoint:([lat,lon])=>lat===-27.4698 ? ({x:100, y:200}) : ({x:110, y:200}),
   on(evts,cb){for(const e of evts.split(' ')) handlers[e]=cb;}
  }
 });
 vm.runInContext(escapeBlock+'\n'+fn+'\ninitStopHoverCursor();',desktopCtx);
 assert.equal(tooltipOptions.className,'route-stop-tooltip');
 assert.equal(tooltipOptions.interactive,false);
 // Run initial deferred refresh
 await timers.shift()();
 assert.equal(fetches,1);
 assert.match(fetchUrls[0],/[?&]v=3\b/);
 assert.equal(desktopDots.layers.length,2);
 assert.equal(desktopDots.layers[0].opts.radius,5.5);

 // Mouse over first stop (within 12px and closer to stop 0) -> turns on over-stop and opens escaped tooltip
 handlers.mousemove({containerPoint:{x:102, y:201}});
 assert.equal(classes.has('over-stop'),true);
 assert.equal(toggles,1);
 assert.equal(tooltipOpen,true);
 assert.deepEqual(Array.from(tooltipLatLng),[-27.4698, 153.0251]);
 assert.equal(tooltipContent,'Queen St &lt;Stop 1&gt;');
 assert.equal(tooltipUpdates,1);
 // Repeated move still closest to stop 0 -> zero extra DOM toggles or tooltip updates
 handlers.mousemove({containerPoint:{x:101, y:200}});
 assert.equal(toggles,1);
 assert.equal(tooltipUpdates,1);
 // Move closer to second stop -> switches tooltip cleanly without toggling cursor class
 handlers.mousemove({containerPoint:{x:109, y:200}});
 assert.equal(classes.has('over-stop'),true);
 assert.equal(toggles,1);
 assert.equal(tooltipOpen,true);
 assert.deepEqual(Array.from(tooltipLatLng),[-27.4699, 153.0252]);
 assert.equal(tooltipContent,'Adelaide St &amp; Creek St');
 assert.equal(tooltipUpdates,2);
 // Hovering a highlighted route stop marker suppresses duplicate map hover tooltip
 handlers.mousemove({containerPoint:{x:109, y:200}, originalEvent:{target:{closest:sel=>sel.includes('.route-stop-marker') ? {} : null}}});
 assert.equal(classes.has('over-stop'),false);
 assert.equal(tooltipOpen,false);
 // Move away -> stays off
 handlers.mousemove({containerPoint:{x:150, y:250}});
 assert.equal(classes.has('over-stop'),false);
 assert.equal(tooltipOpen,false);
 // Hover again then start dragging -> immediately clears cursor and closes tooltip
 handlers.mousemove({containerPoint:{x:100, y:200}});
 assert.equal(classes.has('over-stop'),true);
 assert.equal(tooltipOpen,true);
 handlers.movestart();
 assert.equal(classes.has('over-stop'),false);
 assert.equal(tooltipOpen,false);

 // Small pan staying inside 25% padded box -> zero new fetch!
 bounds={south:-27.476, west:153.021, north:-27.466, east:153.031};
 handlers.moveend();
 await timers.pop()();
 assert.equal(fetches,1);
});

test('highlightRoute renders matching transit_stop dots per shape_id and falls back safely on legacy GeoJSON', async () => {
 const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
 const ui=readFileSync(new URL('../ui-handlers.js',import.meta.url),'utf8');
 const escapeBlock=ui.slice(ui.indexOf('function escapeHtml('), ui.indexOf('function escapeHtmlAttr('));
 const routeBlock=source.slice(source.indexOf('const MAX_ROUTE_CACHE_ENTRIES ='), source.indexOf('function saveStateToLocalStorage('));

 const pane={style:{}};
 let zoom=15;
 const mapHandlers={};
 let geoOptions=null;
 const added=[];
 const stopLayers=[];
 let stoppedClicks=0;

 const geojsonByRoute={
  '599':{
   type:'FeatureCollection',
   features:[
    {type:'Feature', properties:{type:'route_line', route_num:'599', direction_id:0, destination:'Chermside Interchange', shape_id:'5990047', is_default:true}, geometry:{type:'LineString', coordinates:[[152.99,-27.48],[153.03,-27.39]]}},
    {type:'Feature', properties:{type:'route_line', route_num:'599', direction_id:0, destination:'Toowong, Dean St', shape_id:'5990048', is_default:false}, geometry:{type:'LineString', coordinates:[[153.08,-27.56],[152.99,-27.48]]}},
    {type:'Feature', properties:{type:'transit_stop', route_num:'599', direction_id:0, shape_ids:['5990047','5990048'], stop_name:'Toowong <1>'}, geometry:{type:'Point', coordinates:[152.99,-27.48]}},
    {type:'Feature', properties:{type:'transit_stop', route_num:'599', direction_id:0, shape_ids:['5990047'], stop_name:'Chermside'}, geometry:{type:'Point', coordinates:[153.03,-27.39]}},
    {type:'Feature', properties:{type:'transit_stop', route_num:'599', direction_id:0, shape_ids:['5990048'], stop_name:'Garden City'}, geometry:{type:'Point', coordinates:[153.08,-27.56]}},
    {type:'Feature', properties:{type:'transit_stop', route_num:'599', direction_id:1, shape_ids:['5990048'], stop_name:'Opposite Dir Stop'}, geometry:{type:'Point', coordinates:[153.08,-27.56]}},
    {type:'Feature', properties:{type:'transit_stop', route_num:'599', direction_id:0, shape_ids:['5990047'], stop_name:'Bad Coord'}, geometry:{type:'Point', coordinates:[153.01, null]}},
   ]
  },
  '66':{
   type:'FeatureCollection',
   features:[
    {type:'Feature', properties:{type:'route_line', route_num:'66', direction_id:0, destination:'UQ Lakes', shape_id:'sh_main', is_default:true}, geometry:{type:'LineString', coordinates:[[153.02,-27.47],[153.01,-27.49]]}},
    {type:'Feature', properties:{type:'route_line', route_num:'66', direction_id:0, destination:'RBWH Short', shape_id:'sh_short', is_default:false}, geometry:{type:'LineString', coordinates:[[153.02,-27.47],[153.025,-27.46]]}},
    {type:'Feature', properties:{type:'transit_stop', route_num:'66', direction_id:0, stop_name:'Cultural Centre <1>'}, geometry:{type:'Point', coordinates:[153.02,-27.47]}},
    {type:'Feature', properties:{type:'transit_stop', route_num:'66', direction_id:0, stop_name:'UQ Lakes'}, geometry:{type:'Point', coordinates:[153.01,-27.49]}},
   ]
  }
 };

 const context=vm.createContext({
  Map, Array, Object, String, Number, encodeURIComponent, console,
  routeRequest:1,
  vehicleData:{v1:{route:'599'}, v2:{route:'66'}},
  selectedId:'v1',
  getSelectedVehicleId:()=>context.selectedId,
  getApiUrl:p=>p,
  fetch:async(url)=>{
   const route=new URL(url,'http://localhost').searchParams.get('route');
   return {ok:true, json:async()=>geojsonByRoute[route]};
  },
  map:{
   createPane(name){assert.equal(name,'routePane'); return pane;},
   getZoom:()=>zoom,
   on(ev,fn){mapHandlers[ev]=fn;}
  },
  L:{
   DomEvent:{stopPropagation(){stoppedClicks++;}},
   circleMarker(latlng, opts){
    const handlers={};
    const m={
     latlng, opts, tooltip:null, openCalls:0, closeCalls:0, radius:opts.radius, weight:opts.weight,
     bindTooltip(content, tOpts){this.tooltip={content, opts:tOpts}; return this;},
     openTooltip(){this.openCalls++;},
     closeTooltip(){this.closeCalls++;},
     setRadius(r){this.radius=r;},
     setStyle(s){if(s.weight!=null) this.weight=s.weight;},
     on(ev,fn){handlers[ev]=fn; return this;},
     fire(ev,e){handlers[ev]?.(e);}
    };
    return m;
   },
   geoJSON(_data, opts){
    geoOptions=opts;
    return {
     addTo(){return this;},
     clearLayers(){added.length=0; stopLayers.length=0;},
     addData(d){
      added.push(d);
      const list=d.type==='FeatureCollection' ? d.features : [d];
      for(const f of list){
       if(!opts.filter(f)) continue;
       if(f.geometry.type==='Point'){
        const layer=opts.pointToLayer(f, [f.geometry.coordinates[1], f.geometry.coordinates[0]]);
        layer.feature=f;
        stopLayers.push(layer);
       }
      }
     },
     eachLayer(fn){for(const l of stopLayers) fn(l);}
    };
   }
  }
 });

 vm.runInContext(escapeBlock+'\n'+routeBlock, context);
 assert.equal(pane.style.zIndex, '390');
 assert.equal(geoOptions.style().interactive, false);

 // Default shape on route 599 adds route_line + 2 valid stops for shape 5990047
 const ok1=await context.highlightRoute('599', 'Chermside Interchange', 0, 1, 'v1', '5990047');
 assert.equal(ok1, true);
 assert.deepEqual(stopLayers.map(l=>l.feature.properties.stop_name), ['Toowong <1>', 'Chermside']);
 assert.equal(stopLayers[0].tooltip.content, 'Toowong &lt;1&gt;');
 assert.equal(stopLayers[0].radius, 5);

 // Clicking stop 0 stops propagation, closes sibling tooltips, and opens stop 0 tooltip
 stopLayers[0].fire('click', {});
 assert.equal(stoppedClicks, 1);
 assert.equal(stopLayers[0].openCalls, 1);
 assert.equal(stopLayers[1].closeCalls, 1);

 // Zooming out shrinks route stop dots
 zoom=11;
 mapHandlers.zoomend();
 assert.equal(stopLayers[0].radius, 2.5);
 assert.equal(stopLayers[0].weight, 1.5);

 // Non-default shape 5990048 renders its own matching stops (excluding Chermside and opposite dir)
 const ok2=await context.highlightRoute('599', 'Toowong, Dean St', 0, 1, 'v1', '5990048');
 assert.equal(ok2, true);
 assert.equal(added[0].properties.shape_id, '5990048');
 assert.deepEqual(stopLayers.map(l=>l.feature.properties.stop_name), ['Toowong <1>', 'Garden City']);

 // Legacy GeoJSON without shape_ids renders stops on default shape and omits mismatched stops on non-default shape
 context.selectedId='v2';
 const ok3=await context.highlightRoute('66', 'UQ Lakes', 0, 1, 'v2', 'sh_main');
 assert.equal(ok3, true);
 assert.deepEqual(stopLayers.map(l=>l.feature.properties.stop_name), ['Cultural Centre <1>', 'UQ Lakes']);

 const ok4=await context.highlightRoute('66', 'RBWH Short', 0, 1, 'v2', 'sh_short');
 assert.equal(ok4, true);
 assert.equal(added.length, 1);
 assert.equal(added[0].properties.shape_id, 'sh_short');
 assert.equal(stopLayers.length, 0);
});
