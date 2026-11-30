import { randomBytes } from 'node:crypto';
import type { NativeTool, NativeToolInputSchema, NativeToolProperty } from '@archon/provider-contract';

export interface LoopbackMcpBridge {
  url: string;
  token: string;
  acpServerEntry: {
    type: 'http';
    name: string;
    url: string;
    headers: Array<{ name: string; value: string }>;
  };
  close: () => Promise<void>;
}


function toMcpPropertySchema(prop: NativeToolProperty): Record<string, unknown> {
  if (prop.kind === 'enum') {
    return {
      type: 'string',
      enum: [...prop.values],
      ...(prop.description ? { description: prop.description } : {}),
    };
  }
  return {
    type: prop.kind,
    ...(prop.description ? { description: prop.description } : {}),
  };
}

function toMcpJsonSchema(schema: NativeToolInputSchema): Record<string, unknown> {
  if ('jsonSchema' in schema) {
    return schema.jsonSchema;
  }
  const properties: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    properties[key] = toMcpPropertySchema(prop);
  }
  return {
    type: 'object',
    properties,
    required: [...schema.required],
  };
}

interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Ephemeral per-turn loopback Streamable HTTP MCP server (`127.0.0.1:0`) bridging
 * Antigravity ACP tool calls to Archon host-provided `NativeTool` handlers.
 *
 * Secured with a per-turn 256-bit random Bearer token and gated on turn liveness.
 */
export function startNativeToolsMcpBridge(options: {
  tools: readonly NativeTool[];
  isTurnActive: () => boolean;
  abortSignal?: AbortSignal;
}): LoopbackMcpBridge {
  const token = randomBytes(32).toString('hex');
  const expectedAuth = `Bearer ${token}`;
  const toolMap = new Map<string, NativeTool>();
  for (const tool of options.tools) {
    toolMap.set(tool.name, tool);
  }

  let closed = false;
  let callCounter = 0;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req: Request): Promise<Response> {
      if (closed) {
        return new Response('Bridge closed', { status: 410 });
      }
      const authHeader = req.headers.get('authorization');
      if (authHeader !== expectedAuth) {
        return new Response('Unauthorized', { status: 401 });
      }
      const url = new URL(req.url);
      if (url.pathname !== '/mcp') {
        return new Response('Not Found', { status: 404 });
      }
      if (req.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (req.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
      }

      let body: McpJsonRpcRequest;
      try {
        body = (await req.json()) as McpJsonRpcRequest;
      } catch {
        return Response.json(
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
          { status: 400 }
        );
      }

      const id = body.id;
      const method = body.method ?? '';

      // Notifications (no id) get 202 Accepted
      if (id === undefined) {
        return new Response(null, { status: 202 });
      }

      if (method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'archon-native-tools', version: '0.1.0' },
          },
        });
      }

      if (method === 'ping') {
        return Response.json({ jsonrpc: '2.0', id, result: {} });
      }

      if (method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id,
          result: {
            tools: options.tools.map(t => ({
              name: t.name,
              description: t.description,
              inputSchema: toMcpJsonSchema(t.inputSchema),
            })),
          },
        });
      }

      if (method === 'tools/call') {
        if (!options.isTurnActive() || options.abortSignal?.aborted) {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Turn is no longer active' }],
            },
          });
        }

        const params = body.params ?? {};
        const name = typeof params.name === 'string' ? params.name : '';
        const rawArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};

        const tool = toolMap.get(name);
        if (!tool) {
          return Response.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown native tool: ${name}` },
          });
        }

        const providerCallId = `archon-nt-${++callCounter}`;
        try {
          const text = await tool.handler(rawArgs, { providerCallId });
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text }],
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: message }],
            },
          });
        }
      }

      return Response.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    },
  });

  const bridgeUrl = `http://127.0.0.1:${server.port}/mcp`;

  return {
    url: bridgeUrl,
    token,
    acpServerEntry: {
      type: 'http',
      name: 'archon',
      url: bridgeUrl,
      headers: [{ name: 'Authorization', value: expectedAuth }],
    },
    async close() {
      if (closed) return;
      closed = true;
      await server.stop(true);
    },
  };
}
