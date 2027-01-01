import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../ui-handlers.js', import.meta.url), 'utf8');
const start = source.indexOf('function getMarkerClassName(');
const end = source.indexOf('// --- Bottom Panel Drag Logic ---', start);
const context = vm.createContext({ escapeHtml: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') });
vm.runInContext(source.slice(start, end), context);

test('all vehicle modes use distinct silhouettes and retain route and arrival text', () => {
    for (const mode of ['bus', 'ferry', 'train']) {
        const vehicle = { mode, route: 'F1<&>', predicted_arrival: '10:15' };
        const html = context.getVehicleIconHtml(vehicle);
        assert.match(context.getMarkerClassName(vehicle), /\bvehicle-symbol\b/);
        assert.match(html, new RegExp(`class="vehicle-symbol-svg vehicle-symbol-${mode}"`));
        assert.match(html, /aria-hidden="true"/);
        assert.match(html, /<div class="vehicle-route-label">F1&lt;&amp;&gt;<\/div>/);
        assert.match(html, /vehicle-arrival-label">10:15/);
        assert.match(context.getMarkerClassName({ ...vehicle, approaching_selected_stop: true }), /red-vehicle-label/);
    }
    assert.notEqual(context.getVehicleIconHtml({ mode: 'ferry' }), context.getVehicleIconHtml({ mode: 'train' }));
    assert.notEqual(context.getVehicleIconHtml({ mode: 'bus' }), context.getVehicleIconHtml({ mode: 'train' }));
});

test('bus icons keep route labels and original unclassified markers remain unchanged', () => {
    assert.match(context.getVehicleIconHtml({ mode: 'bus', route: '199' }), /<div class="vehicle-route-label">199<\/div>/);
    assert.equal(context.getVehicleIconHtml({ route: '199' }), '<div class="vehicle-route-label">199</div>');
    assert.doesNotMatch(context.getMarkerClassName({ route: '199' }), /vehicle-symbol/);
});
