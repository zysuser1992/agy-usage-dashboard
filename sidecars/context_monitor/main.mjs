import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';

import { analyzeConversationContext } from '../../core/context-analyzer.mjs';
import { UsageLedger } from '../../core/ledger.mjs';
import {
  DEFAULT_MODEL_PRICING,
  DEFAULT_THRESHOLDS,
  loadUserSettings,
  saveUserSettings,
} from '../../core/pricing.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ledger = new UsageLedger();
const app = new SidecarApp();

const STATIC_ASSETS = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));

for (const [route, [file, contentType]] of Object.entries(STATIC_ASSETS)) {
  app.api(
    route,
    () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }),
    'GET',
  );
}

app.api(
  '/api/context',
  (data) => {
    const convId = String(data?.conversationId || app.config?.conversationId || '').trim();
    const force = data?.force === '1' || data?.force === 'true';
    try {
      ledger.sync({ minIntervalMs: force ? 0 : 10000 });
    } catch {
      // keep serving direct transcript analysis even if ledger sync hits transient lock
    }
    const result = analyzeConversationContext(convId, {
      ledger,
      fallbackToLatest: !convId,
    });
    if (result.found && data?.etag && data.etag === result.etag && !force) {
      return { unchanged: true, etag: result.etag, conversationId: result.conversationId };
    }
    return result;
  },
  'GET',
);

app.api(
  '/api/settings',
  () => ({
    settings: loadUserSettings(),
    builtinPricing: DEFAULT_MODEL_PRICING,
    defaultThresholds: DEFAULT_THRESHOLDS,
  }),
  'GET',
);

app.api(
  '/api/settings',
  (data) => {
    const saved = saveUserSettings({
      customPricing: Array.isArray(data?.customPricing) ? data.customPricing : undefined,
      thresholds: data?.thresholds && typeof data.thresholds === 'object' ? data.thresholds : undefined,
    });
    return {
      ok: true,
      settings: saved,
      builtinPricing: DEFAULT_MODEL_PRICING,
      defaultThresholds: DEFAULT_THRESHOLDS,
    };
  },
  'POST',
);

app.run();
