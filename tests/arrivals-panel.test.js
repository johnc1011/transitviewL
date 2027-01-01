import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('swiping the arrivals preview down hides it until reopened', () => {
 const source=readFileSync(new URL('../ui-handlers.js',import.meta.url),'utf8');
 const logic=source.slice(source.indexOf('// --- Bottom Panel Drag Logic ---'));
 const classes=new Set(['has-arrivals']);
 const classList={contains:x=>classes.has(x),add:(...xs)=>xs.forEach(x=>classes.add(x)),remove:(...xs)=>xs.forEach(x=>classes.delete(x))};
 const events={};
 const header={addEventListener:(name,fn)=>events[name]=fn,setAttribute(){}};
 const panel={classList,style:{},scrollTop:0,get offsetHeight(){return parseInt(this.style.height,10)||180}};
 const document={getElementById:id=>id==='bottom-panel-container'?panel:id==='panel-header'?header:null};
 const context=vm.createContext({document,window:{innerHeight:800},hideMobileVehicleInfoBox(){},MutationObserver:class {observe(){}},Date});
 vm.runInContext(logic,context);
 events.touchstart({touches:[{clientY:100}]});
 events.touchmove({touches:[{clientY:230}],preventDefault(){}});
 events.touchend({});
 assert.equal(classes.has('arrivals-dismissed'),true);
 assert.equal(classes.has('has-arrivals'),true);
 events.keydown({key:'Enter',preventDefault(){}});
 assert.equal(classes.has('arrivals-dismissed'),false);
 assert.equal(classes.has('expanded'),true);
});

test('swiping to an intermediate height restores the three-arrival preview', () => {
 const source=readFileSync(new URL('../ui-handlers.js',import.meta.url),'utf8');
 const logic=source.slice(source.indexOf('// --- Bottom Panel Drag Logic ---'));
 const classes=new Set(['has-arrivals','half']);
 const classList={contains:x=>classes.has(x),add:(...xs)=>xs.forEach(x=>classes.add(x)),remove:(...xs)=>xs.forEach(x=>classes.delete(x))};
 const events={};
 const header={addEventListener:(name,fn)=>events[name]=fn,setAttribute(){}};
 const panel={classList,style:{},scrollTop:0,get offsetHeight(){return parseInt(this.style.height,10)||400}};
 const document={getElementById:id=>id==='bottom-panel-container'?panel:id==='panel-header'?header:null};
 vm.runInContext(logic,vm.createContext({document,window:{innerHeight:800},hideMobileVehicleInfoBox(){},MutationObserver:class {observe(){}},Date}));
 events.touchstart({touches:[{clientY:100}]});
 events.touchmove({touches:[{clientY:340}],preventDefault(){}});
 events.touchend({});
 assert.equal(classes.has('arrivals-dismissed'),false);
 assert.equal(classes.has('half'),false);
 assert.equal(classes.has('expanded'),false);
});
