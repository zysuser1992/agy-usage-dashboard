#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(join(__dirname, '..'));
const PLUGINS_DIR = join(homedir(), '.gemini', 'config', 'plugins');
const TARGET_LINK = join(PLUGINS_DIR, 'agy-usage-dashboard');

mkdirSync(PLUGINS_DIR, { recursive: true });

if (existsSync(TARGET_LINK)) {
  const st = lstatSync(TARGET_LINK);
  if (st.isSymbolicLink()) {
    const current = resolve(readlinkSync(TARGET_LINK));
    if (current === PLUGIN_ROOT) {
      console.log(`[install] symlink already points to ${PLUGIN_ROOT}`);
      process.exit(0);
    }
    unlinkSync(TARGET_LINK);
  } else {
    console.error(`[install] ${TARGET_LINK} already exists and is not a symlink. Please remove or back it up manually.`);
    process.exit(1);
  }
}

symlinkSync(PLUGIN_ROOT, TARGET_LINK, 'dir');
console.log(`[install] linked ${TARGET_LINK} -> ${PLUGIN_ROOT}`);
