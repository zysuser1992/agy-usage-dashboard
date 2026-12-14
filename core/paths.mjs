import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const PLUGIN_ID = 'agy-usage-dashboard';

const SURFACE_META = {
  antigravity: { id: 'app', label: 'Antigravity', shortLabel: 'App' },
  'antigravity-cli': { id: 'cli', label: 'Antigravity CLI', shortLabel: 'CLI' },
  'antigravity-ide': { id: 'ide', label: 'Antigravity IDE', shortLabel: 'IDE' },
};

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function classifyAppDirName(dirName) {
  const lower = String(dirName || '').toLowerCase();
  if (SURFACE_META[lower]) return SURFACE_META[lower];
  if (lower.includes('cli')) return { id: 'cli', label: dirName, shortLabel: 'CLI' };
  if (lower.includes('ide')) return { id: 'ide', label: dirName, shortLabel: 'IDE' };
  return { id: 'app', label: dirName || 'Antigravity', shortLabel: 'App' };
}

/**
 * Discovers all Antigravity surfaces on the local machine that contain a `brain/` directory.
 * Supports `AGY_USAGE_GEMINI_ROOT` for isolated testing.
 */
export function discoverSurfaces() {
  const seenBrainReal = new Set();
  const surfaces = [];

  const addCandidate = (appDataDir) => {
    if (!appDataDir || !isAbsolute(appDataDir)) return;
    const brainDir = join(appDataDir, 'brain');
    if (!existsSync(brainDir)) return;
    const realBrain = safeRealpath(brainDir);
    if (seenBrainReal.has(realBrain)) return;
    seenBrainReal.add(realBrain);

    const dirName = basename(appDataDir);
    const meta = classifyAppDirName(dirName);
    surfaces.push({
      surfaceId: meta.id,
      surfaceLabel: meta.label,
      shortLabel: meta.shortLabel,
      dirName,
      appDataDir: resolve(appDataDir),
      brainDir: resolve(brainDir),
      annotationsDir: join(resolve(appDataDir), 'annotations'),
    });
  };

  if (process.env.AGY_USAGE_GEMINI_ROOT) {
    const root = resolve(process.env.AGY_USAGE_GEMINI_ROOT);
    let entries = [];
    try {
      entries = readdirSync(root);
    } catch {
      entries = [];
    }
    for (const name of entries.sort()) {
      addCandidate(join(root, name));
    }
    if (existsSync(join(root, 'brain'))) {
      addCandidate(root);
    }
    return surfaces;
  }

  // Host-provided app data dir (Sidecar env)
  const sidecarDir = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (sidecarDir && isAbsolute(sidecarDir.trim())) {
    addCandidate(sidecarDir.trim());
  }

  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir && isAbsolute(execDataDir.trim())) {
    for (let d = resolve(execDataDir.trim()); d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        addCandidate(dirname(d));
        break;
      }
    }
  }

  // Standard ~/.gemini/* surfaces
  const geminiRoot = join(homedir(), '.gemini');
  let names = [];
  try {
    names = readdirSync(geminiRoot);
  } catch {
    names = [];
  }

  // Prioritize antigravity, antigravity-cli, antigravity-ide, then any other dir with brain/
  const ordered = [
    ...['antigravity', 'antigravity-cli', 'antigravity-ide'].filter((n) => names.includes(n)),
    ...names.filter((n) => !['antigravity', 'antigravity-cli', 'antigravity-ide'].includes(n)).sort(),
  ];

  for (const name of ordered) {
    if (name === 'config') continue;
    addCandidate(join(geminiRoot, name));
  }

  return surfaces;
}

/**
 * Resolves a single canonical persistent storage directory shared across
 * both the Sidecar Aux Pane process and the MCP Server process.
 */
export function resolvePluginDataDir() {
  if (process.env.AGY_USAGE_DATA_DIR) {
    const dir = resolve(process.env.AGY_USAGE_DATA_DIR);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  const geminiRoot = process.env.AGY_USAGE_GEMINI_ROOT
    ? resolve(process.env.AGY_USAGE_GEMINI_ROOT)
    : join(homedir(), '.gemini');

  const preferredAppRoot = existsSync(join(geminiRoot, 'antigravity'))
    ? join(geminiRoot, 'antigravity')
    : geminiRoot;

  const dataDir = join(preferredAppRoot, 'plugin_data', PLUGIN_ID);
  mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

export function safeReadJson(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function atomicWriteJson(filePath, value, pretty = true) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    const text = pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value);
    writeFileSync(tmpPath, text, 'utf-8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}
