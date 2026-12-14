import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const HEAD_ANCHOR_BYTES = 128;
const UUID_GLOBAL_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const USER_REQ_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const CREATED_AT_LINE_RE = /Created At:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}T[^\s\r\n]+)/i;
const MODEL_SETTING_RE = /changed setting `Model Selection` from [^\n]+? to ([^\n.]+)\./i;

export function statFile(filePath) {
  try {
    const s = statSync(filePath);
    return { exists: true, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return { exists: false, ino: 0, size: -1, mtimeMs: 0 };
  }
}

function readExactBytes(fd, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, buf, offset, length - offset, position + offset);
    if (n <= 0) break;
    offset += n;
  }
  return offset === length ? buf : buf.subarray(0, offset);
}

function hashHead(buf) {
  return createHash('sha1').update(buf).digest('hex');
}

/**
 * Incrementally reads complete newline-terminated JSONL lines from `filePath`
 * starting at `watermark.readOffset`. Falls back to full read (`reset: true`)
 * if inode or head hash changed or file shrank.
 */
export function readJsonlIncremental(filePath, watermark = null) {
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    if (st.size === 0) {
      return {
        reset: Boolean(watermark && watermark.readOffset > 0),
        lines: [],
        watermark: { ino: st.ino, size: 0, mtimeMs: st.mtimeMs, readOffset: 0, headHash: '' },
      };
    }

    const headLen = Math.min(HEAD_ANCHOR_BYTES, st.size);
    const headBuf = readExactBytes(fd, headLen, 0);
    const currentHeadHash = hashHead(headBuf);

    let canResume =
      watermark &&
      watermark.ino === st.ino &&
      watermark.readOffset >= 0 &&
      watermark.readOffset <= st.size &&
      (!watermark.headHash || watermark.headHash === currentHeadHash);

    const startOffset = canResume ? watermark.readOffset : 0;
    const reset = !canResume && Boolean(watermark && watermark.readOffset > 0);

    if (startOffset === st.size) {
      return {
        reset: false,
        lines: [],
        watermark: {
          ino: st.ino,
          size: st.size,
          mtimeMs: st.mtimeMs,
          readOffset: st.size,
          headHash: currentHeadHash,
        },
      };
    }

    const slice = readExactBytes(fd, st.size - startOffset, startOffset);
    const lastNl = slice.lastIndexOf(0x0a);
    // If file doesn't end with newline yet, still parse trailing line if it is valid JSON,
    // otherwise keep readOffset at lastNl + 1 so torn writes are retried next poll.
    let completeBuf = lastNl >= 0 ? slice.subarray(0, lastNl + 1) : Buffer.alloc(0);
    let nextOffset = lastNl >= 0 ? startOffset + lastNl + 1 : startOffset;

    const trailingBuf = lastNl >= 0 ? slice.subarray(lastNl + 1) : slice;
    const lines = [];

    if (completeBuf.length > 0) {
      const text = completeBuf.toString('utf-8');
      for (const rawLine of text.split('\n')) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object') lines.push(parsed);
        } catch {
          // skip malformed line inside complete block
        }
      }
    }

    if (trailingBuf.length > 0) {
      const trailingText = trailingBuf.toString('utf-8').trim();
      if (trailingText) {
        try {
          const parsed = JSON.parse(trailingText);
          if (parsed && typeof parsed === 'object') {
            lines.push(parsed);
            nextOffset = st.size;
          }
        } catch {
          // Torn trailing line currently being flushed; leave nextOffset before it
        }
      }
    }

    return {
      reset,
      lines,
      watermark: {
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        readOffset: nextOffset,
        headHash: currentHeadHash,
      },
    };
  } catch {
    return {
      reset: false,
      lines: [],
      watermark: watermark || { ino: 0, size: -1, mtimeMs: 0, readOffset: 0, headHash: '' },
    };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function cleanUserTitleFromInput(content) {
  if (typeof content !== 'string' || !content.trim()) return '';
  const match = USER_REQ_RE.exec(content);
  let body = match ? match[1] : content;
  // Remove XML-like system tags if raw content had no <USER_REQUEST>
  body = body
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .trim();

  // Strip leading slash command token when followed by descriptive text
  const withoutSlash = body.replace(/^\/[a-zA-Z0-9_-]+\s+/, '').trim();
  const candidate = (withoutSlash || body).replace(/\s+/g, ' ').trim();
  if (!candidate) return '';
  return candidate.length > 56 ? `${candidate.slice(0, 56)}…` : candidate;
}

function unquoteArg(val) {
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

const CONTAINER_DIRS = new Set([
  'ai',
  'code',
  'projects',
  'project',
  'workspace',
  'workspaces',
  'repos',
  'repo',
  'dev',
  'src',
  'github',
  'work',
  'software',
  'antigravity_plugins',
  'antigravity_project',
  'documents',
  'desktop',
]);

function extractProjectFromPath(rawPath) {
  if (!rawPath || !rawPath.startsWith('/')) return '';
  if (
    rawPath.includes('/.gemini/') ||
    rawPath.startsWith('/tmp/') ||
    rawPath.startsWith('/private/tmp/') ||
    rawPath.startsWith('/Applications/') ||
    rawPath.startsWith('/usr/') ||
    rawPath.startsWith('/var/') ||
    rawPath.startsWith('/System/')
  ) {
    return '';
  }
  const parts = rawPath.split('/').filter(Boolean);
  if (parts[0] === 'Users' && parts.length >= 3) {
    // Walk down past known generic container folders (e.g. /Users/u/ai/antigravity_plugins/agy-usage-dashboard/...)
    // Stop before typical leaf source folders or filenames.
    const LEAF_DIRS = new Set(['src', 'core', 'bin', 'lib', 'app', 'tests', 'test', 'docs', 'scripts', 'dist', 'ui-src', 'sidecars', 'skills', 'assets', 'node_modules']);
    let idx = 2;
    while (idx < parts.length - 1 && CONTAINER_DIRS.has(parts[idx].toLowerCase())) {
      idx += 1;
    }
    const candidate = parts[idx];
    if (candidate && !candidate.includes('.') && !LEAF_DIRS.has(candidate.toLowerCase())) {
      return candidate;
    }
    if (idx > 2 && parts[idx - 1]) return parts[idx - 1];
    return parts[2];
  }
  if (parts.length >= 2) {
    return basename(dirname(rawPath));
  }
  return '';
}

/**
 * Infers a project / workspace folder name from tool call arguments (file paths or shell commands).
 */
export function inferProjectFromToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return '';
  for (const tc of toolCalls) {
    const args = tc?.args;
    if (!args || typeof args !== 'object') continue;
    const rawPath = unquoteArg(args.Path || args.TargetFile || args.DirectoryPath || args.Cwd || '');
    const fromArg = extractProjectFromPath(rawPath);
    if (fromArg) return fromArg;

    const cmd = unquoteArg(args.CommandLine || '');
    if (cmd) {
      const m = /(\/Users\/[^\s"'`|;&]+)/.exec(cmd);
      if (m) {
        const fromCmd = extractProjectFromPath(m[1]);
        if (fromCmd) return fromCmd;
      }
    }
  }
  return '';
}

/**
 * Reads optional pbtxt annotation file (`~/.gemini/<surface>/annotations/<id>.pbtxt`) for custom title.
 */
export function readAnnotationTitle(annotationsDir, conversationId) {
  if (!annotationsDir || !conversationId) return '';
  const pbtxtPath = join(annotationsDir, `${conversationId}.pbtxt`);
  if (!existsSync(pbtxtPath)) return '';
  try {
    const raw = readFileSync(pbtxtPath, 'utf-8');
    const titleMatch = /\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
    if (titleMatch && titleMatch[1]) {
      return JSON.parse(`"${titleMatch[1]}"`);
    }
  } catch {
    // ignore
  }
  return '';
}

/**
 * Reads optional `.system_generated/swarm/members.json` inside a coordinator conversation
 * to discover swarm worker child conversations.
 */
export function readSwarmChildLinks(convBrainDir, parentConversationId) {
  const membersPath = join(convBrainDir, '.system_generated', 'swarm', 'members.json');
  if (!existsSync(membersPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(membersPath, 'utf-8'));
    const members = parsed?.members && typeof parsed.members === 'object' ? Object.values(parsed.members) : [];
    const links = [];
    for (const m of members) {
      const childId = m?.conversation_id || m?.conversationId;
      if (!childId || childId === parentConversationId) continue;
      links.push({
        childConversationId: String(childId),
        parentConversationId,
        role: String(m?.name || m?.role || 'Swarm Worker'),
        agentType: `swarm:${m?.role || 'worker'}`,
      });
    }
    return links;
  } catch {
    return [];
  }
}

function parseStepTimestampMs(step) {
  if (typeof step?.created_at === 'string') {
    const ms = Date.parse(step.created_at);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function parseGenericToolStartMs(step) {
  if (typeof step?.content === 'string') {
    const m = CREATED_AT_LINE_RE.exec(step.content);
    if (m && m[1]) {
      const ms = Date.parse(m[1].trim());
      if (Number.isFinite(ms)) return ms;
    }
  }
  return parseStepTimestampMs(step);
}

export function normalizeModelLabel(rawModel) {
  const s = String(rawModel || '').trim();
  if (!s) return 'unknown';
  return s;
}

/**
 * Processes an array of raw JSONL step objects from `transcript.jsonl` into:
 * - normalized usage request steps (`PLANNER_RESPONSE` with token metrics)
 * - discovered conversation metadata (`firstUserTitle`, `inferredProject`, `firstTs`, `lastTs`)
 * - discovered subagent invocations (`childLinks`)
 *
 * Also supports `carryState` for incremental continuation across appended chunks
 * (resolving latency of a trailing `PLANNER_RESPONSE` once its tool output arrives,
 * and pairing `invoke_subagent` tool calls with their `GENERIC` outputs).
 */
export function processTranscriptSteps(rawLines, conversationId, carryState = null) {
  const state = carryState
    ? {
        currentModel: carryState.currentModel || '',
        pendingPlanner: carryState.pendingPlanner ? { ...carryState.pendingPlanner } : null,
        pendingToolCalls: Array.isArray(carryState.pendingToolCalls) ? [...carryState.pendingToolCalls] : [],
        pendingToolCursor: carryState.pendingToolCursor || 0,
      }
    : {
        currentModel: '',
        pendingPlanner: null,
        pendingToolCalls: [],
        pendingToolCursor: 0,
      };

  const usageSteps = [];
  const latencyUpdates = []; // [{ stepIndex, durationSec, tokPerSec }] for previously emitted pendingPlanner
  const childLinks = [];
  let firstUserTitle = '';
  let inferredProject = '';
  let firstTs = null;
  let lastTs = null;

  for (const line of rawLines) {
    if (!line || typeof line !== 'object') continue;
    const stepIdx = Number.isInteger(line.step_index) ? line.step_index : null;
    const tsMs = parseStepTimestampMs(line);
    if (tsMs) {
      if (firstTs === null || tsMs < firstTs) firstTs = tsMs;
      if (lastTs === null || tsMs > lastTs) lastTs = tsMs;
    }

    // Track model selection changes embedded in USER_INPUT metadata
    if (line.type === 'USER_INPUT' && typeof line.content === 'string') {
      if (!firstUserTitle) {
        firstUserTitle = cleanUserTitleFromInput(line.content);
      }
      const modelMatch = MODEL_SETTING_RE.exec(line.content);
      if (modelMatch && modelMatch[1]) {
        state.currentModel = modelMatch[1].trim().toLowerCase().replace(/\s+/g, '-').replace(/[()]/g, '');
      }
      // Human turn boundary clears pending planner latency anchor (avoid counting human idle time!)
      state.pendingPlanner = null;
      state.pendingToolCalls = [];
      state.pendingToolCursor = 0;
      continue;
    }

    // Resolve pending planner latency & subagent IDs when the immediately following MODEL tool step lands
    if (line.source === 'MODEL' && line.type === 'GENERIC') {
      if (state.pendingPlanner) {
        const toolStartMs = parseGenericToolStartMs(line);
        if (toolStartMs && state.pendingPlanner.tsMs) {
          const deltaSec = (toolStartMs - state.pendingPlanner.tsMs) / 1000;
          // Guard against integer-second timestamp quantization creating implausible >1500 tok/s spikes
          if (deltaSec >= 1.0 && deltaSec <= 600) {
            const dur = Number(deltaSec.toFixed(2));
            const rawSpeed =
              state.pendingPlanner.outputTokens > 0
                ? state.pendingPlanner.outputTokens / deltaSec
                : null;
            const speed =
              rawSpeed !== null && rawSpeed <= 1500 ? Number(rawSpeed.toFixed(1)) : null;
            if (state.pendingPlanner.alreadyPersisted) {
              latencyUpdates.push({
                stepIndex: state.pendingPlanner.stepIndex,
                durationSec: dur,
                tokPerSec: speed,
              });
            } else if (state.pendingPlanner.ref) {
              state.pendingPlanner.ref.durationSec = dur;
              state.pendingPlanner.ref.tokPerSec = speed;
            }
          }
        }
        state.pendingPlanner = null;
      }

      // Check if this GENERIC output corresponds to an `invoke_subagent` tool call
      if (state.pendingToolCursor < state.pendingToolCalls.length) {
        const pairedCall = state.pendingToolCalls[state.pendingToolCursor];
        state.pendingToolCursor += 1;
        if (pairedCall && pairedCall.name === 'invoke_subagent' && typeof line.content === 'string') {
          UUID_GLOBAL_RE.lastIndex = 0;
          let m;
          while ((m = UUID_GLOBAL_RE.exec(line.content)) !== null) {
            const uuid = m[1].toLowerCase();
            if (uuid !== String(conversationId).toLowerCase()) {
              const args = pairedCall.args || {};
              childLinks.push({
                childConversationId: uuid,
                parentConversationId: conversationId,
                role: unquoteArg(args.Role || '') || unquoteArg(args.TypeName || '') || 'Subagent',
                agentType: unquoteArg(args.TypeName || '') || 'subagent',
              });
              break;
            }
          }
        }
      }
      continue;
    }

    // Model invocation step (PLANNER_RESPONSE or any MODEL step carrying token counters)
    const hasTokens =
      line.type === 'PLANNER_RESPONSE' ||
      line.input_tokens !== undefined ||
      line.output_tokens !== undefined ||
      line.cache_read_tokens !== undefined;

    if (line.source === 'MODEL' && hasTokens) {
      const inputTokens = Math.max(0, Number(line.input_tokens) || 0);
      const cacheReadTokens = Math.max(0, Number(line.cache_read_tokens) || 0);
      const cacheWriteTokens = Math.max(
        0,
        Number(line.cache_creation_tokens ?? line.cache_write_tokens) || 0,
      );
      const outputTokens = Math.max(0, Number(line.output_tokens) || 0);

      if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
        continue;
      }

      const model = normalizeModelLabel(line.model || state.currentModel || 'unknown');
      if (line.model) state.currentModel = line.model;

      if (!inferredProject && Array.isArray(line.tool_calls)) {
        inferredProject = inferProjectFromToolCalls(line.tool_calls);
      }

      const toolNames = Array.isArray(line.tool_calls)
        ? line.tool_calls.map((t) => t?.name).filter(Boolean)
        : [];

      const record = {
        stepIndex: stepIdx ?? usageSteps.length,
        timestamp: line.created_at || (tsMs ? new Date(tsMs).toISOString() : new Date().toISOString()),
        tsMs: tsMs || Date.now(),
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        contextTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
        realTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        durationSec: null,
        tokPerSec: null,
        toolCount: toolNames.length,
        toolNames: toolNames.slice(0, 6),
      };

      usageSteps.push(record);

      state.pendingPlanner = {
        stepIndex: record.stepIndex,
        tsMs: record.tsMs,
        outputTokens: record.outputTokens,
        alreadyPersisted: false,
        ref: record,
      };
      state.pendingToolCalls = Array.isArray(line.tool_calls) ? line.tool_calls : [];
      state.pendingToolCursor = 0;
    }
  }

  // Strip in-memory object reference before saving carryState to JSON watermark
  const serializableCarry = {
    currentModel: state.currentModel,
    pendingPlanner: state.pendingPlanner
      ? {
          stepIndex: state.pendingPlanner.stepIndex,
          tsMs: state.pendingPlanner.tsMs,
          outputTokens: state.pendingPlanner.outputTokens,
          alreadyPersisted: true,
        }
      : null,
    pendingToolCalls: state.pendingToolCalls.slice(state.pendingToolCursor).map((tc) => ({
      name: tc?.name || '',
      args: tc?.name === 'invoke_subagent' ? tc?.args || {} : undefined,
    })),
    pendingToolCursor: 0,
  };

  return {
    usageSteps,
    latencyUpdates,
    childLinks,
    firstUserTitle,
    inferredProject,
    firstTs,
    lastTs,
    carryState: serializableCarry,
  };
}
