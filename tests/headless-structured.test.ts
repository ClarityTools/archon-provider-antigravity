import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { createTurnMessageQueue, TURN_MESSAGE_REFUSED_WARNING_CODE, type MessageChunk } from '@archon/provider-contract';
import { AntigravityProvider } from '../src/provider';

const FAKE_AGY = join(import.meta.dir, 'fake-agy-acp.ts');

describe('Phase 2 (Option B) hybrid stream-json structured output router', () => {
  test('routes structured-output turn without nativeTools through agy -p stream-json --json-schema with numTurns & tools', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });
    const chunks: MessageChunk[] = [];
    for await (const c of provider.sendQuery('Inspect dir and return JSON', process.cwd(), undefined, {
      model: 'gemini-3.8-flash',
      outputFormat: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, score: { type: 'integer' } },
          required: ['ok', 'score'],
        },
      },
    })) {
      chunks.push(c);
    }

    expect(chunks.find(c => c.type === 'session')).toEqual({
      type: 'session',
      sessionId: 'headless-conv-001',
    });
    expect(chunks.some(c => c.type === 'tool_call' && c.name === 'list_dir')).toBe(true);
    expect(chunks.some(c => c.type === 'tool_call_update' && c.status === 'completed')).toBe(true);

    const result = chunks.find(c => c.type === 'result');
    expect(result?.type).toBe('result');
    if (result?.type === 'result') {
      expect(result.structuredOutput).toEqual({ ok: true, score: 99 });
      expect(result.numTurns).toBe(2);
      expect(result.tokens).toEqual({ input: 150, output: 18, cacheRead: 64, total: 180 });
      expect(result.resolvedModel).toEqual({ id: 'gemini-3.8-flash' });
      expect(result.stopReason).toBe('end_turn');
    }
    expect(chunks.at(-1)?.type).toBe('settled');
  });

  test('falls back to ACP path when both outputFormat and nativeTools are requested', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });
    const chunks: MessageChunk[] = [];
    for await (const c of provider.sendQuery('JSON + tool', process.cwd(), undefined, {
      env: { FAKE_AGY_SCENARIO: 'structured' },
      outputFormat: { type: 'json_schema', schema: { type: 'object' } },
      nativeTools: [
        {
          name: 'noop',
          description: 'noop',
          inputSchema: { properties: {}, required: [] },
          async handler() {
            return 'ok';
          },
        },
      ],
    })) {
      chunks.push(c);
    }

    const session = chunks.find(c => c.type === 'session');
    expect(session?.type === 'session' && session.sessionId).toBe('fake-sess-001');
    const result = chunks.find(c => c.type === 'result');
    expect(result?.type === 'result' && result.structuredOutput).toEqual({ ok: true, score: 99 });
    expect(chunks.at(-1)?.type).toBe('settled');
  });

  test('still uses headless path when Protocol 4 attaches turnMessages queue and refuses mid-turn text', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });
    const queue = createTurnMessageQueue();
    queue.push('steer mid-turn');
    queue.close();

    const chunks: MessageChunk[] = [];
    for await (const c of provider.sendQuery('Inspect dir and return JSON', process.cwd(), undefined, {
      model: 'gemini-3.8-flash',
      turnMessages: queue,
      outputFormat: {
        type: 'json_schema',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
    })) {
      chunks.push(c);
    }

    expect(chunks.find(c => c.type === 'session')).toEqual({
      type: 'session',
      sessionId: 'headless-conv-001',
    });
    expect(
      chunks.some(c => c.type === 'warning' && c.code === TURN_MESSAGE_REFUSED_WARNING_CODE)
    ).toBe(true);
    const result = chunks.find(c => c.type === 'result');
    expect(result?.type === 'result' && result.numTurns).toBe(2);
    expect(chunks.at(-1)?.type).toBe('settled');
  });
});
