import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
await import('../saved-lists.js').catch(()=>{});
await import('../tts-announcer.js').catch(()=>{});
test('saved lists validate, overwrite and delete safely',()=>{
 const data=new Map(); const store={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
 const m=globalThis.SavedStopLists.create(store); const stop={stop_id:'1',stop_name:'A',lat:1,lon:2};
 assert.equal(m.save(' A ',[stop]),true); assert.equal(m.save('B',[stop]),true); assert.equal(m.save('A',[{...stop,stop_name:'New'}]),true);
 assert.equal(m.all().length,2); assert.equal(m.get('A').stops[0].stop_name,'New'); assert.equal(m.delete('B'),true); assert.equal(m.all().length,1);
 data.set('translink_saved_stop_lists','{'); assert.deepEqual(m.all(),[]);
 assert.equal(globalThis.SavedStopLists.create({getItem(){throw Error()},setItem(){throw Error()}}).save('x',[stop]),false);
});
test('speech waits for fresh selection and cancels on pause',()=>{
 let speak=[],cancel=0, timer,clear=0; const a=globalThis.ArrivalAnnouncer.create({speak:t=>speak.push(t),cancel:()=>cancel++,schedule:f=>(timer=f,1),clear:()=>clear++,relative:n=>`${n} min`});
 a.enable(); a.data({next_five_arrivals:[{route:'1',predicted_seconds_int:5},{route:'2*'},{route:'3',predicted_arrival:'soon'}]});
 assert.deepEqual(speak,['Route 1, 5 min. Route 3, soon']);timer();assert.equal(speak.length,2);
 a.invalidate();timer();assert.equal(speak.length,2);a.data({next_five_arrivals:[{route:'4',predicted_arrival:'now'}]});assert.match(speak.at(-1),/Route 4/);
 a.pause();timer();assert.equal(speak.length,3);a.disable();assert.ok(cancel>0);assert.ok(clear>0);
});
test('fresh updates do not speak more often than the repeat timer',()=>{
 const spoken=[]; const a=globalThis.ArrivalAnnouncer.create({speak:x=>spoken.push(x),cancel:()=>{},schedule:()=>1,clear:()=>{},relative:n=>String(n)});
 a.enable(); a.data({next_five_arrivals:[{route:'1',predicted_arrival:'soon'}]}); a.data({next_five_arrivals:[{route:'1',predicted_arrival:'later'}]}); assert.equal(spoken.length,1);
});

test('speech announces up to three live arrivals in order',()=>{
 const spoken=[]; const a=globalThis.ArrivalAnnouncer.create({speak:t=>spoken.push(t),cancel:()=>{},schedule:()=>1,clear:()=>{},relative:n=>String(n)});
 a.enable(); a.data({next_five_arrivals:[{route:'1',predicted_arrival:'now'},{route:'2*'},{route:'3',predicted_arrival:'soon'},{route:'4',predicted_arrival:'later'},{route:'5',predicted_arrival:'later'}]});
 assert.equal(spoken[0], 'Route 1, now. Route 3, soon. Route 4, later');
});

test('sidebar groups Stops, Preferences, and App footer while placing Recentre GPS in map HUD', () => {
 const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
 const drawerStart = html.indexOf('id="side-drawer"');
 const drawerEnd = html.indexOf('</aside>', drawerStart);
 const mapStart = html.indexOf('<div id="map">');
 const mapEnd = html.indexOf('<div id="bottom-panel-container">', mapStart);
 const drawerHtml = html.slice(drawerStart, drawerEnd);
 const mapHtml = html.slice(mapStart, mapEnd);

 assert.doesNotMatch(drawerHtml, /id="recenter-btn"/);
 assert.match(mapHtml, /<button id="recenter-btn"[^>]*aria-label="Recentre on GPS"/);
 assert.match(mapHtml, /<button id="hamburger-menu"[^>]*aria-controls="side-drawer"/);
 assert.match(drawerHtml, /id="close-drawer-btn"/);

 const stopsIdx = drawerHtml.indexOf('id="manage-stops-btn"');
 const savedIdx = drawerHtml.indexOf('id="saved-lists-btn"');
 const showAllIdx = drawerHtml.indexOf('id="show-all-map-toggle"');
 const ttsIdx = drawerHtml.indexOf('id="tts-toggle-btn"');
 const aboutIdx = drawerHtml.indexOf('id="about-btn"');
 const resetIdx = drawerHtml.indexOf('id="complete-reset-btn"');
 assert.ok(stopsIdx > 0 && savedIdx > stopsIdx && showAllIdx > savedIdx && ttsIdx > showAllIdx && aboutIdx > ttsIdx && resetIdx > aboutIdx);
 assert.match(drawerHtml, /id="show-all-map-toggle"[^>]*role="switch"/);
 assert.match(drawerHtml, /id="tts-toggle-btn"[^>]*role="switch"/);
});

test('drawer toggle updates ARIA, collapses both accordion panels, and closes on Escape', () => {
 const ui = readFileSync(new URL('../ui-handlers.js', import.meta.url), 'utf8');
 const block = ui.slice(0, ui.indexOf('function formatDataAge('));
 const makeEl = (extra = {}) => {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  return {
   ...extra,
   style: { display: 'block' },
   hidden: false,
   focused: false,
   focus() { this.focused = true; },
   classList: {
    toggle(c, force) { const next = force !== undefined ? force : !classes.has(c); if (next) classes.add(c); else classes.delete(c); return next; },
    contains(c) { return classes.has(c); },
    remove(c) { classes.delete(c); },
    add(c) { classes.add(c); },
   },
   setAttribute(k, v) { attrs[k] = v; },
   getAttribute(k) { return attrs[k]; },
   addEventListener(ev, fn) { listeners[ev] = fn; },
   _listeners: listeners,
  };
 };
 const els = {
  'hamburger-menu': makeEl(),
  'side-drawer': makeEl(),
  'drawer-overlay': makeEl(),
  'close-drawer-btn': makeEl(),
  'stops-list-panel': makeEl(),
  'manage-stops-btn': makeEl(),
  'saved-lists-panel': makeEl(),
  'saved-lists-btn': makeEl(),
 };
 const docListeners = {};
 const ctx = vm.createContext({
  document: {
   getElementById: id => els[id] || null,
   addEventListener(ev, fn) { docListeners[ev] = fn; },
  },
 });
 vm.runInContext(block, ctx);
 ctx.toggleDrawer(true);
 assert.equal(els['side-drawer'].classList.contains('open'), true);
 assert.equal(els['side-drawer'].getAttribute('aria-hidden'), 'false');
 assert.equal(els['hamburger-menu'].getAttribute('aria-expanded'), 'true');
 els['manage-stops-btn'].classList.add('active');
 els['saved-lists-btn'].classList.add('active');
 els['stops-list-panel'].style.display = 'block';
 els['saved-lists-panel'].hidden = false;

 docListeners.keydown({ key: 'Escape', stopPropagation() {} });
 assert.equal(els['side-drawer'].classList.contains('open'), false);
 assert.equal(els['side-drawer'].getAttribute('aria-hidden'), 'true');
 assert.equal(els['hamburger-menu'].getAttribute('aria-expanded'), 'false');
 assert.equal(els['hamburger-menu'].focused, true);
 assert.equal(els['stops-list-panel'].style.display, 'none');
 assert.equal(els['manage-stops-btn'].classList.contains('active'), false);
 assert.equal(els['saved-lists-panel'].hidden, true);
 assert.equal(els['saved-lists-btn'].classList.contains('active'), false);
});

test('About contact link is loaded from site-config.json and not hardcoded in index.html', () => {
 const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
 assert.doesNotMatch(html, /mailto:/i);
 assert.match(html, /id="about-contact"[^>]*hidden/);
 assert.match(html, /id="about-contact-link"/);

 const ui = readFileSync(new URL('../ui-handlers.js', import.meta.url), 'utf8');
 const siteConfigBlock = ui.slice(ui.indexOf('let siteConfigPromise = null;'));
 const ctx = vm.createContext({ BASE_PATH: '/btv' });
 vm.runInContext(siteConfigBlock, ctx);

 const container = { hidden: true };
 const link = { href: '', textContent: '', removeAttribute(k) { if (k === 'href') this.href = ''; } };
 const doc = { getElementById: id => ({ 'about-contact': container, 'about-contact-link': link }[id] || null) };

 assert.equal(ctx.applySiteConfig({ contactEmail: 'hello@example.com' }, doc), true);
 assert.equal(container.hidden, false);
 assert.equal(link.href, 'mailto:hello@example.com');
 assert.equal(link.textContent, 'hello@example.com');

 assert.equal(ctx.applySiteConfig({ contactEmail: 'not-an-email' }, doc), false);
 assert.equal(container.hidden, true);
 assert.equal(link.href, '');
 assert.equal(link.textContent, '');

 assert.equal(ctx.applySiteConfig(null, doc), false);
 assert.equal(container.hidden, true);
});
