import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, discoverSurfaces, resolvePluginDataDir, safeReadJson } from './paths.mjs';
import { calculateStepCost, loadUserSettings } from './pricing.mjs';
import {
  processTranscriptSteps,
  readAnnotationTitle,
  readJsonlIncremental,
  readSwarmChildLinks,
  statFile,
} from './parser.mjs';

const LEDGER_VERSION = 1;

function convKeyOf(surfaceId, conversationId) {
  return `${surfaceId}:${conversationId}`;
}

function stepKeyOf(convKey, stepIndex) {
  return `${convKey}#${stepIndex}`;
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function atomicWriteText(filePath, text) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, text, 'utf-8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Persistent incremental usage ledger shared across Sidecar & MCP Server.
 *
 * On-disk files inside `dataDir`:
 * - `ledger_state.json`: conversation metadata, file watermarks, and parent-child links
 * - `usage_steps.jsonl`: compacted/append-only lightweight step records (no chat content stored)
 */
export class UsageLedger {
  constructor(dataDir = resolvePluginDataDir()) {
    this.dataDir = dataDir;
    this.statePath = join(dataDir, 'ledger_state.json');
    this.stepsPath = join(dataDir, 'usage_steps.jsonl');
    this.conversations = new Map();
    this.watermarks = new Map();
    this.stepsByKey = new Map();
    this.childLinks = new Map();
    this.loaded = false;
    this.lastSyncAt = 0;
    this.lastStepsMtimeMs = 0;
    this.lastStateMtimeMs = 0;
    this.rawStepLineCount = 0;
  }

  loadFromDisk({ force = false } = {}) {
    const stateSt = statFile(this.statePath);
    const stepsSt = statFile(this.stepsPath);
    if (
      this.loaded &&
      !force &&
      stateSt.mtimeMs === this.lastStateMtimeMs &&
      stepsSt.mtimeMs === this.lastStepsMtimeMs
    ) {
      return;
    }

    this.conversations.clear();
    this.watermarks.clear();
    this.stepsByKey.clear();
    this.childLinks.clear();
    this.rawStepLineCount = 0;

    const savedState = safeReadJson(this.statePath, null);
    if (savedState && savedState.version === LEDGER_VERSION) {
      for (const [k, v] of Object.entries(savedState.conversations || {})) {
        this.conversations.set(k, v);
      }
      for (const [k, v] of Object.entries(savedState.watermarks || {})) {
        this.watermarks.set(k, v);
      }
      for (const [k, v] of Object.entries(savedState.childLinks || {})) {
        this.childLinks.set(k, v);
      }
    }

    if (existsSync(this.stepsPath)) {
      try {
        const raw = readFileSync(this.stepsPath, 'utf-8');
        for (const line of raw.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          this.rawStepLineCount += 1;
          try {
            const rec = JSON.parse(trimmed);
            if (!rec || !rec.convKey || rec.stepIndex === undefined) continue;
            if (rec._op === 'latency') {
              const existing = this.stepsByKey.get(stepKeyOf(rec.convKey, rec.stepIndex));
              if (existing) {
                existing.durationSec = rec.durationSec;
                existing.tokPerSec = rec.tokPerSec;
              }
              continue;
            }
            this.stepsByKey.set(stepKeyOf(rec.convKey, rec.stepIndex), rec);
          } catch {
            // skip malformed line
          }
        }
      } catch {
        // ignore read error
      }
    }

    this.lastStateMtimeMs = stateSt.mtimeMs;
    this.lastStepsMtimeMs = stepsSt.mtimeMs;
    this.loaded = true;
  }

  saveState() {
    mkdirSync(this.dataDir, { recursive: true });
    const payload = {
      version: LEDGER_VERSION,
      updatedAt: new Date().toISOString(),
      conversations: Object.fromEntries(this.conversations.entries()),
      watermarks: Object.fromEntries(this.watermarks.entries()),
      childLinks: Object.fromEntries(this.childLinks.entries()),
    };
    atomicWriteJson(this.statePath, payload, false);
    this.lastStateMtimeMs = statFile(this.statePath).mtimeMs;
  }

  appendStepLines(records) {
    if (!records.length) return;
    mkdirSync(this.dataDir, { recursive: true });
    const chunk = `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
    appendFileSync(this.stepsPath, chunk, 'utf-8');
    this.rawStepLineCount += records.length;
    this.lastStepsMtimeMs = statFile(this.stepsPath).mtimeMs;
  }

  rewriteAllSteps() {
    mkdirSync(this.dataDir, { recursive: true });
    const all = [...this.stepsByKey.values()].sort((a, b) => a.tsMs - b.tsMs || a.stepIndex - b.stepIndex);
    const content = all.length ? `${all.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
    atomicWriteText(this.stepsPath, content);
    this.rawStepLineCount = all.length;
    this.lastStepsMtimeMs = statFile(this.stepsPath).mtimeMs;
  }

  /**
   * Scans all discovered Antigravity surfaces incrementally.
   * - Performs O(1) mtimeMs+size check BEFORE touching annotation or swarm files.
   * - Auto-compacts `usage_steps.jsonl` on forceFull or when bloat ratio > 1.5x.
   * - Preserves historical records for conversations deleted from disk (`deleted: true`).
   */
  sync({ forceFull = false, minIntervalMs = 0 } = {}) {
    const now = Date.now();
    this.loadFromDisk({ force: forceFull });

    if (!forceFull && minIntervalMs > 0 && now - this.lastSyncAt < minIntervalMs) {
      return { synced: false, addedSteps: 0, surfaces: discoverSurfaces().length, totalSteps: this.stepsByKey.size };
    }

    const surfaces = discoverSurfaces();
    const activeConvKeys = new Set();
    const pendingAppends = [];
    let stateDirty = false;
    let needsCompactRewrite =
      forceFull || this.rawStepLineCount > Math.max(200, Math.floor(this.stepsByKey.size * 1.5));
    let addedSteps = 0;

    for (const surface of surfaces) {
      const convIds = safeReaddir(surface.brainDir);
      for (const convId of convIds) {
        if (!convId || convId.startsWith('.')) continue;
        const convDir = join(surface.brainDir, convId);
        const transcriptPath = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
        const st = statFile(transcriptPath);
        if (!st.exists || st.size < 0) continue;

        const key = convKeyOf(surface.surfaceId, convId);
        activeConvKeys.add(key);

        let meta = this.conversations.get(key);
        const prevWm = forceFull ? null : this.watermarks.get(key);

        // Fast O(1) path: if file metadata matches watermark and conversation is already indexed, skip all I/O!
        if (
          meta &&
          !meta.deleted &&
          prevWm &&
          prevWm.ino === st.ino &&
          prevWm.size === st.size &&
          prevWm.mtimeMs === st.mtimeMs
        ) {
          continue;
        }

        if (!meta) {
          meta = {
            convKey: key,
            conversationId: convId,
            surfaceId: surface.surfaceId,
            surfaceLabel: surface.surfaceLabel,
            shortLabel: surface.shortLabel,
            title: '',
            project: '',
            isSubagent: false,
            parentConversationId: null,
            subagentRole: null,
            createdAt: st.mtimeMs ? new Date(st.mtimeMs).toISOString() : new Date().toISOString(),
            updatedAt: st.mtimeMs ? new Date(st.mtimeMs).toISOString() : new Date().toISOString(),
            deleted: false,
          };
          this.conversations.set(key, meta);
          stateDirty = true;
        } else if (meta.deleted) {
          meta.deleted = false;
          stateDirty = true;
        }

        if (forceFull) {
          // Allow re-inferring improved project names on full rescan
          meta.project = '';
        }

        // Refresh annotation title & swarm links only for new/changed conversations
        const annTitle = readAnnotationTitle(surface.annotationsDir, convId);
        if (annTitle && annTitle !== meta.title) {
          meta.title = annTitle;
          stateDirty = true;
        }

        for (const link of readSwarmChildLinks(convDir, convId)) {
          const cidLower = link.childConversationId.toLowerCase();
          if (!this.childLinks.has(cidLower)) {
            this.childLinks.set(cidLower, {
              parentConversationId: convId,
              role: link.role,
              agentType: link.agentType,
            });
            stateDirty = true;
          }
        }

        const { reset, lines, watermark } = readJsonlIncremental(transcriptPath, prevWm);
        if (reset || forceFull) {
          for (const [sk, rec] of this.stepsByKey.entries()) {
            if (rec.convKey === key) this.stepsByKey.delete(sk);
          }
          needsCompactRewrite = true;
        }

        const parsed = processTranscriptSteps(lines, convId, reset || forceFull ? null : prevWm?.carryState);

        if (parsed.firstUserTitle && !meta.title) {
          meta.title = parsed.firstUserTitle;
        }
        if (parsed.inferredProject && !meta.project) {
          meta.project = parsed.inferredProject;
        }
        if (parsed.firstTs) {
          const prevCreated = Date.parse(meta.createdAt);
          if (!Number.isFinite(prevCreated) || parsed.firstTs < prevCreated) {
            meta.createdAt = new Date(parsed.firstTs).toISOString();
          }
        }
        if (parsed.lastTs) {
          const prevUpdated = Date.parse(meta.updatedAt);
          if (!Number.isFinite(prevUpdated) || parsed.lastTs > prevUpdated) {
            meta.updatedAt = new Date(parsed.lastTs).toISOString();
          }
        }

        for (const link of parsed.childLinks) {
          const cidLower = link.childConversationId.toLowerCase();
          const prev = this.childLinks.get(cidLower);
          if (!prev || prev.parentConversationId !== link.parentConversationId) {
            this.childLinks.set(cidLower, {
              parentConversationId: link.parentConversationId,
              role: link.role,
              agentType: link.agentType,
            });
          }
        }

        for (const upd of parsed.latencyUpdates) {
          const sk = stepKeyOf(key, upd.stepIndex);
          const existing = this.stepsByKey.get(sk);
          if (existing) {
            existing.durationSec = upd.durationSec;
            existing.tokPerSec = upd.tokPerSec;
            if (!needsCompactRewrite) {
              pendingAppends.push({
                _op: 'latency',
                convKey: key,
                stepIndex: upd.stepIndex,
                durationSec: upd.durationSec,
                tokPerSec: upd.tokPerSec,
              });
            }
          }
        }

        for (const step of parsed.usageSteps) {
          const record = {
            convKey: key,
            conversationId: convId,
            surfaceId: surface.surfaceId,
            stepIndex: step.stepIndex,
            timestamp: step.timestamp,
            tsMs: step.tsMs,
            model: step.model,
            inputTokens: step.inputTokens,
            outputTokens: step.outputTokens,
            cacheReadTokens: step.cacheReadTokens,
            cacheWriteTokens: step.cacheWriteTokens,
            contextTokens: step.contextTokens,
            realTokens: step.realTokens,
            durationSec: step.durationSec,
            tokPerSec: step.tokPerSec,
            toolCount: step.toolCount,
          };
          const sk = stepKeyOf(key, step.stepIndex);
          if (!this.stepsByKey.has(sk)) {
            addedSteps += 1;
          }
          this.stepsByKey.set(sk, record);
          if (!needsCompactRewrite) {
            pendingAppends.push(record);
          }
        }

        this.watermarks.set(key, {
          ...watermark,
          carryState: parsed.carryState,
        });
        stateDirty = true;
      }
    }

    // Mark conversations removed from disk as `deleted: true` (preserving all historical steps)
    if (surfaces.length > 0) {
      for (const [key, meta] of this.conversations.entries()) {
        if (!activeConvKeys.has(key) && !meta.deleted) {
          meta.deleted = true;
          stateDirty = true;
        }
      }
    }

    // Apply parent-child subagent links & readable fallback titles
    for (const meta of this.conversations.values()) {
      const link = this.childLinks.get(meta.conversationId.toLowerCase());
      if (link) {
        if (!meta.isSubagent || meta.parentConversationId !== link.parentConversationId) {
          meta.isSubagent = true;
          meta.parentConversationId = link.parentConversationId;
          meta.subagentRole = link.role || 'Subagent';
          stateDirty = true;
        }
        if (!meta.title && meta.subagentRole) {
          meta.title = `[子代理] ${meta.subagentRole}`;
          stateDirty = true;
        }
        if (!meta.project) {
          const parentMeta = this.findConversationById(link.parentConversationId);
          if (parentMeta?.project) {
            meta.project = parentMeta.project;
            stateDirty = true;
          }
        }
      }
    }

    if (needsCompactRewrite) {
      this.rewriteAllSteps();
    } else if (pendingAppends.length > 0) {
      this.appendStepLines(pendingAppends);
    }

    if (stateDirty) {
      this.saveState();
    }

    this.lastSyncAt = Date.now();
    return {
      synced: true,
      compacted: needsCompactRewrite,
      addedSteps,
      surfaces: surfaces.length,
      totalSteps: this.stepsByKey.size,
    };
  }

  findConversationById(conversationId) {
    if (!conversationId) return null;
    const lower = conversationId.toLowerCase();
    for (const meta of this.conversations.values()) {
      if (meta.conversationId.toLowerCase() === lower) return meta;
    }
    return null;
  }

  getChildConversations(parentConversationId) {
    if (!parentConversationId) return [];
    const lower = parentConversationId.toLowerCase();
    const out = [];
    for (const meta of this.conversations.values()) {
      if (meta.parentConversationId && meta.parentConversationId.toLowerCase() === lower) {
        out.push(meta);
      }
    }
    return out;
  }

  getConversationQuickStats(conversationId, settings = loadUserSettings(this.dataDir)) {
    const meta = this.findConversationById(conversationId);
    if (!meta) return null;
    let requests = 0;
    let realTokens = 0;
    let totalCost = 0;
    let lastContextTokens = 0;
    let lastModel = 'unknown';
    let lastTs = 0;

    for (const step of this.stepsByKey.values()) {
      if (step.convKey !== meta.convKey) continue;
      requests += 1;
      realTokens += step.realTokens;
      totalCost += calculateStepCost(step, settings).cost;
      if (step.tsMs >= lastTs) {
        lastTs = step.tsMs;
        lastContextTokens = step.contextTokens;
        lastModel = step.model;
      }
    }
    return {
      ...meta,
      requests,
      realTokens,
      totalCost: Number(totalCost.toFixed(6)),
      lastContextTokens,
      lastModel,
    };
  }

  /**
   * Queries filtered usage statistics, time-series buckets, and 4-tab aggregations.
   */
  queryDashboard(params = {}) {
    this.sync({ minIntervalMs: params.forceSync ? 0 : 1200 });
    const settings = loadUserSettings(this.dataDir);

    const nowMs = Date.now();
    const range = resolveTimeRange(params, nowMs);
    const surfaceFilter = params.surface && params.surface !== 'all' ? String(params.surface) : 'all';
    const roleFilter = params.role && params.role !== 'all' ? String(params.role) : 'all';
    const projectFilter = params.project && params.project !== 'all' ? String(params.project) : 'all';
    const modelFilter = params.model && params.model !== 'all' ? String(params.model) : 'all';
    const convFilter = params.conversationId ? String(params.conversationId).trim() : '';
    const searchQuery = params.search ? String(params.search).trim().toLowerCase() : '';
    const includeDeleted = params.includeDeleted !== false;
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(200, Math.max(10, Number(params.pageSize) || 50));

    const facetSurfaces = new Map();
    const facetProjects = new Set();
    const facetModels = new Set();

    for (const meta of this.conversations.values()) {
      facetSurfaces.set(meta.surfaceId, meta.surfaceLabel);
      if (meta.project) facetProjects.add(meta.project);
    }

    const cutoff7d = nowMs - 7 * 24 * 3600 * 1000;
    let totalAllTimeRequests = 0;
    let total7dRequests = 0;

    const matchedSteps = [];
    for (const step of this.stepsByKey.values()) {
      totalAllTimeRequests += 1;
      if (step.tsMs >= cutoff7d) total7dRequests += 1;
      facetModels.add(step.model);

      if (range.startMs !== null && step.tsMs < range.startMs) continue;
      if (range.endMs !== null && step.tsMs > range.endMs) continue;

      const meta = this.conversations.get(step.convKey) || {
        convKey: step.convKey,
        conversationId: step.conversationId,
        surfaceId: step.surfaceId,
        surfaceLabel:
          step.surfaceId === 'cli'
            ? 'Antigravity CLI'
            : step.surfaceId === 'ide'
              ? 'Antigravity IDE'
              : 'Antigravity',
        shortLabel: step.surfaceId === 'cli' ? 'CLI' : step.surfaceId === 'ide' ? 'IDE' : 'App',
        title: `会话 ${step.conversationId.slice(0, 8)}`,
        project: '未归类项目',
        isSubagent: false,
        deleted: false,
      };

      if (!includeDeleted && meta.deleted) continue;
      if (surfaceFilter !== 'all' && meta.surfaceId !== surfaceFilter) continue;
      if (roleFilter === 'main' && meta.isSubagent) continue;
      if (roleFilter === 'subagent' && !meta.isSubagent) continue;
      const projName = meta.project || '未归类项目';
      if (projectFilter !== 'all' && projName !== projectFilter) continue;
      if (modelFilter !== 'all' && step.model !== modelFilter) continue;
      if (convFilter && meta.conversationId !== convFilter) continue;

      const convTitle = meta.title || (meta.subagentRole ? `[子代理] ${meta.subagentRole}` : `会话 ${meta.conversationId.slice(0, 8)}`);
      if (searchQuery) {
        const hay = `${convTitle} ${projName} ${step.model} ${meta.conversationId}`.toLowerCase();
        if (!hay.includes(searchQuery)) continue;
      }

      const costInfo = calculateStepCost(step, settings);
      matchedSteps.push({
        ...step,
        cost: costInfo.cost,
        cacheSavings: costInfo.cacheSavings,
        isHighTier: costInfo.isHighTier,
        contextWindow: costInfo.contextWindow,
        surfaceLabel: meta.surfaceLabel,
        shortLabel: meta.shortLabel,
        conversationTitle: convTitle,
        project: projName,
        isSubagent: Boolean(meta.isSubagent),
        subagentRole: meta.subagentRole || null,
        parentConversationId: meta.parentConversationId || null,
        deleted: Boolean(meta.deleted),
      });
    }

    matchedSteps.sort((a, b) => b.tsMs - a.tsMs || b.stepIndex - a.stepIndex);

    let totalCost = 0;
    let totalCacheSavings = 0;
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalRealTokens = 0;

    const byConversation = new Map();
    const byProject = new Map();
    const byModel = new Map();

    for (const s of matchedSteps) {
      totalCost += s.cost;
      totalCacheSavings += s.cacheSavings;
      totalInput += s.inputTokens;
      totalOutput += s.outputTokens;
      totalCacheRead += s.cacheReadTokens;
      totalRealTokens += s.realTokens;

      let cAgg = byConversation.get(s.convKey);
      if (!cAgg) {
        cAgg = {
          convKey: s.convKey,
          conversationId: s.conversationId,
          title: s.conversationTitle,
          project: s.project,
          surfaceId: s.surfaceId,
          surfaceLabel: s.surfaceLabel,
          shortLabel: s.shortLabel,
          isSubagent: s.isSubagent,
          subagentRole: s.subagentRole,
          deleted: s.deleted,
          requests: 0,
          cost: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          realTokens: 0,
          peakContextTokens: 0,
          lastTsMs: 0,
          lastModel: s.model,
        };
        byConversation.set(s.convKey, cAgg);
      }
      cAgg.requests += 1;
      cAgg.cost += s.cost;
      cAgg.inputTokens += s.inputTokens;
      cAgg.outputTokens += s.outputTokens;
      cAgg.cacheReadTokens += s.cacheReadTokens;
      cAgg.realTokens += s.realTokens;
      if (s.contextTokens > cAgg.peakContextTokens) cAgg.peakContextTokens = s.contextTokens;
      if (s.tsMs > cAgg.lastTsMs) {
        cAgg.lastTsMs = s.tsMs;
        cAgg.lastModel = s.model;
      }

      let pAgg = byProject.get(s.project);
      if (!pAgg) {
        pAgg = {
          project: s.project,
          conversations: new Set(),
          requests: 0,
          cost: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          realTokens: 0,
        };
        byProject.set(s.project, pAgg);
      }
      pAgg.conversations.add(s.convKey);
      pAgg.requests += 1;
      pAgg.cost += s.cost;
      pAgg.inputTokens += s.inputTokens;
      pAgg.outputTokens += s.outputTokens;
      pAgg.cacheReadTokens += s.cacheReadTokens;
      pAgg.realTokens += s.realTokens;

      let mAgg = byModel.get(s.model);
      if (!mAgg) {
        mAgg = {
          model: s.model,
          requests: 0,
          cost: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          realTokens: 0,
          timedOutputSum: 0,
          timedDurSum: 0,
          durCount: 0,
        };
        byModel.set(s.model, mAgg);
      }
      mAgg.requests += 1;
      mAgg.cost += s.cost;
      mAgg.inputTokens += s.inputTokens;
      mAgg.outputTokens += s.outputTokens;
      mAgg.cacheReadTokens += s.cacheReadTokens;
      mAgg.realTokens += s.realTokens;
      if (s.durationSec !== null && Number.isFinite(s.durationSec) && s.durationSec >= 1.0) {
        mAgg.timedDurSum += s.durationSec;
        mAgg.durCount += 1;
        if (s.tokPerSec !== null && s.tokPerSec <= 1500) {
          mAgg.timedOutputSum += s.outputTokens;
        }
      }
    }

    const cacheDenom = totalInput + totalCacheRead;
    const cacheHitRate = cacheDenom > 0 ? Number(((totalCacheRead / cacheDenom) * 100).toFixed(1)) : 0;

    const chart = buildTimeSeriesBuckets(matchedSteps, range, nowMs);

    const finalizeCacheRate = (inp, cache) =>
      inp + cache > 0 ? Number(((cache / (inp + cache)) * 100).toFixed(1)) : 0;

    const conversationsList = [...byConversation.values()]
      .map((c) => ({
        ...c,
        cost: Number(c.cost.toFixed(6)),
        cacheHitRate: finalizeCacheRate(c.inputTokens, c.cacheReadTokens),
        lastTime: c.lastTsMs ? new Date(c.lastTsMs).toISOString() : null,
      }))
      .sort((a, b) => b.cost - a.cost || b.realTokens - a.realTokens);

    const projectsList = [...byProject.values()]
      .map((p) => ({
        project: p.project,
        conversationCount: p.conversations.size,
        requests: p.requests,
        cost: Number(p.cost.toFixed(6)),
        inputTokens: p.inputTokens,
        outputTokens: p.outputTokens,
        cacheReadTokens: p.cacheReadTokens,
        realTokens: p.realTokens,
        cacheHitRate: finalizeCacheRate(p.inputTokens, p.cacheReadTokens),
      }))
      .sort((a, b) => b.cost - a.cost || b.realTokens - a.realTokens);

    const modelsList = [...byModel.values()]
      .map((m) => ({
        model: m.model,
        requests: m.requests,
        cost: Number(m.cost.toFixed(6)),
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadTokens,
        realTokens: m.realTokens,
        cacheHitRate: finalizeCacheRate(m.inputTokens, m.cacheReadTokens),
        // Weighted average speed: sum(outputTokens) / sum(durationSec)
        avgSpeed:
          m.timedDurSum > 0 && m.timedOutputSum > 0
            ? Number(Math.min(1500, m.timedOutputSum / m.timedDurSum).toFixed(1))
            : null,
        avgDurationSec: m.durCount > 0 ? Number((m.timedDurSum / m.durCount).toFixed(1)) : null,
      }))
      .sort((a, b) => b.cost - a.cost || b.realTokens - a.realTokens);

    const totalRequests = matchedSteps.length;
    const totalPages = Math.max(1, Math.ceil(totalRequests / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;
    const logsPage = matchedSteps.slice(startIdx, startIdx + pageSize).map((s) => ({
      convKey: s.convKey,
      conversationId: s.conversationId,
      stepIndex: s.stepIndex,
      timestamp: s.timestamp,
      tsMs: s.tsMs,
      surfaceId: s.surfaceId,
      surfaceLabel: s.surfaceLabel,
      shortLabel: s.shortLabel,
      conversationTitle: s.conversationTitle,
      project: s.project,
      isSubagent: s.isSubagent,
      subagentRole: s.subagentRole,
      deleted: s.deleted,
      model: s.model,
      cost: Number(s.cost.toFixed(6)),
      isHighTier: s.isHighTier,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cacheReadTokens: s.cacheReadTokens,
      contextTokens: s.contextTokens,
      realTokens: s.realTokens,
      durationSec: s.durationSec,
      tokPerSec: s.tokPerSec,
    }));

    return {
      generatedAt: new Date(nowMs).toISOString(),
      globalStats: {
        totalAllTimeRequests,
        total7dRequests,
      },
      range: {
        preset: range.preset,
        startMs: range.startMs,
        endMs: range.endMs,
        followNow: Boolean(params.followNow),
      },
      summary: {
        totalCost: Number(totalCost.toFixed(6)),
        cacheSavings: Number(totalCacheSavings.toFixed(6)),
        totalRequests,
        realTokens: totalRealTokens,
        inputTokens: totalInput,
        outputTokens: totalOutput,
        cacheReadTokens: totalCacheRead,
        cacheHitRate,
      },
      chart,
      tabs: {
        logs: {
          total: totalRequests,
          page: safePage,
          pageSize,
          totalPages,
          rows: logsPage,
        },
        conversations: conversationsList,
        projects: projectsList,
        models: modelsList,
      },
      facets: {
        surfaces: [...facetSurfaces.entries()].map(([id, label]) => ({ id, label })),
        projects: [...facetProjects].sort(),
        models: [...facetModels].sort(),
      },
    };
  }

  exportData(params = {}, format = 'csv') {
    const res = this.queryDashboard({ ...params, page: 1, pageSize: 50000 });
    const rows = res.tabs.logs.rows;
    if (format === 'json') {
      return JSON.stringify(
        {
          exportedAt: res.generatedAt,
          range: res.range,
          summary: res.summary,
          requests: rows,
        },
        null,
        2,
      );
    }

    const headers = [
      'timestamp',
      'surface',
      'role',
      'project',
      'conversation_id',
      'conversation_title',
      'deleted',
      'model',
      'cost_usd',
      'input_tokens',
      'output_tokens',
      'cache_read_tokens',
      'context_tokens',
      'real_tokens',
      'speed_tok_s',
      'duration_sec',
    ];
    const esc = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [headers.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.timestamp,
          r.surfaceLabel,
          r.isSubagent ? `subagent:${r.subagentRole || ''}` : 'main',
          r.project,
          r.conversationId,
          r.conversationTitle,
          r.deleted ? 'true' : 'false',
          r.model,
          r.cost.toFixed(6),
          r.inputTokens,
          r.outputTokens,
          r.cacheReadTokens,
          r.contextTokens,
          r.realTokens,
          r.tokPerSec ?? '',
          r.durationSec ?? '',
        ]
          .map(esc)
          .join(','),
      );
    }
    return lines.join('\n');
  }
}

export function resolveTimeRange(params = {}, nowMs = Date.now()) {
  const preset = String(params.preset || '24h');
  const endMs = params.followNow || !params.endMs ? nowMs : Number(params.endMs);

  if (preset === 'custom' && params.startMs) {
    return {
      preset: 'custom',
      startMs: Number(params.startMs),
      endMs: Number.isFinite(endMs) ? endMs : nowMs,
    };
  }

  if (preset === 'all') {
    return { preset: 'all', startMs: null, endMs: null };
  }

  if (preset === 'today') {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return { preset: 'today', startMs: d.getTime(), endMs: nowMs };
  }

  const durations = {
    '24h': 24 * 3600 * 1000,
    '7d': 7 * 24 * 3600 * 1000,
    '14d': 14 * 24 * 3600 * 1000,
    '30d': 30 * 24 * 3600 * 1000,
  };
  const span = durations[preset] || durations['24h'];
  return {
    preset: durations[preset] ? preset : '24h',
    startMs: nowMs - span,
    endMs: nowMs,
  };
}

function buildTimeSeriesBuckets(steps, range, nowMs) {
  let startMs = range.startMs;
  let endMs = range.endMs ?? nowMs;

  if (startMs === null) {
    if (steps.length > 0) {
      startMs = steps[steps.length - 1].tsMs;
      endMs = Math.max(steps[0].tsMs, nowMs);
    } else {
      startMs = nowMs - 24 * 3600 * 1000;
      endMs = nowMs;
    }
  }

  const spanMs = Math.max(3600 * 1000, endMs - startMs);
  const granularity = spanMs <= 48 * 3600 * 1000 ? 'hour' : 'day';

  const alignedStart = alignBucketStart(startMs, granularity);
  const alignedEnd = alignBucketStart(endMs, granularity);

  const buckets = [];
  const bucketIndex = new Map();
  let cursor = alignedStart;
  let safety = 0;
  while (cursor <= alignedEnd && safety < 400) {
    const idx = buckets.length;
    bucketIndex.set(cursor, idx);
    buckets.push({
      tsMs: cursor,
      label: formatBucketLabel(cursor, granularity, idx === 0),
      cost: 0,
      requests: 0,
      realTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
    });
    cursor = nextBucketStart(cursor, granularity);
    safety += 1;
  }

  for (const s of steps) {
    const bStart = alignBucketStart(s.tsMs, granularity);
    const idx = bucketIndex.get(bStart);
    if (idx === undefined) continue;
    const b = buckets[idx];
    b.cost += s.cost;
    b.requests += 1;
    b.realTokens += s.realTokens;
    b.inputTokens += s.inputTokens;
    b.outputTokens += s.outputTokens;
    b.cacheReadTokens += s.cacheReadTokens;
  }

  for (const b of buckets) {
    b.cost = Number(b.cost.toFixed(6));
    const denom = b.inputTokens + b.cacheReadTokens;
    b.cacheHitRate = denom > 0 ? Number(((b.cacheReadTokens / denom) * 100).toFixed(1)) : 0;
  }

  return {
    granularity,
    granularityLabel: granularity === 'hour' ? '按小时' : '按天',
    buckets,
  };
}

function alignBucketStart(ms, granularity) {
  const d = new Date(ms);
  if (granularity === 'hour') {
    d.setMinutes(0, 0, 0);
  } else {
    d.setHours(0, 0, 0, 0);
  }
  return d.getTime();
}

function nextBucketStart(ms, granularity) {
  const d = new Date(ms);
  if (granularity === 'hour') {
    d.setHours(d.getHours() + 1, 0, 0, 0);
  } else {
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
  }
  return d.getTime();
}

function formatBucketLabel(ms, granularity, isFirst) {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  if (granularity === 'day') {
    return `${mm}/${dd}`;
  }
  if (!isFirst && d.getHours() === 0) {
    return `${mm}/${dd}`;
  }
  return `${hh}:00`;
}
