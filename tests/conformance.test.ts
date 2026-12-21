import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  checkCredentialStatuses,
  runProviderConformance,
} from '@archon/provider-contract/conformance';
import { connectProvider } from '@archon/provider-contract/plugin';
import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { TURN_MESSAGE_REFUSED_WARNING_CODE, type MessageChunk } from '@archon/provider-contract';
import { AntigravityProvider } from '../src/provider';
import { ANTIGRAVITY_CAPABILITIES } from '../src/capabilities';

const FAKE_AGY = join(import.meta.dir, 'fake-agy-acp.ts');
const COMPILED_BIN = join(import.meta.dir, '..', 'dist', 'archon-provider-antigravity');

async function collect(iter: AsyncIterable<MessageChunk>): Promise<MessageChunk[]> {
  const out: MessageChunk[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

describe('AntigravityProvider conformance (in-process)', () => {
  test('passes official Archon runProviderConformance suite', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });

    const violations = await runProviderConformance({
      capabilities: ANTIGRAVITY_CAPABILITIES,
      turns: [
        {
          name: 'normal turn',
          run: () => provider.sendQuery('Say hello', process.cwd(), undefined, { env: { FAKE_AGY_SCENARIO: 'normal' } }),
        },
        {
          name: 'resumed turn',
          run: () =>
            provider.sendQuery('Continue', process.cwd(), 'prior-sess-42', {
              env: { FAKE_AGY_SCENARIO: 'normal' },
            }),
        },
        {
          name: 'structured output turn',
          run: () =>
            provider.sendQuery('Return JSON', process.cwd(), undefined, {
              env: { FAKE_AGY_SCENARIO: 'structured' },
              outputFormat: {
                type: 'json_schema',
                schema: { type: 'object', properties: { ok: { type: 'boolean' }, score: { type: 'number' } } },
              },
            }),
        },
      ],
      toolTurn: {
        name: 'two tool calls with one left open (cancelled)',
        run: () =>
          provider.sendQuery('Run tools', process.cwd(), undefined, {
            env: { FAKE_AGY_SCENARIO: 'tool-turn' },
          }),
      },
      failureCases: [
        {
          name: 'auth required (-32000)',
          expected: 'auth',
          evidence: 'Authentication required',
          run: () =>
            provider.sendQuery('Hello', process.cwd(), undefined, {
              env: { FAKE_AGY_SCENARIO: 'auth-error' },
            }),
        },
        {
          name: 'rate limited (429)',
          expected: 'rate_limited',
          evidence: 'Too Many Requests',
          run: () =>
            provider.sendQuery('Hello', process.cwd(), undefined, {
              env: { FAKE_AGY_SCENARIO: 'rate-limited' },
            }),
        },
        {
          name: 'overloaded (503)',
          expected: 'overloaded',
          evidence: 'Service Unavailable',
          run: () =>
            provider.sendQuery('Hello', process.cwd(), undefined, {
              env: { FAKE_AGY_SCENARIO: 'overloaded' },
            }),
        },
        {
          name: 'non-Gemini model rejected as misconfigured',
          expected: 'misconfigured',
          evidence: 'Gemini models only',
          run: () =>
            provider.sendQuery('Hello', process.cwd(), undefined, {
              model: 'claude-opus-5-5',
            }),
        },
      ],
    });

    expect(violations).toEqual([]);
  });

  test('passes Archon checkCredentialStatuses without leaking secrets', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });
    const secret = 'AIzaSyTEST_SECRET_VALUE_DO_NOT_LEAK_999';

    const violations = await checkCredentialStatuses([
      {
        name: 'archon-delivered GEMINI_API_KEY',
        expected: 'usable',
        secret,
        check: () =>
          provider.checkCredential({
            env: { GEMINI_API_KEY: secret },
            userCredentialEnvKeys: ['GEMINI_API_KEY'],
            signal: AbortSignal.timeout(5000),
          }),
      },
      {
        name: 'native OAuth session usable',
        expected: 'usable',
        secret,
        check: () =>
          provider.checkCredential({
            env: { FAKE_AGY_SCENARIO: 'normal', UNRELATED_SECRET: secret },
            signal: AbortSignal.timeout(5000),
          }),
      },
      {
        name: 'native OAuth not connected (-32000)',
        expected: 'not_connected',
        secret,
        check: () =>
          provider.checkCredential({
            env: { FAKE_AGY_SCENARIO: 'auth-error', UNRELATED_SECRET: secret },
            signal: AbortSignal.timeout(5000),
          }),
      },
      {
        name: 'missing agy binary reports check_failed',
        expected: 'check_failed',
        secret,
        check: () =>
          new AntigravityProvider({ binaryPathOverride: '/nonexistent/path/agy' }).checkCredential({
            env: { UNRELATED_SECRET: secret },
            signal: AbortSignal.timeout(5000),
          }),
      },
    ]);

    expect(violations).toEqual([]);
  });

  test('coalesces blocks, truncates >16384 tool output, parses structured output, handles resume fallback & steering refusal', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });

    // 1. Tool truncation + coalescing
    const toolChunks = await collect(
      provider.sendQuery('Run tools', process.cwd(), undefined, {
        env: { FAKE_AGY_SCENARIO: 'tool-turn' },
      })
    );
    const thought = toolChunks.find(c => c.type === 'agent_thought_chunk');
    expect(thought).toEqual({ type: 'agent_thought_chunk', text: 'Plan: run two tools.' });
    const tc1Update = toolChunks.find(c => c.type === 'tool_call_update' && c.toolCallId === 'tc-1');
    expect(tc1Update?.type === 'tool_call_update' && tc1Update.outputTruncated).toBe(true);
    expect(tc1Update?.type === 'tool_call_update' && tc1Update.output?.length).toBe(16_384);
    const tc2Update = toolChunks.find(c => c.type === 'tool_call_update' && c.toolCallId === 'tc-2');
    expect(tc2Update?.type === 'tool_call_update' && tc2Update.status).toBe('cancelled');

    // 2. Structured output extraction
    const structChunks = await collect(
      provider.sendQuery('JSON', process.cwd(), undefined, {
        env: { FAKE_AGY_SCENARIO: 'structured' },
        outputFormat: { type: 'json_schema', schema: { type: 'object' } },
      })
    );
    const structResult = structChunks.find(c => c.type === 'result');
    expect(structResult?.type === 'result' && structResult.structuredOutput).toEqual({ ok: true, score: 99 });

    // 3. Resume fallback sets resumed: false
    const missChunks = await collect(
      provider.sendQuery('Resume missing', process.cwd(), 'missing-id', {
        env: { FAKE_AGY_SCENARIO: 'resume-miss' },
      })
    );
    const missResult = missChunks.find(c => c.type === 'result');
    expect(missResult?.type === 'result' && missResult.resumed).toBe(false);

    // 4. Mid-turn steering refusal emits TURN_MESSAGE_REFUSED_WARNING_CODE + continuesPreviousBlock
    async function* steeringMsgs() {
      await new Promise(r => setTimeout(r, 30));
      yield 'Please focus on tests';
    }
    const steerChunks = await collect(
      provider.sendQuery('Long turn', process.cwd(), undefined, {
        env: { FAKE_AGY_SCENARIO: 'steering-refused' },
        turnMessages: steeringMsgs(),
      })
    );
    const warn = steerChunks.find(c => c.type === 'warning');
    expect(warn?.type === 'warning' && warn.code).toBe(TURN_MESSAGE_REFUSED_WARNING_CODE);
    const continued = steerChunks.find(
      c => c.type === 'agent_message_chunk' && c.continuesPreviousBlock === true
    );
    expect(continued).toBeDefined();
  });

  test('listModels filters strictly to Gemini models', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });
    // The host passes the install env; the fake `agy` is a bun script, so it needs PATH from it.
    const env = { PATH: process.env.PATH ?? '' };
    const list = await provider.listModels({ scope: 'install', env, signal: AbortSignal.timeout(5000) });
    expect(list.state).toBe('models');
    expect(list.state === 'models' && list.models.map(m => m.id)).toEqual(['gemini-4-neon', 'gemini-3.8-flash']);
  });

  test('listModels answers unsupported for the user scope, so the install login is never shown as the user\'s', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: FAKE_AGY });
    const list = await provider.listModels({ scope: 'user', env: {}, signal: AbortSignal.timeout(5000) });
    expect(list).toEqual({ state: 'unsupported' });
  });

  test('listModels answers failed with a reason when agy is not found', async () => {
    const provider = new AntigravityProvider({ binaryPathOverride: '/nonexistent/path/agy' });
    const list = await provider.listModels({ scope: 'install', env: {}, signal: AbortSignal.timeout(5000) });
    expect(list.state).toBe('failed');
  });
});

describe('Compiled binary Protocol 8 stdio conformance', () => {
  test('compiled binary passes Protocol 8 connectProvider handshake and turn execution', async () => {
    const child = spawn(COMPILED_BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const connected = await connectProvider({
      readable: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
      writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    });

    try {
      expect(connected.descriptor.id).toBe('antigravity');
      expect(connected.descriptor.protocol).toBe(PROVIDER_PLUGIN_PROTOCOL);
      expect(connected.descriptor.capabilities.nativeTools).toBe(true);
      expect(connected.descriptor.capabilities.tokenReporting).toBe(true);

      const chunks = await collect(
        connected.sendQuery('Hi over stdio', process.cwd(), undefined, {
          assistantConfig: { binaryPath: FAKE_AGY },
          env: { FAKE_AGY_SCENARIO: 'normal' },
        })
      );
      const result = chunks.find(c => c.type === 'result');
      expect(result?.type === 'result' && result.text).toBe('Hello world!');
      expect(result?.type === 'result' && result.tokens?.input).toBe(80);
      expect(chunks.at(-1)?.type).toBe('settled');
    } finally {
      await connected.close();
      child.kill();
    }
  });
});
