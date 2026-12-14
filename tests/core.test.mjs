import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { analyzeConversationContext } from '../core/context-analyzer.mjs';
import { UsageLedger } from '../core/ledger.mjs';
import { calculateStepCost, evaluateContextHealth, loadUserSettings, saveUserSettings } from '../core/pricing.mjs';

test('pricing matches CC-Switch tiered rates for carbon & neon models', () => {
  // gemini-4-carbon-high >200K tier: in=206K, out=705, cache=0 => ~$0.8367
  const carbonHigh = calculateStepCost({
    model: 'gemini-4-carbon-high',
    inputTokens: 206_000,
    outputTokens: 705,
    cacheReadTokens: 0,
  });
  assert.equal(carbonHigh.isHighTier, true);
  assert.ok(Math.abs(carbonHigh.cost - 0.83669) < 0.0005, `got ${carbonHigh.cost}`);

  // gemini-4-carbon-high >200K tier with cache: in=7488, out=275, cache=243K => ~$0.0835
  const carbonCached = calculateStepCost({
    model: 'gemini-4-carbon-high',
    inputTokens: 7488,
    outputTokens: 275,
    cacheReadTokens: 243_000,
  });
  assert.equal(carbonCached.isHighTier, true);
  assert.ok(Math.abs(carbonCached.cost - 0.0835) < 0.0005, `got ${carbonCached.cost}`);

  // gemini-4-neon-high: in=27800, out=626, cache=130K => $0.1123
  const neonRow = calculateStepCost({
    model: 'gemini-4-neon-high',
    inputTokens: 27_800,
    outputTokens: 626,
    cacheReadTokens: 130_000,
  });
  assert.ok(Math.abs(neonRow.cost - 0.11229) < 0.0005, `got ${neonRow.cost}`);
});

test('context health evaluates warn & danger thresholds properly', () => {
  assert.equal(evaluateContextHealth(80_000, 1_000_000).level, 'ok');
  assert.equal(evaluateContextHealth(210_000, 1_000_000).level, 'warn');
  assert.equal(evaluateContextHealth(520_000, 1_000_000).level, 'danger');
  // 200K Claude window should trigger by percentage (65% = 130K warn, 85% = 170K danger)
  assert.equal(evaluateContextHealth(140_000, 200_000).level, 'warn');
  assert.equal(evaluateContextHealth(175_000, 200_000).level, 'danger');
});

test('end-to-end incremental sync, subagent linkage, deleted retention, and context diagnostics', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-usage-test-'));
  const prevGeminiRoot = process.env.AGY_USAGE_GEMINI_ROOT;
  const prevDataDir = process.env.AGY_USAGE_DATA_DIR;

  try {
    const dataDir = join(sandbox, 'plugin_data');
    process.env.AGY_USAGE_GEMINI_ROOT = sandbox;
    process.env.AGY_USAGE_DATA_DIR = dataDir;

    const parentId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const deletedId = '33333333-3333-4333-8333-333333333333';

    const appBrain = join(sandbox, 'antigravity', 'brain');
    const cliBrain = join(sandbox, 'antigravity-cli', 'brain');

    const writeTranscript = (baseBrain, id, lines) => {
      const logDir = join(baseBrain, id, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      const text = `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
      writeFileSync(join(logDir, 'transcript.jsonl'), text, 'utf-8');
      writeFileSync(join(logDir, 'transcript_full.jsonl'), text, 'utf-8');
    };

    const now = Date.now();
    const iso = (offsetSec) => new Date(now + offsetSec * 1000).toISOString();

    // Parent conversation with tool call, latency anchor, invoke_subagent, and a /compact drop
    writeTranscript(appBrain, parentId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: iso(-120),
        content: '<USER_REQUEST>\n实现 Antigravity 用量统计插件\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: iso(-119),
        model: 'gemini-4-carbon-high',
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 800,
        tool_calls: [
          { name: 'read_file', args: { Path: '/Users/dev/ai/my-demo-repo/src/index.ts' } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Codebase Researcher' } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: iso(-115), // 4s after step 1 -> 800 / 4 = 200 tok/s
        content: `Created At: ${iso(-115)}\n${'a'.repeat(12000)}`,
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: iso(-114),
        content: `Subagent started with conversationId: ${childId}`,
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: iso(-110),
        model: 'gemini-4-carbon-high',
        input_tokens: 45_000,
        cache_read_tokens: 20_000,
        output_tokens: 600,
        tool_calls: [],
      },
      // Human waits 90s before sending next message (must NOT be counted as step 4 latency!)
      {
        step_index: 5,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: iso(-20),
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: iso(-18),
        model: 'gemini-4-carbon-high',
        input_tokens: 18_000, // Dropped from 65K -> 18K: compaction detected!
        cache_read_tokens: 0,
        output_tokens: 400,
        tool_calls: [],
      },
    ]);

    // Child subagent conversation
    writeTranscript(appBrain, childId, [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: iso(-112),
        model: 'gemini-4-neon-high',
        input_tokens: 12_000,
        cache_read_tokens: 5_000,
        output_tokens: 500,
      },
    ]);

    // CLI conversation that will later be deleted from disk
    writeTranscript(cliBrain, deletedId, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: iso(-300),
        content: '<USER_REQUEST>\nCLI quick fix\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: iso(-299),
        model: 'gemini-3.7-flash',
        input_tokens: 5_000,
        cache_read_tokens: 10_000,
        output_tokens: 300,
      },
    ]);

    const ledger = new UsageLedger(dataDir);
    const sync1 = ledger.sync({ forceFull: true });
    assert.equal(sync1.addedSteps, 5);

    const dash1 = ledger.queryDashboard({ preset: '24h', forceSync: true });
    assert.equal(dash1.summary.totalRequests, 5);
    assert.equal(dash1.facets.surfaces.length, 2);

    // Check latency on step 1 (4s -> 200 tok/s) vs step 4 (before USER_INPUT -> null!)
    const step1Row = dash1.tabs.logs.rows.find((r) => r.conversationId === parentId && r.stepIndex === 1);
    const step4Row = dash1.tabs.logs.rows.find((r) => r.conversationId === parentId && r.stepIndex === 4);
    assert.equal(step1Row.durationSec, 4);
    assert.equal(step1Row.tokPerSec, 200);
    assert.equal(step4Row.durationSec, null);
    assert.equal(step4Row.tokPerSec, null);

    // Subagent linkage verified
    const childRow = dash1.tabs.conversations.find((c) => c.conversationId === childId);
    assert.equal(childRow.isSubagent, true);
    assert.equal(childRow.subagentRole, 'Codebase Researcher');

    // Delete CLI conversation on disk -> must remain in historical ledger marked deleted=true!
    rmSync(join(cliBrain, deletedId), { recursive: true, force: true });
    ledger.sync();
    const dash2 = ledger.queryDashboard({ preset: '24h', forceSync: true });
    assert.equal(dash2.summary.totalRequests, 5);
    const deletedConv = dash2.tabs.conversations.find((c) => c.conversationId === deletedId);
    assert.equal(deletedConv.deleted, true);

    // Context analyzer verifies compaction detection, composition, heavy steps & subagents
    const ctx = analyzeConversationContext(parentId, { ledger });
    assert.equal(ctx.found, true);
    assert.equal(ctx.compactionCount, 1);
    assert.equal(ctx.billedContextTokens, 18_000);
    assert.equal(ctx.subagents.length, 1);
    assert.equal(ctx.subagents[0].conversationId, childId);
    assert.equal(ctx.composition.length, 4);

    // Custom pricing override persists and recalculates cost immediately
    saveUserSettings(
      {
        customPricing: [
          {
            pattern: 'gemini-3.7-flash',
            label: 'Custom Flash',
            contextWindow: 1_000_000,
            inputPer1M: 10.0,
            outputPer1M: 20.0,
            cacheReadPer1M: 1.0,
          },
        ],
      },
      dataDir,
    );
    const reloaded = loadUserSettings(dataDir);
    assert.equal(reloaded.customPricing.length, 1);

    // Export CSV works
    const csv = ledger.exportData({ preset: '24h' }, 'csv');
    assert.ok(csv.includes('timestamp,surface,role,project'));
    assert.ok(csv.includes(parentId));

    // Repeated forceFull rescans must compact usage_steps.jsonl without duplicating lines
    ledger.sync({ forceFull: true });
    ledger.sync({ forceFull: true });
    const rawStepLines = readFileSync(join(dataDir, 'usage_steps.jsonl'), 'utf-8').trim().split('\n');
    assert.equal(rawStepLines.length, ledger.stepsByKey.size);

    // Hydrogen & Opus 5 models match dedicated built-in rules (not fallback)
    const hydro = calculateStepCost({ model: 'gemini-4-hydrogen-tiered-high', inputTokens: 1000, outputTokens: 100 });
    assert.equal(hydro.ruleSource, 'builtin');
    assert.equal(hydro.ruleLabel, 'Gemini 4 Hydrogen');
    const opus5 = calculateStepCost({ model: 'claude-opus-5-5-high', inputTokens: 1000, outputTokens: 100 });
    assert.equal(opus5.ruleSource, 'builtin');
    assert.equal(opus5.contextWindow, 1_000_000);
  } finally {
    if (prevGeminiRoot === undefined) delete process.env.AGY_USAGE_GEMINI_ROOT;
    else process.env.AGY_USAGE_GEMINI_ROOT = prevGeminiRoot;
    if (prevDataDir === undefined) delete process.env.AGY_USAGE_DATA_DIR;
    else process.env.AGY_USAGE_DATA_DIR = prevDataDir;
    rmSync(sandbox, { recursive: true, force: true });
  }
});
