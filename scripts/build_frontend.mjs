import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as esbuild from 'esbuild';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const APP_SCRIPTS = [
  'startup.js',
  'api-config.js',
  'ui-handlers.js',
  'live-poll.js',
  'map-view.js',
  'saved-lists.js',
  'tts-announcer.js',
  'app.js',
];

const CSS_FILES = [
  'leaflet.css',
  'styles.css',
];

function stripSourceMap(code) {
  return code
    .replace(/\r\n/g, '\n')
    .replace(/\/\/# sourceMappingURL=[^\r\n]*/g, '')
    .replace(/\/\*# sourceMappingURL=[^*]*\*\//g, '');
}

const appConfig = JSON.parse(readFileSync(join(root, 'transitview.config.json'), 'utf8'));
const browserConfig = {
  city: appConfig.city,
  map: appConfig.map,
  frontend: appConfig.frontend,
};
const configBootstrap = `/* transitview.config.json */\nglobalThis.TRANSIT_CONFIG = Object.assign(${JSON.stringify(browserConfig)}, globalThis.TRANSIT_CONFIG || {});\n`;

const leafletJs = stripSourceMap(readFileSync(join(root, 'leaflet.js'), 'utf8'));
const appSource = configBootstrap + '\n;\n' + APP_SCRIPTS.map(file => `/* ${file} */\n` + stripSourceMap(readFileSync(join(root, file), 'utf8'))).join('\n;\n');
const wrappedApp = `(function(){\n${appSource}\n}).call(window);\n`;

const transformedJs = await esbuild.transform(wrappedApp, {
  loader: 'js',
  minify: true,
  target: 'es2022',
});

const bundleJs = (leafletJs.trimEnd() + '\n;' + transformedJs.code).replace(/\r\n/g, '\n');
writeFileSync(join(root, 'transitview.min.js'), bundleJs, 'utf8');

const rawCss = CSS_FILES.map(file => stripSourceMap(readFileSync(join(root, file), 'utf8'))).join('\n');
const transformedCss = await esbuild.transform(rawCss, {
  loader: 'css',
  minify: true,
});
const bundleCss = transformedCss.code.replace(/\r\n/g, '\n');
writeFileSync(join(root, 'transitview.min.css'), bundleCss, 'utf8');

const jsHash = createHash('sha256').update(bundleJs).digest('hex').slice(0, 10);
const cssHash = createHash('sha256').update(bundleCss).digest('hex').slice(0, 10);

const indexPath = join(root, 'index.html');
let html = readFileSync(indexPath, 'utf8');
html = html.replace(/transitview\.min\.css(?:\?v=[^"]*)?/g, `transitview.min.css?v=${cssHash}`);
html = html.replace(/transitview\.min\.js(?:\?v=[^"]*)?/g, `transitview.min.js?v=${jsHash}`);
writeFileSync(indexPath, html, 'utf8');

console.log(`Built transitview.min.js (${bundleJs.length} B, v=${jsHash}) and transitview.min.css (${transformedCss.code.length} B, v=${cssHash})`);
