import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { discoverSurfaces } from './paths.mjs';
import { calculateStepCost, evaluateContextHealth, loadUserSettings, matchPricingRule } from './pricing.mjs';
import { cleanUserTitleFromInput, readAnnotationTitle, readSwarmChildLinks, statFile } from './parser.mjs';

/**
 * Estimates token count from UTF-8 text when exact tokenizer metrics aren't present on non-model steps.
 * ASCII/code averages ~3.8 bytes/token; CJK averages ~1.8 chars (~5.4 UTF-8 bytes) per 1-1.5 tokens.
 */
export function estimateTextTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  const byteLen = Buffer.byteLength(text, 'utf-8');
  return Math.max(1, Math.round(byteLen / 3.6));
}

function unquoteVal(val) {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      s = JSON.parse(s);
    } catch {
      s = s.slice(1, -1);
    }
  }
  return String(s || '');
}

function summarizeToolCall(tc) {
  if (!tc || typeof tc !== 'object') return { name: 'tool', target: '' };
  const name = String(tc.name || 'tool');
  const args = tc.args || {};
  if (args.Path || args.TargetFile) {
    const p = unquoteVal(args.Path || args.TargetFile);
    return { name, target: basename(p) || p };
  }
  if (args.CommandLine) {
    const cmd = unquoteVal(args.CommandLine).replace(/\s+/g, ' ').trim();
    return { name, target: cmd.length > 36 ? `${cmd.slice(0, 36)}…` : cmd };
  }
  if (args.query) {
    const q = unquoteVal(args.query);
    return { name, target: q.length > 32 ? `${q.slice(0, 32)}…` : q };
  }
  if (args.Role || args.TypeName) {
    return { name, target: unquoteVal(args.Role || args.TypeName) };
  }
  if (args.focus) {
    return { name, target: unquoteVal(args.focus) };
  }
  return { name, target: '' };
}

/**
 * Locates a conversation's brain directory across all discovered Antigravity surfaces.
 * If `conversationId` is empty, optionally picks the most recently active conversation.
 */
export function locateConversationOnDisk(conversationId, { fallbackToLatest = false } = {}) {
  const surfaces = discoverSurfaces();
  if (conversationId) {
    for (const surface of surfaces) {
      const convDir = join(surface.brainDir, conversationId);
      const transcriptPath = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(transcriptPath)) {
        const fullPath = join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
        return {
          conversationId,
          surface,
          convDir,
          transcriptPath,
          transcriptFullPath: existsSync(fullPath) ? fullPath : transcriptPath,
        };
      }
    }
  }

  if (!fallbackToLatest) return null;

  // Fallback: pick conversation with newest transcript.jsonl mtime across surfaces
  let best = null;
  for (const surface of surfaces) {
    let entries = [];
    try {
      entries = readDirNamesSafe(surface.brainDir);
    } catch {
      entries = [];
    }
    for (const id of entries) {
      const convDir = join(surface.brainDir, id);
      const transcriptPath = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      const st = statFile(transcriptPath);
      if (!st.exists) continue;
      if (!best || st.mtimeMs > best.mtimeMs) {
        const fullPath = join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
        best = {
          conversationId: id,
          surface,
          convDir,
          transcriptPath,
          transcriptFullPath: existsSync(fullPath) ? fullPath : transcriptPath,
          mtimeMs: st.mtimeMs,
        };
      }
    }
  }
  return best;
}

import { readdirSync } from 'node:fs';
function readDirNamesSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// In-memory LRU cache keyed by conversationId so 1.5s Sidecar polling is instant when file unchanged
const analysisCache = new Map();

/**
 * Performs deep context window diagnostics for a single conversation:
 * - Current context occupancy (billed prompt + live pending delta)
 * - Model window limit & health level ('ok' | 'warn' | 'danger' + /compact guidance)
 * - Step-by-step context growth curve with automatic /compact event detection
 * - 4-bucket Context Composition Breakdown (System & Tools Baseline / User Inputs / Model Outputs / Tool Results)
 * - Top Heavy Steps ranking (pinpointing which tool calls / outputs consumed the most tokens)
 * - Linked Subagents consumption breakdown
 */
export function analyzeConversationContext(conversationId, { ledger = null, fallbackToLatest = false } = {}) {
  const located = locateConversationOnDisk(conversationId, { fallbackToLatest });
  const settings = loadUserSettings();

  if (!located) {
    return {
      found: false,
      conversationId: conversationId || null,
      settings,
    };
  }

  const targetPath = located.transcriptFullPath || located.transcriptPath;
  const st = statFile(targetPath);
  const settingsStamp = settings.updatedAt || 'default';
  const cacheKey = located.conversationId;
  const etag = `${located.conversationId}:${st.ino}:${st.size}:${Math.round(st.mtimeMs)}:${settingsStamp}`;

  const cached = analysisCache.get(cacheKey);
  if (cached && cached.etag === etag) {
    // Refresh subagent summary from ledger if ledger was passed
    const subagentInfo = collectSubagentsSummary(located, cached.rawChildIds, ledger, settings);
    return {
      ...cached.payload,
      ...subagentInfo,
      etag: `${etag}:${subagentInfo.subagentsEtag}`,
    };
  }

  let rawText = '';
  try {
    // Cap full parse at 32 MB safety ceiling; for ultra-large files fall back to compact transcript.jsonl
    const pathToRead =
      st.size > 32 * 1024 * 1024 && located.transcriptPath !== targetPath
        ? located.transcriptPath
        : targetPath;
    rawText = readFileSync(pathToRead, 'utf-8');
  } catch {
    return { found: false, conversationId: located.conversationId, settings };
  }

  const rawSteps = [];
  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') rawSteps.push(obj);
    } catch {
      // ignore torn trailing line
    }
  }

  let title = readAnnotationTitle(located.surface.annotationsDir, located.conversationId);
  let currentModel = 'unknown';

  const timeline = [];
  const stepItems = []; // Every step annotated with estimated or exact token impact for composition & top-heavy
  const childMap = new Map(); // childId -> { role, agentType }

  // Include swarm workers if this conversation is a swarm coordinator
  for (const link of readSwarmChildLinks(located.convDir, located.conversationId)) {
    childMap.set(link.childConversationId.toLowerCase(), link);
  }

  let pendingToolCalls = [];
  let pendingToolCursor = 0;

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCost = 0;
  let totalCacheSavings = 0;
  let compactionCount = 0;
  let lastCompactionTimelineIdx = -1;
  let lastCompactionRawIdx = 0;

  let firstUserTokensBeforeFirstPlanner = 0;
  let seenFirstPlanner = false;
  let systemBaselineTokens = 0;
  let pendingDeltaTokens = 0; // Unbilled tokens accumulated AFTER the latest PLANNER_RESPONSE

  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i];
    const stepIdx = Number.isInteger(s.step_index) ? s.step_index : i;

    if (s.type === 'USER_INPUT') {
      if (!title && typeof s.content === 'string') {
        title = cleanUserTitleFromInput(s.content);
      }
      const userReqText = extractCleanUserContent(s.content);
      const mediaCount = Array.isArray(s.media) ? s.media.length : 0;
      // Images typically tokenize around ~258-768 tokens each in Gemini vision
      const estTokens = estimateTextTokens(userReqText) + mediaCount * 512;

      if (!seenFirstPlanner) {
        firstUserTokensBeforeFirstPlanner += estTokens;
      } else {
        pendingDeltaTokens += estTokens;
      }

      const preview = userReqText.replace(/\s+/g, ' ').trim().slice(0, 44);
      stepItems.push({
        rawIdx: i,
        stepIndex: stepIdx,
        category: 'user',
        label: mediaCount > 0 ? `用户输入 (含 ${mediaCount} 个附件)` : '用户输入',
        detail: preview || '消息输入',
        tokens: estTokens,
        timestamp: s.created_at || null,
      });

      pendingToolCalls = [];
      pendingToolCursor = 0;
      continue;
    }

    if (s.source === 'MODEL' && s.type === 'GENERIC') {
      const paired =
        pendingToolCursor < pendingToolCalls.length ? pendingToolCalls[pendingToolCursor] : null;
      pendingToolCursor += 1;

      const summary = paired ? summarizeToolCall(paired) : { name: 'tool_output', target: '' };
      const estTokens = estimateTextTokens(s.content || '');
      pendingDeltaTokens += estTokens;

      // Detect invoke_subagent child conversation ID
      if (paired && paired.name === 'invoke_subagent' && typeof s.content === 'string') {
        const m = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(s.content);
        if (m && m[1].toLowerCase() !== located.conversationId.toLowerCase()) {
          const cid = m[1].toLowerCase();
          childMap.set(cid, {
            childConversationId: cid,
            parentConversationId: located.conversationId,
            role: unquoteVal(paired.args?.Role || paired.args?.TypeName || 'Subagent'),
            agentType: unquoteVal(paired.args?.TypeName || 'subagent'),
          });
        }
      }

      stepItems.push({
        rawIdx: i,
        stepIndex: stepIdx,
        category: 'tool',
        toolName: summary.name,
        label: summary.name,
        detail: summary.target || `Step #${stepIdx}`,
        tokens: estTokens,
        timestamp: s.created_at || null,
      });
      continue;
    }

    const hasTokens =
      s.type === 'PLANNER_RESPONSE' ||
      s.input_tokens !== undefined ||
      s.output_tokens !== undefined ||
      s.cache_read_tokens !== undefined;

    if (s.source === 'MODEL' && hasTokens) {
      const inTok = Math.max(0, Number(s.input_tokens) || 0);
      const cacheTok = Math.max(0, Number(s.cache_read_tokens) || 0);
      const cacheWriteTok = Math.max(0, Number(s.cache_creation_tokens ?? s.cache_write_tokens) || 0);
      const outTok = Math.max(0, Number(s.output_tokens) || 0);
      if (inTok === 0 && cacheTok === 0 && outTok === 0) continue;

      if (s.model) currentModel = s.model;
      const promptContext = inTok + cacheTok + cacheWriteTok;

      if (!seenFirstPlanner) {
        seenFirstPlanner = true;
        systemBaselineTokens = Math.max(0, promptContext - firstUserTokensBeforeFirstPlanner);
      }

      // Detect /compact context drop (>15% and >8,000 token reduction vs previous model step)
      const prevPoint = timeline.length > 0 ? timeline[timeline.length - 1] : null;
      let compacted = false;
      if (prevPoint && prevPoint.contextTokens > 20_000 && promptContext < prevPoint.contextTokens * 0.85) {
        compacted = true;
        compactionCount += 1;
        lastCompactionTimelineIdx = timeline.length;
        lastCompactionRawIdx = i;
      }

      const costInfo = calculateStepCost(
        {
          inputTokens: inTok,
          outputTokens: outTok,
          cacheReadTokens: cacheTok + cacheWriteTok,
          model: currentModel,
        },
        settings,
      );

      totalInputTokens += inTok;
      totalOutputTokens += outTok;
      totalCacheReadTokens += cacheTok + cacheWriteTok;
      totalCost += costInfo.cost;
      totalCacheSavings += costInfo.cacheSavings;

      // Reset pendingDeltaTokens: this PLANNER_RESPONSE already incorporates all prior steps into `promptContext`,
      // and its own `outTok` becomes the start of the delta toward the *next* turn.
      pendingDeltaTokens = outTok;

      const toolCalls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      pendingToolCalls = toolCalls;
      pendingToolCursor = 0;

      const toolSummaryText = toolCalls.length
        ? toolCalls
            .slice(0, 3)
            .map((t) => t?.name)
            .filter(Boolean)
            .join(', ') + (toolCalls.length > 3 ? ` +${toolCalls.length - 3}` : '')
        : '文本回复';

      timeline.push({
        stepIndex: stepIdx,
        timestamp: s.created_at || null,
        model: currentModel,
        contextTokens: promptContext,
        afterOutputTokens: promptContext + outTok,
        inputTokens: inTok,
        cacheReadTokens: cacheTok + cacheWriteTok,
        outputTokens: outTok,
        cost: costInfo.cost,
        isHighTier: costInfo.isHighTier,
        compacted,
        toolSummary: toolSummaryText,
      });

      stepItems.push({
        rawIdx: i,
        stepIndex: stepIdx,
        category: 'model',
        label: '模型思考与输出',
        detail: toolSummaryText,
        tokens: outTok,
        timestamp: s.created_at || null,
      });
    }
  }

  const latestPoint = timeline.length > 0 ? timeline[timeline.length - 1] : null;
  const billedContextTokens = latestPoint ? latestPoint.contextTokens : 0;
  const liveContextTokens = seenFirstPlanner
    ? billedContextTokens + pendingDeltaTokens
    : firstUserTokensBeforeFirstPlanner;

  const pricingRule = matchPricingRule(currentModel, settings);
  const contextWindow = pricingRule.contextWindow || 1_000_000;
  const health = evaluateContextHealth(liveContextTokens, contextWindow, settings.thresholds);

  // Compute 4-bucket composition over active context window (since last compaction if compacted)
  let userSum = 0;
  let modelSum = 0;
  let toolSum = 0;
  for (const item of stepItems) {
    if (lastCompactionTimelineIdx >= 0 && item.rawIdx < lastCompactionRawIdx) continue;
    if (item.category === 'user') userSum += item.tokens;
    else if (item.category === 'model') modelSum += item.tokens;
    else if (item.category === 'tool') toolSum += item.tokens;
  }

  // If compacted, the compacted history + system prompt sits in the post-compaction prompt base
  const postCompactPromptBase =
    lastCompactionTimelineIdx >= 0 ? timeline[lastCompactionTimelineIdx].contextTokens : systemBaselineTokens;

  // Keep exact tokenizer output_tokens unscaled; only scale byte-estimated user & tool buckets
  const compSystem = Math.round(Math.min(liveContextTokens, postCompactPromptBase));
  const targetDynamic = Math.max(0, liveContextTokens - compSystem);
  const compModel = Math.round(Math.min(targetDynamic, modelSum));
  const remainingForEstimated = Math.max(0, targetDynamic - compModel);
  const rawEstimatedSum = userSum + toolSum;
  const scale = rawEstimatedSum > 0 ? remainingForEstimated / rawEstimatedSum : 1;

  const compUser = Math.round(userSum * scale);
  const compTool = Math.max(0, remainingForEstimated - compUser);
  const compDenom = Math.max(1, liveContextTokens);

  const composition = [
    {
      key: 'system',
      label: lastCompactionTimelineIdx >= 0 ? '系统基线与压缩摘要' : '系统提示词与工具基线',
      tokens: compSystem,
      percent: Number(((compSystem / compDenom) * 100).toFixed(1)),
    },
    {
      key: 'tool',
      label: '工具执行返回',
      tokens: compTool,
      percent: Number(((compTool / compDenom) * 100).toFixed(1)),
    },
    {
      key: 'model',
      label: '模型思考与输出',
      tokens: compModel,
      percent: Number(((compModel / compDenom) * 100).toFixed(1)),
    },
    {
      key: 'user',
      label: '用户输入与附件',
      tokens: compUser,
      percent: Number(((compUser / compDenom) * 100).toFixed(1)),
    },
  ];

  // Top 6 largest individual steps in active window (excluding trivial <100 tok steps)
  const topHeavySteps = [...stepItems]
    .filter((it) => it.tokens >= 80 && (lastCompactionTimelineIdx < 0 || it.rawIdx >= lastCompactionRawIdx))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 6)
    .map((it) => ({
      stepIndex: it.stepIndex,
      category: it.category,
      label: it.label,
      detail: it.detail,
      tokens: Math.round(it.tokens * (it.category === 'model' ? 1 : scale || 1)),
      sharePercent: Number(
        (((it.tokens * (it.category === 'model' ? 1 : scale || 1)) / compDenom) * 100).toFixed(1),
      ),
      timestamp: it.timestamp,
    }));

  const realTokens = totalInputTokens + totalOutputTokens + totalCacheReadTokens;
  const cacheDenom = totalInputTokens + totalCacheReadTokens;
  const cacheHitRate = cacheDenom > 0 ? Number(((totalCacheReadTokens / cacheDenom) * 100).toFixed(1)) : 0;

  const basePayload = {
    found: true,
    conversationId: located.conversationId,
    title: title || `会话 ${located.conversationId.slice(0, 8)}`,
    surfaceId: located.surface.surfaceId,
    surfaceLabel: located.surface.surfaceLabel,
    currentModel,
    modelLabel: pricingRule.label,
    contextWindow,
    billedContextTokens,
    liveContextTokens,
    pendingDeltaTokens: Math.max(0, liveContextTokens - billedContextTokens),
    isHighTier: Boolean(pricingRule.tierThreshold && liveContextTokens > pricingRule.tierThreshold),
    tierThreshold: pricingRule.tierThreshold || null,
    health,
    compactionCount,
    sessionTotals: {
      requests: timeline.length,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens: totalCacheReadTokens,
      realTokens,
      cacheHitRate,
      totalCost: Number(totalCost.toFixed(6)),
      cacheSavings: Number(totalCacheSavings.toFixed(6)),
    },
    latestStep: latestPoint,
    timeline,
    composition,
    topHeavySteps,
    updatedAt: st.mtimeMs ? new Date(st.mtimeMs).toISOString() : new Date().toISOString(),
  };

  const rawChildIds = [...childMap.values()];
  if (analysisCache.size > 64) {
    analysisCache.delete(analysisCache.keys().next().value);
  }
  analysisCache.set(cacheKey, { etag, payload: basePayload, rawChildIds });

  const subagentInfo = collectSubagentsSummary(located, rawChildIds, ledger, settings);
  return {
    ...basePayload,
    ...subagentInfo,
    etag: `${etag}:${subagentInfo.subagentsEtag}`,
  };
}

function extractCleanUserContent(raw) {
  if (typeof raw !== 'string') return '';
  const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  if (m) return m[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

function collectSubagentsSummary(located, rawChildLinks, ledger, settings) {
  // Combine links discovered in transcript + any children recorded in ledger
  const linksById = new Map();
  for (const l of rawChildLinks || []) {
    linksById.set(l.childConversationId.toLowerCase(), l);
  }
  if (ledger) {
    for (const conv of ledger.getChildConversations(located.conversationId)) {
      const id = conv.conversationId.toLowerCase();
      if (!linksById.has(id)) {
        linksById.set(id, {
          childConversationId: conv.conversationId,
          parentConversationId: located.conversationId,
          role: conv.subagentRole || conv.title || 'Subagent',
          agentType: 'subagent',
        });
      }
    }
  }

  const subagents = [];
  let subTotalCost = 0;
  let subTotalTokens = 0;
  let subTotalRequests = 0;

  for (const link of linksById.values()) {
    // Prefer ledger summary if already synced; otherwise quick-inspect child transcript on disk
    const ledgerSummary = ledger ? ledger.getConversationQuickStats(link.childConversationId, settings) : null;
    if (ledgerSummary && ledgerSummary.requests > 0) {
      subagents.push({
        conversationId: link.childConversationId,
        role: link.role,
        agentType: link.agentType,
        model: ledgerSummary.lastModel,
        requests: ledgerSummary.requests,
        peakContextTokens: ledgerSummary.lastContextTokens,
        realTokens: ledgerSummary.realTokens,
        cost: ledgerSummary.totalCost,
        updatedAt: ledgerSummary.updatedAt,
      });
      subTotalCost += ledgerSummary.totalCost;
      subTotalTokens += ledgerSummary.realTokens;
      subTotalRequests += ledgerSummary.requests;
      continue;
    }

    // Fallback direct disk read for brand-new subagent not yet flushed into ledger tick
    const childLoc = locateConversationOnDisk(link.childConversationId);
    if (!childLoc) continue;
    try {
      const text = readFileSync(childLoc.transcriptPath, 'utf-8');
      let reqs = 0;
      let lastModel = 'unknown';
      let lastCtx = 0;
      let realTok = 0;
      let cost = 0;
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        if (obj?.source === 'MODEL' && (obj.type === 'PLANNER_RESPONSE' || obj.input_tokens !== undefined)) {
          const inT = Math.max(0, Number(obj.input_tokens) || 0);
          const caT = Math.max(0, Number(obj.cache_read_tokens) || 0);
          const ouT = Math.max(0, Number(obj.output_tokens) || 0);
          if (inT === 0 && caT === 0 && ouT === 0) continue;
          reqs += 1;
          if (obj.model) lastModel = obj.model;
          lastCtx = inT + caT;
          realTok += inT + caT + ouT;
          cost += calculateStepCost(
            { inputTokens: inT, outputTokens: ouT, cacheReadTokens: caT, model: lastModel },
            settings,
          ).cost;
        }
      }
      if (reqs > 0) {
        subagents.push({
          conversationId: link.childConversationId,
          role: link.role,
          agentType: link.agentType,
          model: lastModel,
          requests: reqs,
          peakContextTokens: lastCtx,
          realTokens: realTok,
          cost,
          updatedAt: null,
        });
        subTotalCost += cost;
        subTotalTokens += realTok;
        subTotalRequests += reqs;
      }
    } catch {
      // ignore
    }
  }

  subagents.sort((a, b) => b.cost - a.cost || b.realTokens - a.realTokens);

  return {
    subagents,
    subagentsTotals: {
      count: subagents.length,
      requests: subTotalRequests,
      realTokens: subTotalTokens,
      totalCost: Number(subTotalCost.toFixed(6)),
    },
    subagentsEtag: `${subagents.length}:${subTotalRequests}:${subTotalTokens}`,
  };
}
