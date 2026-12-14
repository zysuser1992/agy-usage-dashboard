import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

function runMcpSession(requests, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, 'bin', 'mcp-server.mjs')], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = [];
    let buf = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf-8');
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`mcp-server exited ${code}: ${stderr}`));
      else resolve(responses);
    });

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

test('MCP server handles initialize, tools/list, resources/read, and empty-arg entrypoint call', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-mcp-test-'));
  try {
    const resps = await runMcpSession(
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'resources/list' },
        { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://agy-usage-dashboard/app.html' } },
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'open_usage_dashboard', arguments: {} } },
      ],
      {
        AGY_USAGE_GEMINI_ROOT: sandbox,
        AGY_USAGE_DATA_DIR: join(sandbox, 'data'),
      },
    );

    const byId = new Map(resps.map((r) => [r.id, r]));

    // 1. Initialize
    assert.equal(byId.get(1).result.serverInfo.name, 'agy-usage-dashboard');
    assert.ok(byId.get(1).result.capabilities.resources);

    // 2. Tools list with global entrypoint & app-only visibility
    const tools = byId.get(2).result.tools;
    const openTool = tools.find((t) => t.name === 'open_usage_dashboard');
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, 'ui://agy-usage-dashboard/app.html');
    assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints[0].type, 'global');

    const appQuery = tools.find((t) => t.name === 'app_query_dashboard');
    assert.deepEqual(appQuery._meta.ui.visibility, ['app']);

    // 3. Resources read returns valid bundled MCP App HTML
    const readRes = byId.get(4).result.contents[0];
    assert.equal(readRes.mimeType, 'text/html;profile=mcp-app');
    assert.ok(readRes.text.includes('<!DOCTYPE html>'));
    assert.ok(readRes.text.length > 10_000);

    // 4. Empty-arg entrypoint call returns structured dashboard payload
    const callRes = byId.get(5).result;
    assert.ok(callRes.structuredContent.dashboard);
    assert.equal(callRes.structuredContent.dashboard.range.preset, '24h');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
