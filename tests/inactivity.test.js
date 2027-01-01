import {test} from 'node:test';
import assert from 'node:assert/strict';
await import('../live-poll.js').catch(()=>{});
function setup() {
 let now=0, timer, events=[];
 const monitor=globalThis.TransitInactivity.create({clock:()=>now,schedule:(f)=>{timer=f;return 1;},cancel:()=>{},onPrompt:()=>events.push('prompt'),onPause:()=>events.push('pause'),onResume:()=>events.push('resume')});
 return {monitor,events,set(n){now=n;},fire(){timer();}};
}
test('activity delays prompt and explicit confirmation resets the clock',()=>{
 const x=setup();x.monitor.start();x.set(14*60000);x.monitor.activity();x.set(15*60000);x.fire();assert.deepEqual(x.events,[]);
 x.set(29*60000);x.fire();assert.deepEqual(x.events,['prompt']);x.monitor.activity();x.set(30*60000);x.fire();assert.deepEqual(x.events,['prompt']);
 x.monitor.confirm();x.set(45*60000);x.fire();assert.deepEqual(x.events,['prompt','prompt']);
});
test('missed deadline pauses even when browser timers were suspended; resume restarts',()=>{
 const x=setup();x.monitor.start();x.set(18*60000);x.monitor.check();assert.deepEqual(x.events,['pause']);assert.equal(x.monitor.isPaused(),true);
 x.monitor.activity();assert.equal(x.monitor.isPaused(),true);x.monitor.confirm();assert.deepEqual(x.events,['pause','resume']);assert.equal(x.monitor.isPaused(),false);
});
test('prompt pauses after two minutes without confirmation',()=>{
 const x=setup();x.monitor.start();x.set(15*60000);x.fire();x.set(17*60000);x.fire();assert.deepEqual(x.events,['prompt','pause']);
});
test('a delayed activity event cannot bypass a missed deadline',()=>{
 const x=setup();x.monitor.start();x.set(18*60000);x.monitor.activity();assert.deepEqual(x.events,['pause']);
});

