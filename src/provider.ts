import {
  buildProviderSubprocessEnv,
  TURN_MESSAGE_REFUSED_WARNING_CODE,
  type CredentialStatus,
  type EffortRung,
  type IAgentProvider,
  type MessageChunk,
  type ProviderCapabilities,
  type ProviderDiagnostics,
  type ProviderFailure,
  type ListModelsRequest,
  type ProviderModelCatalog,
  type SendQueryOptions,
  systemPromptText,
} from '@archon/provider-contract';
import type { ProviderLogSink } from '@archon/provider-contract/plugin/wire';
import {
  AcpChildClient,
  AcpProcessError,
  AcpRpcError,
  type AcpConfigOption,
  type AcpNewSessionResult,
} from './acp-client';
import { resolveAgyBinary } from './binary-resolver';
import { ANTIGRAVITY_CAPABILITIES } from './capabilities';
import {
  isGeminiModelId,
  PROVIDER_ID,
  resolveAntigravityConfig,
  type EffectiveAntigravityConfig,
} from './descriptor';
import { sanitizeEvidence } from './failure-classifier';
import { runHeadlessStructuredTurn } from './headless-client';
import { startNativeToolsMcpBridge, type LoopbackMcpBridge } from './native-tools-mcp';
import { AcpStreamMapper, mapAcpStopReason, mapAcpUsage } from './stream-mapper';
import { augmentPromptForJsonSchema, tryParseStructuredOutput } from './structured-output';

export interface AntigravityProviderOptions {
  log?: ProviderLogSink;
  /** Override binary path (used by tests with fake-agy-acp). */
  binaryPathOverride?: string;
}

class AsyncChunkQueue<T> {
  private buffer: T[] = [];
  private waiters: Array<(item: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.buffer.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as never, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      if (this.buffer.length > 0) {
        yield this.buffer.shift()!;
        continue;
      }
      if (this.closed) return;
      const next = await new Promise<IteratorResult<T>>(resolve => {
        this.waiters.push(resolve);
      });
      if (next.done) return;
      yield next.value;
    }
  }
}

function buildAgyArgs(config: EffectiveAntigravityConfig): string[] {
  const args = ['acp', '--stdio'];
  if (config.permissionMode === 'bypass') {
    args.push('--dangerously-skip-permissions');
  }
  if (config.sandbox) {
    args.push('--sandbox');
  }
  if (config.extraArgs.length > 0) {
    args.push(...config.extraArgs);
  }
  return args;
}

function selectThoughtLevel(
  requested: EffortRung,
  configOptions?: AcpConfigOption[]
): string {
  const opt = configOptions?.find(o => o.id === 'thought_level' || o.category === 'thought_level');
  const allowed = opt?.options?.map(v => v.value) ?? [];
  if (allowed.length === 0 || allowed.includes(requested)) {
    return requested;
  }
  // Map `max` -> `xhigh` -> `high` when server ladder caps below `max`
  const fallbacks: Record<EffortRung, string[]> = {
    persistent: ['persistent', 'ultra', 'max', 'xhigh', 'high', 'medium', 'low'],
    ultra: ['ultra', 'max', 'xhigh', 'high', 'medium', 'low'],
    max: ['max', 'xhigh', 'high', 'medium', 'low'],
    xhigh: ['xhigh', 'high', 'medium', 'low'],
    high: ['high', 'medium', 'low'],
    medium: ['medium', 'low', 'high'],
    low: ['low', 'medium'],
    minimal: ['minimal', 'low', 'medium'],
  };
  for (const candidate of fallbacks[requested]) {
    if (allowed.includes(candidate)) return candidate;
  }
  return requested;
}

function composeSystemPromptAppend(options?: SendQueryOptions): string | undefined {
  const parts: string[] = [];
  const system = options?.systemPrompt === undefined ? '' : systemPromptText(options.systemPrompt).trim();
  if (system.length > 0) {
    parts.push(system);
  }
  if (typeof options?.appendSystemPrompt === 'string' && options.appendSystemPrompt.trim().length > 0) {
    parts.push(options.appendSystemPrompt.trim());
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function extractResolvedModelId(
  session: AcpNewSessionResult,
  requestedModel?: string
): string | undefined {
  const modelOpt = session.configOptions?.find(o => o.id === 'model' || o.category === 'model');
  const fromConfig = modelOpt?.currentValue?.trim();
  if (fromConfig && fromConfig.length > 0) return fromConfig;
  const fromModels = session.models?.currentModelId?.trim();
  if (fromModels && fromModels.length > 0) return fromModels;
  // Never echo an unresolved alias; only return confirmed model when verified in available list
  if (requestedModel && modelOpt?.options?.some(o => o.value === requestedModel)) {
    return requestedModel;
  }
  return undefined;
}

export class AntigravityProvider implements IAgentProvider {
  private readonly log?: ProviderLogSink;
  private readonly binaryPathOverride?: string;

  constructor(options: AntigravityProviderOptions = {}) {
    this.log = options.log;
    this.binaryPathOverride = options.binaryPathOverride;
  }

  getType(): string {
    return PROVIDER_ID;
  }

  getCapabilities(): ProviderCapabilities {
    return ANTIGRAVITY_CAPABILITIES;
  }

  async resolveCredentialModel(request: {
    model?: string;
    assistantConfig?: SendQueryOptions['assistantConfig'];
    cwd: string;
  }): Promise<string | undefined> {
    const config = resolveAntigravityConfig(request.assistantConfig, undefined, request.model);
    return config.model;
  }

  private resolveBinary(assistantConfig?: Record<string, unknown>, env?: NodeJS.ProcessEnv) {
    if (this.binaryPathOverride) {
      return resolveAgyBinary(this.binaryPathOverride, env);
    }
    const config = resolveAntigravityConfig(assistantConfig);
    return resolveAgyBinary(config.binaryPath, env);
  }

  async checkCredential(request: {
    assistantConfig?: SendQueryOptions['assistantConfig'];
    env: Record<string, string>;
    signal: AbortSignal;
    userCredentialEnvKeys?: readonly string[];
  }): Promise<CredentialStatus> {
    // 1. If Archon delivered GEMINI_API_KEY via stored credential, report usable/archon.
    const deliveredKeys = new Set(request.userCredentialEnvKeys ?? []);
    if (request.env.GEMINI_API_KEY && request.env.GEMINI_API_KEY.trim().length > 0) {
      return {
        state: 'usable',
        source: deliveredKeys.has('GEMINI_API_KEY') ? 'archon' : 'native',
      };
    }

    // 2. Zero-spend native OAuth check via `agy acp` initialize + session/new.
    const resolved = this.resolveBinary(request.assistantConfig, request.env);
    if (!resolved) {
      return {
        state: 'check_failed',
        source: 'native',
        evidence: 'Antigravity CLI (`agy`) not found on PATH or in ~/.gemini/bin/agy',
      };
    }

    const client = new AcpChildClient({
      binaryPath: resolved.path,
      args: ['acp', '--stdio'],
      cwd: process.cwd(),
      env: { ...process.env, ...request.env } as Record<string, string>,
      permissionMode: 'deny_unapproved',
    });

    try {
      await client.initialize(request.signal);
      await client.newSession({ cwd: process.cwd(), mcpServers: [] }, request.signal);
      return { state: 'usable', source: 'native' };
    } catch (err) {
      if (err instanceof AcpRpcError) {
        if (err.failure.class === 'auth') {
          return { state: 'not_connected', source: 'native' };
        }
        return {
          state: 'check_failed',
          source: 'native',
          evidence: err.failure.evidence,
        };
      }
      return {
        state: 'check_failed',
        source: 'native',
        evidence: sanitizeEvidence(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      await client.terminate(500);
    }
  }

  async diagnose(request: {
    signal: AbortSignal;
    assistantConfig?: SendQueryOptions['assistantConfig'];
  }): Promise<ProviderDiagnostics> {
    const checks: ProviderDiagnostics['checks'] = [];
    const env = Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)
    );

    const resolved = this.resolveBinary(request.assistantConfig, env);
    if (!resolved) {
      checks.push({
        id: 'binary',
        label: 'Antigravity CLI (`agy`)',
        status: 'fail',
        message: 'Antigravity CLI (`agy`) binary not found on PATH or ~/.gemini/bin/agy',
        remedy: 'Install Antigravity CLI or set assistants.antigravity.binaryPath',
      });
      return { checks };
    }

    checks.push({
      id: 'binary',
      label: 'Antigravity CLI (`agy`)',
      status: 'ok',
      message: `Found agy at ${resolved.path} (${resolved.source})`,
    });

    const client = new AcpChildClient({
      binaryPath: resolved.path,
      args: ['acp', '--stdio'],
      cwd: process.cwd(),
      env,
      permissionMode: 'deny_unapproved',
    });

    try {
      const init = await client.initialize(request.signal);
      const serverName = init.agentInfo?.name ?? 'Antigravity ACP Server';
      const serverVer = init.agentInfo?.version ?? 'unknown';
      checks.push({
        id: 'acp-handshake',
        label: 'ACP Handshake',
        status: 'ok',
        message: `${serverName} v${serverVer} (protocol ${String(init.protocolVersion)})`,
      });

      try {
        const sess = await client.newSession({ cwd: process.cwd(), mcpServers: [] }, request.signal);
        const tier = (sess._meta?.antigravity as { tier?: { name?: string } } | undefined)?.tier?.name;
        const modelCount =
          sess.configOptions
            ?.find(o => o.id === 'model' || o.category === 'model')
            ?.options?.filter(o => isGeminiModelId(o.value)).length ?? 0;
        checks.push({
          id: 'auth',
          label: 'Google Antigravity Authentication',
          status: 'ok',
          message: tier
            ? `Authenticated (${tier}, ${modelCount} Gemini models available)`
            : `Authenticated (${modelCount} Gemini models available)`,
        });
      } catch (err) {
        if (err instanceof AcpRpcError && err.failure.class === 'auth') {
          checks.push({
            id: 'auth',
            label: 'Google Antigravity Authentication',
            status: 'fail',
            message: 'Not logged in to Antigravity',
            remedy: 'Run `agy acp --login` or set GEMINI_API_KEY',
          });
        } else {
          checks.push({
            id: 'auth',
            label: 'Google Antigravity Authentication',
            status: 'warn',
            message: sanitizeEvidence(err instanceof Error ? err.message : String(err)),
          });
        }
      }
    } catch (err) {
      checks.push({
        id: 'acp-handshake',
        label: 'ACP Handshake',
        status: 'fail',
        message: sanitizeEvidence(err instanceof Error ? err.message : String(err)),
        remedy: 'Verify `agy acp --stdio` runs cleanly from the shell',
      });
    } finally {
      await client.terminate(500);
    }

    return { checks };
  }

  async listModels(
    request: Omit<ListModelsRequest, 'assistantConfig'> & {
      assistantConfig?: SendQueryOptions['assistantConfig'];
      env: Record<string, string>;
      protectedEnvKeys?: readonly string[];
      signal: AbortSignal;
    }
  ): Promise<ProviderModelCatalog> {
    // The `user` scope must authenticate only from the user's delivered credentials. `agy` falls back to its own
    // cached login when it has no key, so a listing here could show the install's models as the user's.
    if (request.scope === 'user') {
      return { state: 'unsupported' };
    }
    const env = request.env;
    const resolved = this.resolveBinary(request.assistantConfig, env);
    if (!resolved) {
      return { state: 'failed', reason: 'Antigravity CLI (`agy`) not found on PATH or in ~/.gemini/bin/agy' };
    }

    const client = new AcpChildClient({
      binaryPath: resolved.path,
      args: ['acp', '--stdio'],
      cwd: process.cwd(),
      env,
      permissionMode: 'deny_unapproved',
    });

    try {
      await client.initialize(request.signal);
      const sess = await client.newSession({ cwd: process.cwd(), mcpServers: [] }, request.signal);
      const modelOpt = sess.configOptions?.find(o => o.id === 'model' || o.category === 'model');
      const models = (modelOpt?.options ?? [])
        .filter(o => isGeminiModelId(o.value))
        .map(o => ({ id: o.value, label: o.name || o.value }));
      return { state: 'models', models };
    } catch (error) {
      if (error instanceof AcpRpcError && error.failure.class === 'auth') {
        return { state: 'not_connected' };
      }
      return { state: 'failed', reason: sanitizeEvidence(error instanceof Error ? error.message : String(error)) };
    } finally {
      await client.terminate(500);
    }
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options?: SendQueryOptions
  ): AsyncGenerator<MessageChunk> {
    const abortSignal = options?.abortSignal;
    if (abortSignal?.aborted) return;

    const config = resolveAntigravityConfig(
      options?.assistantConfig,
      options?.nodeConfig,
      options?.model
    );

    // Guardrail: Gemini models only (third-party models are out of scope for this plugin)
    if (config.model && !isGeminiModelId(config.model)) {
      const failure: ProviderFailure = {
        class: 'misconfigured',
        evidence: sanitizeEvidence(
          `Antigravity provider is scoped to Gemini models only; requested model "${config.model}" is not a Gemini model`
        ),
      };
      yield {
        type: 'result',
        failure,
        isError: true,
        errors: [failure.evidence],
      };
      yield { type: 'settled' };
      return;
    }

    // Container execution is not yet supported in Phase 1 (declared containerExec: false)
    if (options?.execContext?.kind === 'container') {
      const failure: ProviderFailure = {
        class: 'misconfigured',
        evidence: 'Antigravity provider does not support containerExec yet (Phase 1b)',
      };
      yield {
        type: 'result',
        failure,
        isError: true,
        errors: [failure.evidence],
      };
      yield { type: 'settled' };
      return;
    }

    const env = buildProviderSubprocessEnv(options ?? {});
    const resolved = this.resolveBinary(options?.assistantConfig, env);
    if (!resolved) {
      const failure: ProviderFailure = {
        class: 'misconfigured',
        evidence: 'Antigravity CLI (`agy`) not found on PATH or in ~/.gemini/bin/agy',
      };
      yield {
        type: 'result',
        failure,
        isError: true,
        errors: [failure.evidence],
      };
      yield { type: 'settled' };
      return;
    }

    // Phase 2 (Option B) Hybrid Router:
    // Route structured-output turns without interactive nativeTools or turnMessages
    // through `agy -p --output-format stream-json --json-schema` for grammar-enforced
    // JSON schema decoding, native `num_turns`, and full token breakdown on Gemini Max OAuth.
    const canUseHeadlessStructured =
      options?.outputFormat?.type === 'json_schema' &&
      (!options.nativeTools || options.nativeTools.length === 0);

    if (canUseHeadlessStructured && options?.outputFormat?.type === 'json_schema') {
      const systemAppend = composeSystemPromptAppend(options);
      const effectivePrompt = systemAppend ? `${systemAppend}

${prompt}` : prompt;
      yield* runHeadlessStructuredTurn({
        binaryPath: resolved.path,
        prompt: effectivePrompt,
        cwd,
        env,
        config,
        resumeSessionId,
        jsonSchema: options.outputFormat.schema,
        abortSignal,
        turnMessages: options.turnMessages,
      });
      return;
    }

    let turnActive = true;
    let mcpBridge: LoopbackMcpBridge | undefined;
    let client: AcpChildClient | undefined;
    let confirmedSessionId: string | undefined;
    let resumedOutcome: boolean | undefined;
    let resolvedModelId: string | undefined;

    const mapper = new AcpStreamMapper();
    const queue = new AsyncChunkQueue<MessageChunk>();

    const onAbort = () => {
      turnActive = false;
      if (confirmedSessionId && client) {
        client.cancel(confirmedSessionId);
      }
      queue.close();
      void client?.terminate(1500);
      void mcpBridge?.close();
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    const runTurn = async () => {
      try {
        // 1. Start ephemeral loopback MCP bridge if host passed nativeTools
        const mcpServers: unknown[] = [];
        if (options?.nativeTools && options.nativeTools.length > 0) {
          mcpBridge = startNativeToolsMcpBridge({
            tools: options.nativeTools,
            isTurnActive: () => turnActive,
            abortSignal,
          });
          mcpServers.push(mcpBridge.acpServerEntry);
        }

        // 2. Spawn fresh `agy acp` child for this turn
        client = new AcpChildClient({
          binaryPath: resolved.path,
          args: buildAgyArgs(config),
          cwd,
          env,
          permissionMode: config.permissionMode,
          onSessionUpdate: update => {
            if (!turnActive || abortSignal?.aborted) return;
            for (const event of mapper.handleUpdate(update)) {
              queue.push(event);
            }
          },
        });

        const initResult = await client.initialize(abortSignal);
        if (abortSignal?.aborted) return;

        // 3. Build session _meta (use native systemPrompt.append when advertised)
        const systemAppend = composeSystemPromptAppend(options);
        const supportsNativeSystemAppend = Boolean(
          (initResult.agentCapabilities?._meta as { antigravity?: { systemPrompt?: { append?: boolean } } } | undefined)
            ?.antigravity?.systemPrompt?.append
        );
        const sessionMeta =
          systemAppend && supportsNativeSystemAppend
            ? { antigravity: { systemPrompt: { append: systemAppend } } }
            : undefined;

        // 4. Open or resume ACP session
        let session: AcpNewSessionResult;
        if (resumeSessionId) {
          try {
            session = await client.resumeSession(
              {
                sessionId: resumeSessionId,
                cwd,
                mcpServers,
                ...(sessionMeta ? { _meta: sessionMeta } : {}),
              },
              abortSignal
            );
            resumedOutcome = true;
          } catch (resumeErr) {
            if (abortSignal?.aborted) return;
            if (resumeErr instanceof AcpRpcError && resumeErr.failure.class === 'auth') {
              throw resumeErr;
            }
            // Fall back to fresh session and mark resumed: false per Archon contract
            resumedOutcome = false;
            session = await client.newSession(
              {
                cwd,
                mcpServers,
                ...(sessionMeta ? { _meta: sessionMeta } : {}),
              },
              abortSignal
            );
          }
        } else {
          session = await client.newSession(
            {
              cwd,
              mcpServers,
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            },
            abortSignal
          );
        }

        if (abortSignal?.aborted) return;
        confirmedSessionId = session.sessionId;
        resolvedModelId = extractResolvedModelId(session, config.model);

        // Emit confirmed sessionId once before first result so interrupted turns can still resume
        queue.push({ type: 'session', sessionId: confirmedSessionId });

        // 5. Apply Gemini model & thinking effort via session/set_config_option
        if (config.model) {
          await client.setConfigOption(confirmedSessionId, 'model', config.model, abortSignal);
          resolvedModelId = config.model;
        }
        if (config.effort) {
          const mappedEffort = selectThoughtLevel(config.effort, session.configOptions);
          await client.setConfigOption(
            confirmedSessionId,
            'thought_level',
            mappedEffort,
            abortSignal
          );
        }

        // 6. Compose effective prompt (fallback system prompt prefix + JSON schema instructions)
        let effectivePrompt = prompt;
        if (systemAppend && !supportsNativeSystemAppend) {
          effectivePrompt = `${systemAppend}\n\n${effectivePrompt}`;
        }
        if (options?.outputFormat?.type === 'json_schema') {
          effectivePrompt = augmentPromptForJsonSchema(
            effectivePrompt,
            options.outputFormat.schema
          );
        }

        // 7. Forward concurrent mid-turn `turnMessages` (native ACP steering)
        let steeringStop = false;
        const steeringPromise = options?.turnMessages
          ? (async () => {
              try {
                for await (const text of options.turnMessages!) {
                  if (steeringStop || !turnActive || abortSignal?.aborted || !confirmedSessionId || !client) {
                    break;
                  }
                  try {
                    await client.prompt(confirmedSessionId, text, abortSignal);
                  } catch (steerErr) {
                    if (steeringStop || abortSignal?.aborted) break;
                    const reason = sanitizeEvidence(
                      steerErr instanceof Error ? steerErr.message : String(steerErr)
                    );
                    for (const ev of mapper.emitWarning(
                      TURN_MESSAGE_REFUSED_WARNING_CODE,
                      `Antigravity refused mid-turn message: ${reason}`
                    )) {
                      queue.push(ev);
                    }
                  }
                }
              } catch {
                // turnMessages iterable closed/aborted
              }
            })()
          : undefined;

        // 8. Execute primary turn prompt
        const promptResult = await client.prompt(confirmedSessionId, effectivePrompt, abortSignal);
        steeringStop = true;
        if (abortSignal?.aborted) return;

        // Flush remaining thought/message blocks and close any lingering tool calls
        for (const ev of mapper.flushAllBlocks()) {
          queue.push(ev);
        }
        for (const ev of mapper.closeOpenToolCallsAsCancelled()) {
          queue.push(ev);
        }

        const replyText = mapper.fullReplyText;
        const structuredOutput =
          options?.outputFormat?.type === 'json_schema'
            ? tryParseStructuredOutput(replyText)
            : undefined;
        const tokens = mapAcpUsage(promptResult.usage);
        const stopReason = mapAcpStopReason(promptResult.stopReason);

        turnActive = false;
        await mcpBridge?.close();
        mcpBridge = undefined;

        queue.push({
          type: 'result',
          sessionId: confirmedSessionId,
          ...(replyText.length > 0 ? { text: replyText } : {}),
          ...(tokens ? { tokens } : {}),
          ...(structuredOutput !== undefined ? { structuredOutput } : {}),
          ...(stopReason ? { stopReason } : {}),
          ...(resolvedModelId ? { resolvedModel: { id: resolvedModelId } } : {}),
          ...(resumedOutcome !== undefined ? { resumed: resumedOutcome } : {}),
        });
        queue.push({ type: 'settled' });
        void steeringPromise;
      } catch (err) {
        if (abortSignal?.aborted) {
          // Per Archon contract: cancelled turns MUST NOT emit `settled`.
          return;
        }
        turnActive = false;
        for (const ev of mapper.flushAllBlocks()) {
          queue.push(ev);
        }
        for (const ev of mapper.closeOpenToolCallsAsCancelled()) {
          queue.push(ev);
        }

        let failure: ProviderFailure;
        if (err instanceof AcpRpcError || err instanceof AcpProcessError) {
          failure = err.failure;
        } else {
          failure = {
            class: 'unknown',
            evidence: sanitizeEvidence(err instanceof Error ? err.message : String(err)),
          };
        }

        this.log?.({
          level: 'error',
          msg: failure.evidence,
          bindings: {
            event: 'antigravity.turn_failed',
            failureClass: failure.class,
          },
        });

        await mcpBridge?.close();
        mcpBridge = undefined;

        queue.push({
          type: 'result',
          ...(confirmedSessionId ? { sessionId: confirmedSessionId } : {}),
          ...(resolvedModelId ? { resolvedModel: { id: resolvedModelId } } : {}),
          ...(resumedOutcome !== undefined ? { resumed: resumedOutcome } : {}),
          failure,
          isError: true,
          errors: [failure.evidence],
        });
        queue.push({ type: 'settled' });
      } finally {
        turnActive = false;
        abortSignal?.removeEventListener('abort', onAbort);
        await mcpBridge?.close().catch(() => {});
        await client?.terminate(1500).catch(() => {});
        queue.close();
      }
    };

    const turnDone = runTurn();
    for await (const chunk of queue) {
      if (abortSignal?.aborted) break;
      yield chunk;
    }
    await turnDone;
  }
}
