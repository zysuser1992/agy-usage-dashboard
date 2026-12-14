import { createInterface } from 'node:readline';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/**
 * Lightweight zero-dependency MCP Server over stdio (newline-delimited JSON-RPC 2.0).
 * Supports tools (including SEP-1865 `_meta` UI metadata & entrypoints) and resources (`ui://`).
 */
export class SimpleMcpServer {
  constructor({ name, version }) {
    this.serverInfo = { name, version };
    this.tools = new Map();
    this.resources = new Map();
  }

  registerTool(definition, handler) {
    this.tools.set(definition.name, { definition, handler });
  }

  registerResource(definition, reader) {
    this.resources.set(definition.uri, { definition, reader });
  }

  send(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  sendResult(id, result) {
    this.send({ jsonrpc: '2.0', id, result });
  }

  sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this.send({ jsonrpc: '2.0', id, error });
  }

  async handleRequest(msg) {
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      if (method === 'initialize') {
        const clientVersion = params?.protocolVersion;
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
          ? clientVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        if (!isNotification) {
          this.sendResult(id, {
            protocolVersion: negotiated,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: this.serverInfo,
          });
        }
        return;
      }

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return;
      }

      if (method === 'ping') {
        if (!isNotification) this.sendResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        const tools = [...this.tools.values()].map((t) => t.definition);
        if (!isNotification) this.sendResult(id, { tools });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const entry = this.tools.get(toolName);
        if (!entry) {
          if (!isNotification) this.sendError(id, -32602, `Unknown tool: ${toolName}`);
          return;
        }
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const result = await entry.handler(args, params?._meta || {});
        if (!isNotification) {
          this.sendResult(id, result);
        }
        return;
      }

      if (method === 'resources/list') {
        const resources = [...this.resources.values()].map((r) => r.definition);
        if (!isNotification) this.sendResult(id, { resources });
        return;
      }

      if (method === 'resources/read') {
        const uri = params?.uri;
        const entry = this.resources.get(uri);
        if (!entry) {
          if (!isNotification) this.sendError(id, -32002, `Resource not found: ${uri}`);
          return;
        }
        const content = await entry.reader(uri);
        if (!isNotification) {
          this.sendResult(id, {
            contents: [
              {
                uri,
                mimeType: entry.definition.mimeType,
                text: content,
                ...(entry.definition._meta ? { _meta: entry.definition._meta } : {}),
              },
            ],
          });
        }
        return;
      }

      if (!isNotification) {
        this.sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      if (!isNotification) {
        this.sendError(id, -32603, err?.message || 'Internal error');
      }
    }
  }

  start() {
    const rl = createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      void this.handleRequest(msg);
    });
  }
}
