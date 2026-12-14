#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeConversationContext } from '../core/context-analyzer.mjs';
import { UsageLedger } from '../core/ledger.mjs';
import { SimpleMcpServer } from '../core/mcp-protocol.mjs';
import {
  DEFAULT_MODEL_PRICING,
  DEFAULT_THRESHOLDS,
  formatCompactTokens,
  loadUserSettings,
  saveUserSettings,
} from '../core/pricing.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const APP_URI = 'ui://agy-usage-dashboard/app.html';

const ledger = new UsageLedger();
const server = new SimpleMcpServer({
  name: 'agy-usage-dashboard',
  version: '1.1.0',
});

function readDashboardHtml() {
  const overridePath = process.env.AGY_USAGE_APP_HTML;
  const htmlPath =
    overridePath && existsSync(overridePath)
      ? overridePath
      : join(PLUGIN_ROOT, 'dist', 'usage-dashboard.html');
  if (!existsSync(htmlPath)) {
    return '<!DOCTYPE html><html><body><p>Dashboard bundle missing. Run npm run build.</p></body></html>';
  }
  return readFileSync(htmlPath, 'utf-8');
}

function summarizeDashboardText(dash) {
  const s = dash.summary;
  const topModels = (dash.tabs.models || [])
    .slice(0, 3)
    .map((m) => `${m.model}: $${m.cost.toFixed(4)} (${m.requests}次, ${formatCompactTokens(m.realTokens)})`)
    .join('; ');
  const topConvs = (dash.tabs.conversations || [])
    .slice(0, 3)
    .map((c) => `${c.title}: $${c.cost.toFixed(4)} (${c.requests}次)`)
    .join('; ');

  return [
    `统计范围: ${dash.range.preset}${dash.autoFallbackFrom ? `（近24小时暂无记录，已自动切换自 ${dash.autoFallbackFrom}）` : ''}`,
    `总成本: $${s.totalCost.toFixed(4)} (缓存估算节省 $${(s.cacheSavings || 0).toFixed(2)}) | 总请求数: ${s.totalRequests} | 真实消耗 Tokens: ${formatCompactTokens(s.realTokens)} | 缓存命中率: ${s.cacheHitRate}%`,
    topModels ? `主要模型: ${topModels}` : '',
    topConvs ? `主要会话: ${topConvs}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Helper for app-only tools (hidden from model): sends payload in BOTH `structuredContent`
 * and JSON-serialized `content[0].text` so the UI iframe always receives data regardless of host bridge.
 */
function appJsonResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

// 1. Register MCP App UI Resource
server.registerResource(
  {
    uri: APP_URI,
    name: 'AGY 用量统计大盘',
    description: 'CC-Switch 风格的历史 Token 用量与成本分析界面',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  () => readDashboardHtml(),
);

// 2. Global Sidebar Entrypoint Tool (called with `{}` when opened from sidebar)
server.registerTool(
  {
    name: 'open_usage_dashboard',
    title: '用量统计',
    description:
      '打开 Antigravity 历史 Token 用量与成本统计大盘，支持按时间范围、端、项目、主会话/子代理和模型维度筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        preset: {
          type: 'string',
          enum: ['today', '24h', '7d', '14d', '30d', 'all'],
          description: '快捷时间范围，默认 24h（若 24h 无数据则自动切换至 7d 或 all）',
        },
        surface: { type: 'string', description: '来源端筛选: all | app | cli | ide' },
        role: { type: 'string', description: '角色筛选: all | main | subagent' },
        project: { type: 'string', description: '项目名称筛选，默认 all' },
        model: { type: 'string', description: '模型名称筛选，默认 all' },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'global', title: '用量统计' }],
      },
    },
  },
  (args) => {
    const requestedPreset = args.preset || '24h';
    const baseQuery = {
      preset: requestedPreset,
      surface: args.surface || 'all',
      role: args.role || 'all',
      project: args.project || 'all',
      model: args.model || 'all',
      page: 1,
      pageSize: 50,
    };

    let dash = ledger.queryDashboard(baseQuery);

    // Smart auto-fallback on default sidebar open when 24h has 0 requests but historical data exists
    if (!args.preset && dash.summary.totalRequests === 0 && dash.globalStats?.totalAllTimeRequests > 0) {
      const nextPreset = dash.globalStats.total7dRequests > 0 ? '7d' : 'all';
      dash = ledger.queryDashboard({ ...baseQuery, preset: nextPreset });
      dash.autoFallbackFrom = '24h';
    }

    return {
      content: [{ type: 'text', text: summarizeDashboardText(dash) }],
      structuredContent: {
        dashboard: dash,
        settings: loadUserSettings(),
        builtinPricing: DEFAULT_MODEL_PRICING,
        defaultThresholds: DEFAULT_THRESHOLDS,
      },
    };
  },
);

// 3. Model-callable usage summary tool (renders interactive card inline in chat)
server.registerTool(
  {
    name: 'get_usage_summary',
    title: '查询历史 Token 用量',
    description:
      '查询指定时间段（当天/近24小时/近7天/近14天/近30天/全部）的 Token 消耗、缓存命中率、等效成本及模型/项目/会话排行，并在对话中展示可视化卡片。',
    inputSchema: {
      type: 'object',
      properties: {
        preset: {
          type: 'string',
          enum: ['today', '24h', '7d', '14d', '30d', 'all'],
          description: '时间范围预设，默认 today',
        },
        project: { type: 'string', description: '按项目筛选，默认 all' },
        model: { type: 'string', description: '按模型筛选，默认 all' },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
    },
  },
  (args) => {
    const dash = ledger.queryDashboard({
      preset: args.preset || 'today',
      project: args.project || 'all',
      model: args.model || 'all',
      page: 1,
      pageSize: 30,
    });
    return {
      content: [{ type: 'text', text: summarizeDashboardText(dash) }],
      structuredContent: {
        dashboard: dash,
        settings: loadUserSettings(),
        builtinPricing: DEFAULT_MODEL_PRICING,
        defaultThresholds: DEFAULT_THRESHOLDS,
      },
    };
  },
);

// 4. Model-callable active session context diagnostics tool
server.registerTool(
  {
    name: 'analyze_session_context',
    title: '诊断会话上下文大小',
    description:
      '分析当前或指定会话的上下文窗口占用、各模块构成占比、Top 大体积步骤以及派生子代理消耗。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: '目标会话 ID；留空时自动使用当前会话或最近活跃会话',
        },
      },
    },
  },
  (args) => {
    ledger.sync({ minIntervalMs: 3000 });
    const convId = String(args.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    const result = analyzeConversationContext(convId, {
      ledger,
      fallbackToLatest: !convId,
    });
    if (!result.found) {
      return {
        content: [{ type: 'text', text: '未找到匹配的本地会话日志。' }],
        structuredContent: result,
      };
    }

    const compLines = (result.composition || [])
      .map((c) => `- ${c.label}: ${formatCompactTokens(c.tokens)} (${c.percent}%)`)
      .join('\n');
    const heavyLines = (result.topHeavySteps || [])
      .slice(0, 5)
      .map(
        (s) =>
          `- #${s.stepIndex} ${s.label}${s.detail ? ` (${s.detail})` : ''}: ~${formatCompactTokens(s.tokens)} (${s.sharePercent}%)`,
      )
      .join('\n');

    const text = [
      `会话: ${result.title} (${result.currentModel})`,
      `当前上下文占用: ${formatCompactTokens(result.liveContextTokens)} / ${formatCompactTokens(result.contextWindow)} (${result.health.percent.toFixed(1)}%) - ${result.health.message}`,
      `本会话累计: $${result.sessionTotals.totalCost.toFixed(4)} (缓存估算节省 $${(result.sessionTotals.cacheSavings || 0).toFixed(2)}) | 请求 ${result.sessionTotals.requests} 次 | 缓存命中率 ${result.sessionTotals.cacheHitRate}% | 压缩 ${result.compactionCount} 次`,
      `上下文构成:\n${compLines}`,
      heavyLines ? `Top 占用步骤:\n${heavyLines}` : '',
      result.subagents?.length
        ? `派生子代理: ${result.subagents.length} 个，累计 $${result.subagentsTotals.totalCost.toFixed(4)} (${formatCompactTokens(result.subagentsTotals.realTokens)})`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: result,
    };
  },
);

// 5. App-only backend tools (hidden from model, called by the UI iframe via app.callServerTool)
const APP_ONLY_META = { ui: { visibility: ['app'] } };

server.registerTool(
  {
    name: 'app_query_dashboard',
    description: 'Query filtered historical usage dashboard data for the UI.',
    inputSchema: {
      type: 'object',
      properties: {
        preset: { type: 'string' },
        startMs: { type: 'number' },
        endMs: { type: 'number' },
        followNow: { type: 'boolean' },
        surface: { type: 'string' },
        role: { type: 'string' },
        project: { type: 'string' },
        model: { type: 'string' },
        conversationId: { type: 'string' },
        search: { type: 'string' },
        includeDeleted: { type: 'boolean' },
        page: { type: 'number' },
        pageSize: { type: 'number' },
        forceSync: { type: 'boolean' },
        autoFallback: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  (args) => {
    let dash = ledger.queryDashboard(args);
    if (args.autoFallback && dash.summary.totalRequests === 0 && dash.globalStats?.totalAllTimeRequests > 0) {
      const nextPreset = dash.globalStats.total7dRequests > 0 ? '7d' : 'all';
      dash = ledger.queryDashboard({ ...args, preset: nextPreset, autoFallback: false });
      dash.autoFallbackFrom = args.preset || '24h';
    }
    return appJsonResult({
      dashboard: dash,
      settings: loadUserSettings(),
      builtinPricing: DEFAULT_MODEL_PRICING,
      defaultThresholds: DEFAULT_THRESHOLDS,
    });
  },
);

server.registerTool(
  {
    name: 'app_get_conversation_detail',
    description: 'Fetch context composition and timeline detail for a selected conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
      },
      required: ['conversationId'],
    },
    _meta: APP_ONLY_META,
  },
  (args) => {
    const detail = analyzeConversationContext(args.conversationId, { ledger });
    return appJsonResult(detail);
  },
);

server.registerTool(
  {
    name: 'app_save_settings',
    description: 'Save custom model pricing rules and context thresholds.',
    inputSchema: {
      type: 'object',
      properties: {
        customPricing: { type: 'array' },
        thresholds: { type: 'object' },
      },
    },
    _meta: APP_ONLY_META,
  },
  (args) => {
    const saved = saveUserSettings({
      customPricing: Array.isArray(args.customPricing) ? args.customPricing : undefined,
      thresholds: args.thresholds && typeof args.thresholds === 'object' ? args.thresholds : undefined,
    });
    return appJsonResult({
      settings: saved,
      builtinPricing: DEFAULT_MODEL_PRICING,
      defaultThresholds: DEFAULT_THRESHOLDS,
    });
  },
);

server.registerTool(
  {
    name: 'app_rescan_ledger',
    description: 'Force a full rescan & compaction of all local Antigravity transcripts.',
    inputSchema: { type: 'object', properties: {} },
    _meta: APP_ONLY_META,
  },
  () => {
    const res = ledger.sync({ forceFull: true });
    return appJsonResult(res);
  },
);

server.registerTool(
  {
    name: 'app_export_usage',
    description: 'Export filtered usage records as CSV or JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['csv', 'json'] },
        preset: { type: 'string' },
        startMs: { type: 'number' },
        endMs: { type: 'number' },
        followNow: { type: 'boolean' },
        surface: { type: 'string' },
        role: { type: 'string' },
        project: { type: 'string' },
        model: { type: 'string' },
        conversationId: { type: 'string' },
        search: { type: 'string' },
        includeDeleted: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  (args) => {
    const fmt = args.format === 'json' ? 'json' : 'csv';
    const content = ledger.exportData(args, fmt);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    return appJsonResult({
      filename: `agy-usage-${stamp}.${fmt}`,
      mimeType: fmt === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8',
      content,
    });
  },
);

server.start();

// Pre-warm ledger asynchronously right after stdio listener is up so first UI click is instant
setImmediate(() => {
  try {
    ledger.sync();
  } catch {
    // ignore warm-up errors
  }
});
