import {test} from 'node:test';
import assert from 'node:assert/strict';
await import('../live-poll.js').catch(()=>{});
test('polls after five seconds, sends version and backs off without overlapping',async()=>{
 assert.equal(typeof globalThis.TransitPolling?.create,'function');
 let scheduled,delay,call=0; const seen=[],updates=[],states=[];
 const p=globalThis.TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>'',
   schedule:(f,ms)=>{scheduled=f;delay=ms;return 1;},cancel:()=>{},random:()=>0,clock:()=>0,
   fetch:async url=>{seen.push(url);call++;if(call===3) return {ok:false,status:429};
     return {ok:true,json:async()=>({status:'ok',version:'v1',changed:call===1,data:{test:true},freshness:{}})};},
   restore:async()=>{},onData:d=>updates.push(d),onStatus:s=>states.push(s)});
 await p.tick(); assert.equal(delay,5000); assert.equal(updates.length,1);
 await scheduled(); assert.match(seen[1],/since=v1/); assert.equal(updates.length,1);
 await scheduled(); assert.equal(delay,10000); assert.equal(states.at(-1).connected,false);
 await scheduled(); assert.equal(delay,5000); assert.equal(states.at(-1).connected,true);p.stop();
});
test('selection changes discard in-flight responses and missing sessions restore',async()=>{
 let key='old',resolve,restores=0;const updates=[];
 const p=globalThis.TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>key,
 schedule:()=>1,cancel:()=>{},fetch:()=>new Promise(r=>{resolve=r;}),restore:async()=>{restores++;},onData:d=>updates.push(d),onStatus:()=>{}});
 const pending=p.tick(); await p.tick(); key='new'; resolve({ok:true,json:async()=>({version:'old',changed:true,data:{old:true}})});await pending;
 assert.equal(updates.length,0);
 const missing=p.tick();resolve({ok:true,json:async()=>({sessionMissing:true})});await missing;assert.equal(restores,1);p.stop();
});
test('startup restores saved selections before polling and resumes after page return',async()=>{
 const order=[];let scheduled;
 const p=globalThis.TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>'',restoreOnStart:true,
 schedule:f=>{scheduled=f;return 1;},cancel:()=>{},restore:async()=>order.push('restore'),
 fetch:async()=>{order.push('poll');return {ok:true,json:async()=>({status:'ok',version:'v',changed:false})};},onStatus:()=>{},onData:()=>{}});
 await p.tick();assert.deepEqual(order,['restore','poll']);p.stop();p.start();await scheduled();assert.equal(order.at(-1),'poll');assert.equal(order.length,3);p.stop();
});
test('five-second cadence includes request time',async()=>{
 let now=0,delay;
 const p=globalThis.TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>'',clock:()=>now,
 schedule:(f,ms)=>{delay=ms;return 1;},cancel:()=>{},restore:async()=>{},onStatus:()=>{},onData:()=>{},
 fetch:async()=>{now=1200;return {ok:true,json:async()=>({status:'ok',version:'v',changed:false})};}});
 await p.tick();assert.equal(delay,3800);p.stop();
});
test('resuming while an old request is in flight discards it and schedules a fresh poll',async()=>{
 let resolve,scheduled;const updates=[];
 const p=globalThis.TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>'',schedule:f=>{scheduled=f;return 1;},cancel:()=>{},random:()=>0,restore:async()=>{},onStatus:()=>{},onData:d=>updates.push(d),fetch:()=>new Promise(r=>{resolve=r;})});
 const pending=p.tick();p.stop();p.start();await scheduled();resolve({ok:true,json:async()=>({status:'ok',version:'old',changed:true,data:'old'})});await pending;
 assert.deepEqual(updates,[]);assert.equal(typeof scheduled,'function');p.stop();
});
test('invalidation discards an in-flight response even if the selection returns to the same key',async()=>{
 let resolve, scheduled, calls=[]; const updates=[];
 const p=globalThis.TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=> 'same',schedule:f=>(scheduled=f,1),cancel:()=>{},restore:async()=>{},onStatus:()=>{},onData:d=>updates.push(d),fetch:url=>{calls.push(url);return new Promise(r=>{resolve=r;});}});
 const pending=p.tick();p.invalidate();resolve({ok:true,json:async()=>({status:'ok',version:'old',changed:true,data:'old'})});await pending;
 assert.deepEqual(updates,[]); const fresh=scheduled(); resolve({ok:true,json:async()=>({status:'ok',version:'new',changed:true,data:'new'})});await fresh;assert.deepEqual(updates,['new']);assert.doesNotMatch(calls[1],/since=/);p.stop();
});
test('request parameters are evaluated after restore and cannot replace session or version',async()=>{
 let ready=false, url;const p=TransitPolling.create({url:'/updates',sessionId:'safe',selectionKey:()=>'',restoreOnStart:true,restore:async()=>{ready=true},requestParams:()=>({showAll:ready?'1':'0',sessionId:'wrong',since:'wrong'}),schedule:()=>1,cancel:()=>{},onStatus:()=>{},onData:()=>{},fetch:async u=>{url=u;return {ok:true,json:async()=>({status:'ok',version:'v',changed:false})}}});await p.tick();const q=new URL(url,'https://example.test').searchParams;assert.equal(q.get('showAll'),'1');assert.equal(q.get('sessionId'),'safe');assert.equal(q.has('since'),false);p.stop();
});

test('startup polls at 500ms initially, eases to 1000ms, and returns to five seconds when both feeds are fresh',async()=>{
 let now=0, delay, calls=0;
 const p=TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>'',fastStartup:true,clock:()=>now,
 schedule:(f,ms)=>(delay=ms,1),cancel:()=>{},onStatus:()=>{},onData:()=>{},
 fetch:async()=>({ok:true,json:async()=>({status:'ok',version:String(++calls),changed:false,freshness:{feeds:{positions:{status:'fresh'},trips:{status:calls===4?'fresh':'stale'}}}})})});
 await p.tick();assert.equal(delay,500);now=500;await p.tick();assert.equal(delay,500);now=10000;await p.tick();assert.equal(delay,1000);now=11000;await p.tick();assert.equal(delay,5000);p.stop();
});
test('startup polling stops at 30 seconds even without vehicles',async()=>{
 let now=0,delay;
 const p=TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>'',fastStartup:true,clock:()=>now,
 schedule:(f,ms)=>(delay=ms,1),cancel:()=>{},onStatus:()=>{},onData:()=>{},
 fetch:async()=>({ok:true,json:async()=>({status:'ok',version:'v',changed:true,data:{vehicle_positions:[]}})})});
 await p.tick();assert.equal(delay,500);now=10000;await p.tick();assert.equal(delay,1000);now=30000;await p.tick();assert.equal(delay,5000);p.stop();
});

test('stop changes during restore are serialized without restoring twice',async()=>{
 let release, scheduled, key='old', polls=0, restores=0;
 const p=TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>key,restoreOnStart:true,
 schedule:f=>(scheduled=f,1),cancel:()=>{},onStatus:()=>{},onData:()=>{},
 restore:async signal=>{restores++;await new Promise(resolve=>{release=resolve;});assert.equal(signal.aborted,false);},
 fetch:async()=>{polls++;return {ok:true,json:async()=>({status:'ok',version:'v',changed:false})};}});
 const pending=p.tick();key='new';p.invalidate();
 release();await pending;assert.equal(polls,0);
 await scheduled();assert.equal(restores,1);assert.equal(polls,1);
 p.stop();
});

test('beforePoll returning false defers cleanly without triggering disconnect or backoff',async()=>{
 let ready=false, scheduled, polls=0; const states=[];
 const p=TransitPolling.create({url:'/updates',sessionId:'test',selectionKey:()=>'',
  beforePoll:async()=>ready,
  schedule:f=>(scheduled=f,1),cancel:()=>{},onStatus:s=>states.push(s),onData:()=>{},
  fetch:async()=>{polls++;return {ok:true,json:async()=>({status:'ok',version:'v1',changed:false})};}});
 await p.tick();
 assert.equal(polls,0);
 assert.equal(states.length,0);
 ready=true;
 p.invalidate();
 await scheduled();
 assert.equal(polls,1);
 assert.equal(states.at(-1).connected,true);
 p.stop();
});
