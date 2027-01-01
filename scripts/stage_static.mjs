import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CORE_STATIC_FILES = [
  'index.html',
  'favicon.svg',
  'transitview.min.js',
  'transitview.min.css',
];

export const OPTIONAL_LOCAL_CONFIG = 'site-config.json';

export function stageStaticAssets(targetDir, { root = dirname(dirname(fileURLToPath(import.meta.url))) } = {}) {
  if (!targetDir || !String(targetDir).trim()) {
    throw new Error('Specify a target directory: node scripts/stage_static.mjs <target-dir>');
  }
  const dest = resolve(targetDir);
  mkdirSync(dest, { recursive: true });

  const copied = [];
  for (const file of CORE_STATIC_FILES) {
    const src = join(root, file);
    if (!existsSync(src)) {
      throw new Error(`Missing required static asset "${file}". Run "npm run build" first.`);
    }
    copyFileSync(src, join(dest, file));
    copied.push(file);
  }

  const localConfigSrc = join(root, OPTIONAL_LOCAL_CONFIG);
  const includedSiteConfig = existsSync(localConfigSrc);
  if (includedSiteConfig) {
    copyFileSync(localConfigSrc, join(dest, OPTIONAL_LOCAL_CONFIG));
    copied.push(OPTIONAL_LOCAL_CONFIG);
  }

  return { dest, copied, includedSiteConfig };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const targetDir = process.argv[2];
  try {
    const { dest, copied, includedSiteConfig } = stageStaticAssets(targetDir);
    console.log(`Staged ${copied.length} file(s) to ${dest}: ${copied.join(', ')}`);
    if (!includedSiteConfig) {
      console.log(`Note: ${OPTIONAL_LOCAL_CONFIG} not found locally (About contact email will stay hidden). Copy site-config.example.json to ${OPTIONAL_LOCAL_CONFIG} if needed.`);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
