import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { MessageChunk, NativeTool } from '@archon/provider-contract';
import { AntigravityProvider } from '../src/provider';
import { startNativeToolsMcpBridge } from '../src/native-tools-mcp';

const FAKE_AGY = join(import.meta.dir, 'fake-agy-acp.ts');

describe('Loopback MCP bridge for nativeTools', () => {
  test('bridges agy acp MCP tools/call into host NativeTool handler and closes after settlement', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });
    const receivedCalls: Array<{ input: Record<string, unknown>; providerCallId?: string }> = [];

    const echoTool: NativeTool = {
      name: 'archon_echo',
      description: 'Echoes input value',
      inputSchema: {
        properties: { value: { kind: 'string', description: 'Value to echo' } },
        required: ['value'],
      },
      async handler(input, call) {
        receivedCalls.push({ input, providerCallId: call?.providerCallId });
        return `echo:${String(input.value)}`;
      },
    };

    const chunks: MessageChunk[] = [];
    for await (const c of provider.sendQuery('Call native tool', process.cwd(), undefined, {
      env: { FAKE_AGY_SCENARIO: 'native-tools' },
      nativeTools: [echoTool],
    })) {
      chunks.push(c);
    }

    expect(receivedCalls).toHaveLength(1);
    expect(receivedCalls[0]?.input).toEqual({ value: 'hello-archon' });
    expect(receivedCalls[0]?.providerCallId).toMatch(/^archon-nt-\d+$/);

    const result = chunks.find(c => c.type === 'result');
    expect(result?.type === 'result' && result.text).toBe('Tool replied: echo:hello-archon');
    expect(chunks.at(-1)?.type).toBe('settled');
  });

  test('enforces Bearer token auth and catches throwing handlers without crashing turn', async () => {
    let active = true;
    const bridge = startNativeToolsMcpBridge({
      tools: [
        {
          name: 'boom',
          description: 'Always throws',
          inputSchema: { properties: {}, required: [] },
          async handler() {
            throw new Error('handler exploded cleanly');
          },
        },
      ],
      isTurnActive: () => active,
    });

    try {
      const unauth = await fetch(bridge.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(unauth.status).toBe(401);

      const errResp = await fetch(bridge.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'boom', arguments: {} },
        }),
      });
      const json = (await errResp.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(json.result.isError).toBe(true);
      expect(json.result.content[0]?.text).toBe('handler exploded cleanly');

      active = false;
      const lateResp = await fetch(bridge.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'boom', arguments: {} },
        }),
      });
      const lateJson = (await lateResp.json()) as { result: { isError: boolean } };
      expect(lateJson.result.isError).toBe(true);
    } finally {
      await bridge.close();
    }
  });
});
