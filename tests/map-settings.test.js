import {test} from 'node:test'; import assert from 'node:assert/strict';
await import('../map-view.js').catch(()=>{});
test('normalizes wrapped and full-world bounds',()=>{assert.equal(typeof TransitMapView.params,'function');const b=(w,e)=>({getSouth:()=>-28,getNorth:()=>-27,getWest:()=>w,getEast:()=>e});assert.deepEqual(TransitMapView.params(b(170,190)),{showAll:'1',south:'-28',west:'170',north:'-27',east:'-170'});assert.equal(TransitMapView.params(b(-200,200)).west,'-180');assert.equal(TransitMapView.params(b(-200,200)).east,'180');});
test('settings safely handle invalid and unavailable storage',()=>{assert.equal(TransitMapView.read({getItem:()=> 'true'}),true);assert.equal(TransitMapView.read({getItem:()=> 'yes'}),false);assert.equal(TransitMapView.read({getItem:()=>{throw Error()}}),false);assert.doesNotThrow(()=>TransitMapView.write({setItem:()=>{throw Error()}},true));});

test('startup markers are nearest-first, capped, and exclude expired and offscreen positions', () => {
 const bounds = {getSouth:()=>-28,getNorth:()=>-27,getWest:()=>152,getEast:()=>154};
 const map = {getBounds:()=>bounds,getCenter:()=>[-27.5,153],distance:([,center],[,lon])=>Math.abs(center-lon)};
 const positions = Array.from({length:102},(_,id)=>({id,lat:-27.5,lon:153+id/1000,position_expires_at:101})).reverse();
 positions.push({id:'expired',lat:-27.5,lon:153,position_expires_at:100},
  {id:'offscreen',lat:-24,lon:153,position_expires_at:101});
 assert.deepEqual(TransitMapView.startupPositions(map,positions,100).map(v=>v.id),
  Array.from({length:100},(_,i)=>i));
});
