import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  TURN_MESSAGE_REFUSED_WARNING_CODE,
  truncateToolOutput,
  type MessageChunk,
  type ProviderFailure,
  type ProviderStopReason,
  type TokenUsage,
} from '@archon/provider-contract';
import type { EffectiveAntigravityConfig } from './descriptor';
import { classifyProcessExit, classifySpawnError, sanitizeEvidence } from './failure-classifier';
import { tryParseStructuredOutput } from './structured-output';

export interface HeadlessTurnOptions {
  binaryPath: string;
  prompt: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  config: EffectiveAntigravityConfig;
  resumeSessionId?: string;
  jsonSchema: Record<string, unknown>;
  abortSignal?: AbortSignal;
  turnMessages?: AsyncIterable<string>;
}

interface HeadlessUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

interface HeadlessResultEvent {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  num_turns?: number;
  structured_output?: unknown;
  usage?: HeadlessUsage;
}

function mapHeadlessUsage(raw: HeadlessUsage | undefined): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  if (typeof raw.input_tokens !== 'number' && typeof raw.output_tokens !== 'number') {
    return undefined;
  }
  const usage: TokenUsage = {
    input: raw.input_tokens ?? 0,
    output: raw.output_tokens ?? 0,
  };
  if (typeof raw.cache_read_tokens === 'number') {
    usage.cacheRead = raw.cache_read_tokens;
  }
  if (typeof raw.total_tokens === 'number') {
    usage.total = raw.total_tokens;
  }
  return usage;
}

function mapHeadlessStopReason(status: string | undefined): ProviderStopReason | undefined {
  if (!status) return undefined;
  const upper = status.toUpperCase();
  if (upper === 'SUCCESS' || upper === 'COMPLETED' || upper === 'END_TURN') return 'end_turn';
  if (upper === 'MAX_TOKENS') return 'max_tokens';
  if (upper === 'MAX_TURNS' || upper === 'MAX_TURN_REQUESTS') return 'max_turn_requests';
  if (upper === 'REFUSAL') return 'refusal';
  if (upper === 'CANCELLED' || upper === 'CANCELED') return 'cancelled';
  return undefined;
}

function buildHeadlessArgs(opts: HeadlessTurnOptions): string[] {
  const args: string[] = [
    '-p',
    opts.prompt,
    '--output-format',
    'stream-json',
    '--json-schema',
    JSON.stringify(opts.jsonSchema),
  ];
  if (opts.config.model) {
    args.push('--model', opts.config.model);
  }
  if (opts.config.effort) {
    const cliEffort =
      opts.config.effort === 'minimal'
        ? 'low'
        : opts.config.effort === 'ultra' || opts.config.effort === 'persistent'
          ? 'max'
          : opts.config.effort;
    args.push('--effort', cliEffort);
  }
  if (opts.resumeSessionId) {
    args.push('--conversation', opts.resumeSessionId);
  }
  if (opts.config.permissionMode === 'bypass') {
    args.push('--dangerously-skip-permissions');
  }
  if (opts.config.sandbox) {
    args.push('--sandbox');
  }
  if (opts.config.extraArgs.length > 0) {
    args.push(...opts.config.extraArgs);
  }
  return args;
}

/**
 * Phase 2 (Option B) dispatch path: executes `agy -p --output-format stream-json --json-schema`
 * for structured-output turns that do not require interactive `nativeTools` or `turnMessages`.
 *
 * Unlocks grammar-enforced `structured_output`, native `num_turns`, and full token breakdown
 * on personal Gemini Max OAuth (`oauth-personal`).
 */
export async function* runHeadlessStructuredTurn(
  opts: HeadlessTurnOptions
): AsyncGenerator<MessageChunk> {
  const abortSignal = opts.abortSignal;
  if (abortSignal?.aborted) return;

  const detached = process.platform !== 'win32';
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(opts.binaryPath, buildHeadlessArgs(opts), {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached,
    }) as unknown as ChildProcessWithoutNullStreams;
  } catch (spawnErr) {
    const failure = classifySpawnError(spawnErr);
    yield { type: 'result', failure, isError: true, errors: [failure.evidence] };
    yield { type: 'settled' };
    return;
  }

  let exited = false;
  let exitCode: number | null = null;
  let spawnError: Error | undefined;
  let stderrTail = '';

  const killGroup = (sig: NodeJS.Signals) => {
    const pid = child.pid;
    if (!pid) return;
    if (detached) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // fallback
      }
    }
    try {
      child.kill(sig);
    } catch {
      // ignore
    }
  };

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    if (exited) return;
    killGroup('SIGTERM');
    killTimer = setTimeout(() => {
      if (!exited) killGroup('SIGKILL');
    }, 1500);
  };

  const onAbort = () => {
    terminate();
  };
  abortSignal?.addEventListener('abort', onAbort, { once: true });

  const closePromise = new Promise<void>(resolve => {
    child.once('close', code => {
      exited = true;
      exitCode = code;
      if (killTimer) clearTimeout(killTimer);
      resolve();
    });
    child.once('error', err => {
      exited = true;
      spawnError = err;
      if (killTimer) clearTimeout(killTimer);
      resolve();
    });
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrTail += chunk;
    if (stderrTail.length > 4096) stderrTail = stderrTail.slice(-4096);
  });

  let confirmedSessionId: string | undefined;
  let resolvedModelId: string | undefined;
  let resultPayload: HeadlessResultEvent | undefined;
  let replyParts: string[] = [];
  const openTools = new Set<string>();
  const closedTools = new Set<string>();
  let emittedSession = false;

  const pendingRefusals: string[] = [];
  let turnActive = true;
  if (opts.turnMessages) {
    void (async () => {
      for await (const _msg of opts.turnMessages!) {
        if (!turnActive) break;
        pendingRefusals.push(
          'Mid-turn steering messages are not supported during headless structured-output turns.'
        );
      }
    })();
  }

  const stdoutIter = child.stdout as AsyncIterable<Buffer | string>;
  let buf = '';

  try {
    for await (const rawChunk of stdoutIter) {
      if (abortSignal?.aborted) return;
      while (pendingRefusals.length > 0) {
        const message = pendingRefusals.shift()!;
        yield { type: 'warning', code: TURN_MESSAGE_REFUSED_WARNING_CODE, message };
      }
      buf += typeof rawChunk === 'string' ? rawChunk : rawChunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (line.length === 0) continue;

        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }

        const ev = typeof frame.event === 'string' ? frame.event : '';
        if (ev === 'init') {
          const convId = typeof frame.conversation_id === 'string' ? frame.conversation_id : undefined;
          const init = (frame.init && typeof frame.init === 'object'
            ? frame.init
            : {}) as Record<string, unknown>;
          if (typeof init.model === 'string' && init.model.trim().length > 0) {
            resolvedModelId = init.model.trim();
          }
          if (convId && !emittedSession) {
            confirmedSessionId = convId;
            emittedSession = true;
            yield { type: 'session', sessionId: convId };
          }
          continue;
        }

        if (ev === 'step_update' && frame.step_update && typeof frame.step_update === 'object') {
          const su = frame.step_update as Record<string, unknown>;
          const stepType = typeof su.step_type === 'string' ? su.step_type : '';
          const state = typeof su.state === 'string' ? su.state : '';
          const stepIdx = typeof su.step_index === 'number' ? su.step_index : 0;

          if (stepType === 'tool') {
            const toolCallId = `agy-step-${stepIdx}`;
            const toolInfo = (su.tool_info && typeof su.tool_info === 'object'
              ? su.tool_info
              : {}) as Record<string, unknown>;
            const name =
              typeof su.tool_name === 'string' && su.tool_name.length > 0
                ? su.tool_name
                : typeof toolInfo.name === 'string' && toolInfo.name.length > 0
                  ? toolInfo.name
                  : 'tool';

            if (!openTools.has(toolCallId) && !closedTools.has(toolCallId)) {
              openTools.add(toolCallId);
              yield {
                type: 'tool_call',
                toolCallId,
                name,
                ...(toolInfo.parameters !== undefined
                  ? { rawInput: toolInfo.parameters as never }
                  : {}),
              };
            }
            if ((state === 'DONE' || state === 'ERROR' || state === 'FAILED' || state === 'CANCELLED') && !closedTools.has(toolCallId)) {
              openTools.delete(toolCallId);
              closedTools.add(toolCallId);
              const outStr = typeof toolInfo.output === 'string' ? toolInfo.output : undefined;
              const truncated = outStr !== undefined ? truncateToolOutput(outStr) : undefined;
              const status =
                state === 'ERROR' || state === 'FAILED'
                  ? 'failed'
                  : state === 'CANCELLED'
                    ? 'cancelled'
                    : 'completed';
              yield {
                type: 'tool_call_update',
                toolCallId,
                status,
                ...(truncated ?? {}),
              };
            }
            continue;
          }

          if (stepType === 'agent_response') {
            const thought = typeof su.thought_delta === 'string' ? su.thought_delta : '';
            if (thought.length > 0) {
              yield { type: 'agent_thought_chunk', text: thought };
            }
            const text = typeof su.text_delta === 'string' ? su.text_delta : '';
            if (text.length > 0) {
              replyParts.push(text);
              yield { type: 'agent_message_chunk', text };
            }
            continue;
          }
        }

        if (ev === 'result' && frame.result && typeof frame.result === 'object') {
          resultPayload = frame.result as HeadlessResultEvent;
          if (!confirmedSessionId && typeof resultPayload.conversation_id === 'string') {
            confirmedSessionId = resultPayload.conversation_id;
          }
        }
      }
    }

    await closePromise;
    turnActive = false;
    if (abortSignal?.aborted) return;
    while (pendingRefusals.length > 0) {
      const message = pendingRefusals.shift()!;
      yield { type: 'warning', code: TURN_MESSAGE_REFUSED_WARNING_CODE, message };
    }

    // Close any still-open tools as cancelled
    for (const toolCallId of [...openTools]) {
      openTools.delete(toolCallId);
      closedTools.add(toolCallId);
      yield { type: 'tool_call_update', toolCallId, status: 'cancelled' };
    }

    if (spawnError) {
      const failure = classifySpawnError(spawnError);
      yield {
        type: 'result',
        ...(confirmedSessionId ? { sessionId: confirmedSessionId } : {}),
        failure,
        isError: true,
        errors: [failure.evidence],
      };
      yield { type: 'settled' };
      return;
    }

    if (resultPayload) {
      const isOk = (resultPayload.status ?? 'SUCCESS').toUpperCase() === 'SUCCESS';
      const text = resultPayload.response ?? replyParts.join('');
      const tokens = mapHeadlessUsage(resultPayload.usage);
      const stopReason = mapHeadlessStopReason(resultPayload.status);
      const structuredOutput =
        resultPayload.structured_output !== undefined
          ? resultPayload.structured_output
          : tryParseStructuredOutput(text);

      if (!isOk) {
        const evidence = sanitizeEvidence(
          resultPayload.error ?? `agy -p returned status ${String(resultPayload.status)}`
        );
        const failure: ProviderFailure = { class: 'unknown', evidence };
        yield {
          type: 'result',
          ...(confirmedSessionId ? { sessionId: confirmedSessionId } : {}),
          ...(resolvedModelId ? { resolvedModel: { id: resolvedModelId } } : {}),
          ...(tokens ? { tokens } : {}),
          ...(typeof resultPayload.num_turns === 'number' ? { numTurns: resultPayload.num_turns } : {}),
          ...(stopReason ? { stopReason } : {}),
          failure,
          isError: true,
          errors: [failure.evidence],
        };
        yield { type: 'settled' };
        return;
      }

      yield {
        type: 'result',
        ...(confirmedSessionId ? { sessionId: confirmedSessionId } : {}),
        ...(text.length > 0 ? { text } : {}),
        ...(tokens ? { tokens } : {}),
        ...(structuredOutput !== undefined ? { structuredOutput } : {}),
        ...(typeof resultPayload.num_turns === 'number' ? { numTurns: resultPayload.num_turns } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(resolvedModelId ? { resolvedModel: { id: resolvedModelId } } : {}),
        ...(opts.resumeSessionId
          ? { resumed: confirmedSessionId === opts.resumeSessionId }
          : {}),
      };
      yield { type: 'settled' };
      return;
    }

    // Exited without a result event
    const failure = classifyProcessExit(exitCode, stderrTail);
    yield {
      type: 'result',
      ...(confirmedSessionId ? { sessionId: confirmedSessionId } : {}),
      failure,
      isError: true,
      errors: [failure.evidence],
    };
    yield { type: 'settled' };
  } finally {
    turnActive = false;
    abortSignal?.removeEventListener('abort', onAbort);
    if (killTimer) clearTimeout(killTimer);
    if (!exited) terminate();
  }
}
