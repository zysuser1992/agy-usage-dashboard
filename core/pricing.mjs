import { join } from 'node:path';
import { atomicWriteJson, resolvePluginDataDir, safeReadJson } from './paths.mjs';

/**
 * Built-in model pricing rules (USD per 1M tokens) and context window capacities.
 * Supports tiered pricing above `tierThreshold` (default 200,000 prompt tokens).
 */
export const DEFAULT_MODEL_PRICING = [
  {
    pattern: 'gemini-4-carbon*',
    label: 'Gemini 4 Carbon',
    contextWindow: 1000000,
    inputPer1M: 2.0,
    outputPer1M: 12.0,
    cacheReadPer1M: 0.2,
    tierThreshold: 200000,
    inputAboveTierPer1M: 4.0,
    outputAboveTierPer1M: 18.0,
    cacheReadAboveTierPer1M: 0.2,
  },
  {
    pattern: 'gemini-4-neon*',
    label: 'Gemini 4 Neon',
    contextWindow: 1000000,
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheReadPer1M: 0.15,
    tierThreshold: 200000,
    inputAboveTierPer1M: 3.0,
    outputAboveTierPer1M: 15.0,
    cacheReadAboveTierPer1M: 0.15,
  },
  {
    pattern: 'gemini-4-hydrogen*',
    label: 'Gemini 4 Hydrogen',
    contextWindow: 1000000,
    inputPer1M: 1.25,
    outputPer1M: 10.0,
    cacheReadPer1M: 0.125,
    tierThreshold: 200000,
    inputAboveTierPer1M: 2.5,
    outputAboveTierPer1M: 15.0,
    cacheReadAboveTierPer1M: 0.25,
  },
  {
    pattern: 'gemini-*-pro*',
    label: 'Gemini Pro',
    contextWindow: 1000000,
    inputPer1M: 1.25,
    outputPer1M: 10.0,
    cacheReadPer1M: 0.125,
    tierThreshold: 200000,
    inputAboveTierPer1M: 2.5,
    outputAboveTierPer1M: 15.0,
    cacheReadAboveTierPer1M: 0.25,
  },
  {
    pattern: '*flash-lite*',
    label: 'Gemini Flash-Lite',
    contextWindow: 1000000,
    inputPer1M: 0.1,
    outputPer1M: 0.4,
    cacheReadPer1M: 0.025,
  },
  {
    pattern: '*flash*',
    label: 'Gemini Flash',
    contextWindow: 1000000,
    inputPer1M: 0.3,
    outputPer1M: 2.5,
    cacheReadPer1M: 0.075,
  },
  {
    pattern: 'claude-opus-5*',
    label: 'Claude Opus 5',
    contextWindow: 1000000,
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cacheReadPer1M: 1.5,
  },
  {
    pattern: 'claude-opus-4-6*',
    label: 'Claude Opus 4.6',
    contextWindow: 1000000,
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cacheReadPer1M: 1.5,
  },
  {
    pattern: 'claude-opus*',
    label: 'Claude Opus',
    contextWindow: 200000,
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cacheReadPer1M: 1.5,
  },
  {
    pattern: 'claude-sonnet*',
    label: 'Claude Sonnet',
    contextWindow: 200000,
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheReadPer1M: 0.3,
  },
  {
    pattern: 'claude-*-sonnet*',
    label: 'Claude Sonnet',
    contextWindow: 200000,
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheReadPer1M: 0.3,
  },
  {
    pattern: 'claude-haiku*',
    label: 'Claude Haiku',
    contextWindow: 200000,
    inputPer1M: 0.8,
    outputPer1M: 4.0,
    cacheReadPer1M: 0.08,
  },
];

export const FALLBACK_PRICING_RULE = {
  pattern: '*',
  label: '默认模型 (Fallback)',
  contextWindow: 1000000,
  inputPer1M: 2.0,
  outputPer1M: 12.0,
  cacheReadPer1M: 0.2,
  tierThreshold: 200000,
  inputAboveTierPer1M: 4.0,
  outputAboveTierPer1M: 18.0,
  cacheReadAboveTierPer1M: 0.2,
};

export const DEFAULT_THRESHOLDS = {
  warnTokens: 200000,
  warnPercent: 65,
  dangerTokens: 500000,
  dangerPercent: 85,
};

function wildcardToRegExp(pattern) {
  const escaped = String(pattern || '*')
    .trim()
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function sanitizeNumber(v, fallback, min = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function sanitizePricingRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const pattern = String(rule.pattern || '').trim();
  if (!pattern) return null;
  const baseIn = sanitizeNumber(rule.inputPer1M, 2.0);
  const baseOut = sanitizeNumber(rule.outputPer1M, 12.0);
  const baseCache = sanitizeNumber(rule.cacheReadPer1M, 0.2);
  const hasTier =
    rule.tierThreshold !== undefined &&
    rule.tierThreshold !== null &&
    rule.tierThreshold !== '' &&
    Number(rule.tierThreshold) > 0;

  const clean = {
    pattern,
    label: String(rule.label || pattern).trim(),
    contextWindow: Math.round(sanitizeNumber(rule.contextWindow, 1000000, 1000)),
    inputPer1M: baseIn,
    outputPer1M: baseOut,
    cacheReadPer1M: baseCache,
  };

  if (hasTier) {
    clean.tierThreshold = Math.round(sanitizeNumber(rule.tierThreshold, 200000, 1000));
    clean.inputAboveTierPer1M = sanitizeNumber(rule.inputAboveTierPer1M, baseIn);
    clean.outputAboveTierPer1M = sanitizeNumber(rule.outputAboveTierPer1M, baseOut);
    clean.cacheReadAboveTierPer1M = sanitizeNumber(rule.cacheReadAboveTierPer1M, baseCache);
  }
  return clean;
}

export function getSettingsPath(dataDir = resolvePluginDataDir()) {
  return join(dataDir, 'settings.json');
}

export function loadUserSettings(dataDir = resolvePluginDataDir()) {
  const raw = safeReadJson(getSettingsPath(dataDir), {});
  const customRules = Array.isArray(raw?.customPricing)
    ? raw.customPricing.map(sanitizePricingRule).filter(Boolean)
    : [];

  const thresholds = {
    warnTokens: Math.round(sanitizeNumber(raw?.thresholds?.warnTokens, DEFAULT_THRESHOLDS.warnTokens, 1000)),
    warnPercent: sanitizeNumber(raw?.thresholds?.warnPercent, DEFAULT_THRESHOLDS.warnPercent, 1),
    dangerTokens: Math.round(sanitizeNumber(raw?.thresholds?.dangerTokens, DEFAULT_THRESHOLDS.dangerTokens, 1000)),
    dangerPercent: sanitizeNumber(raw?.thresholds?.dangerPercent, DEFAULT_THRESHOLDS.dangerPercent, 1),
  };

  return {
    customPricing: customRules,
    thresholds,
    updatedAt: raw?.updatedAt || null,
  };
}

export function saveUserSettings(patch = {}, dataDir = resolvePluginDataDir()) {
  const current = loadUserSettings(dataDir);
  const nextCustom = Array.isArray(patch.customPricing)
    ? patch.customPricing.map(sanitizePricingRule).filter(Boolean)
    : current.customPricing;

  const nextThresholds = patch.thresholds
    ? {
        warnTokens: Math.round(
          sanitizeNumber(patch.thresholds.warnTokens, current.thresholds.warnTokens, 1000),
        ),
        warnPercent: sanitizeNumber(patch.thresholds.warnPercent, current.thresholds.warnPercent, 1),
        dangerTokens: Math.round(
          sanitizeNumber(patch.thresholds.dangerTokens, current.thresholds.dangerTokens, 1000),
        ),
        dangerPercent: sanitizeNumber(patch.thresholds.dangerPercent, current.thresholds.dangerPercent, 1),
      }
    : current.thresholds;

  const saved = {
    customPricing: nextCustom,
    thresholds: nextThresholds,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(getSettingsPath(dataDir), saved, true);
  return saved;
}

export function matchPricingRule(model, settings = null) {
  const modelId = String(model || 'unknown').trim().toLowerCase();
  const customRules = settings?.customPricing || [];

  for (const rule of customRules) {
    if (rule.pattern.toLowerCase() === modelId) return { ...rule, source: 'custom' };
  }
  for (const rule of customRules) {
    if (wildcardToRegExp(rule.pattern).test(modelId)) return { ...rule, source: 'custom' };
  }

  for (const rule of DEFAULT_MODEL_PRICING) {
    if (wildcardToRegExp(rule.pattern).test(modelId)) return { ...rule, source: 'builtin' };
  }

  return { ...FALLBACK_PRICING_RULE, source: 'fallback' };
}

/**
 * Calculates USD cost, estimated Prompt Caching savings, and active rates for a single step.
 */
export function calculateStepCost({ inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, model = '' }, settings = null) {
  const rule = matchPricingRule(model, settings);
  const inTok = Math.max(0, Number(inputTokens) || 0);
  const outTok = Math.max(0, Number(outputTokens) || 0);
  const cacheTok = Math.max(0, Number(cacheReadTokens) || 0);
  const contextTokens = inTok + cacheTok;

  const isHighTier = Boolean(rule.tierThreshold && contextTokens > rule.tierThreshold);
  const inRate = isHighTier ? (rule.inputAboveTierPer1M ?? rule.inputPer1M) : rule.inputPer1M;
  const outRate = isHighTier ? (rule.outputAboveTierPer1M ?? rule.outputPer1M) : rule.outputPer1M;
  const cacheRate = isHighTier ? (rule.cacheReadAboveTierPer1M ?? rule.cacheReadPer1M) : rule.cacheReadPer1M;

  const inputCost = (inTok * inRate) / 1_000_000;
  const outputCost = (outTok * outRate) / 1_000_000;
  const cacheCost = (cacheTok * cacheRate) / 1_000_000;
  const totalCost = inputCost + outputCost + cacheCost;
  const cacheSavings = Math.max(0, (cacheTok * (inRate - cacheRate)) / 1_000_000);

  return {
    cost: totalCost,
    inputCost,
    outputCost,
    cacheCost,
    cacheSavings,
    isHighTier,
    contextWindow: rule.contextWindow || 1_000_000,
    ruleLabel: rule.label,
    ruleSource: rule.source,
    rates: { inRate, outRate, cacheRate },
  };
}

export function evaluateContextHealth(contextTokens, contextWindow, thresholds = DEFAULT_THRESHOLDS) {
  const limit = Math.max(1, Number(contextWindow) || 1_000_000);
  const used = Math.max(0, Number(contextTokens) || 0);
  const percent = (used / limit) * 100;

  const t = thresholds || DEFAULT_THRESHOLDS;
  const effectiveDangerTokens = Math.min(limit, t.dangerTokens || Infinity);
  const effectiveWarnTokens = Math.min(limit, t.warnTokens || Infinity);

  const byTokenWarn = limit > 250_000 && used >= effectiveWarnTokens;
  const byTokenDanger = limit > 250_000 && used >= effectiveDangerTokens;

  if (percent >= t.dangerPercent || byTokenDanger) {
    return {
      level: 'danger',
      percent,
      message: `上下文已达 ${formatCompactTokens(used)}（${percent.toFixed(1)}%），建议执行 /compact 压缩上下文以降低延迟与成本`,
    };
  }
  if (percent >= t.warnPercent || byTokenWarn) {
    return {
      level: 'warn',
      percent,
      message:
        limit > 250_000 && used >= 200_000 && percent < t.warnPercent
          ? `上下文已超过 200K（当前 ${formatCompactTokens(used)}），已进入长上下文高阶计费区间`
          : `上下文占用已达 ${percent.toFixed(1)}%（${formatCompactTokens(used)}），可适时使用 /compact 整理上下文`,
    };
  }
  return {
    level: 'ok',
    percent,
    message: '上下文容量健康',
  };
}

export function formatCompactTokens(n) {
  const val = Number(n) || 0;
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 1_000) return `${(val / 1_000).toFixed(1)}K`;
  return `${Math.round(val)}`;
}
