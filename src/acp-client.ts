import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { PermissionMode } from './descriptor';
import { classifyAcpError, classifyProcessExit, classifySpawnError, type JsonRpcErrorLike } from './failure-classifier';
import type { ProviderFailure } from '@archon/provider-contract';

export class AcpRpcError extends Error {
  readonly failure: ProviderFailure;
  readonly rpcError: JsonRpcErrorLike;

  constructor(rpcError: JsonRpcErrorLike) {
    super(rpcError.message ?? 'ACP JSON-RPC error');
    this.name = 'AcpRpcError';
    this.rpcError = rpcError;
    this.failure = classifyAcpError(rpcError);
  }
}

export class AcpProcessError extends Error {
  readonly failure: ProviderFailure;

  constructor(failure: ProviderFailure) {
    super(failure.evidence);
    this.name = 'AcpProcessError';
    this.failure = failure;
  }
}

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: Array<{ id: string; name?: string; description?: string }>;
}

export interface AcpNewSessionResult {
  sessionId: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string }>;
  };
  configOptions?: AcpConfigOption[];
  _meta?: Record<string, unknown>;
}

export interface AcpPromptResult {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  };
  _meta?: Record<string, unknown>;
}

export interface AcpClientOptions {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  permissionMode: PermissionMode;
  onSessionUpdate?: (update: Record<string, unknown>) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

const MAX_STDERR_CHARS = 4096;

/**
 * Child-process NDJSON-RPC 2.0 client for `agy acp --stdio`.
 * Spawns in its own process group on POSIX so cancellation tears down descendants cleanly.
 */
export class AcpChildClient {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private stdoutBuf = '';
  private stderrTail = '';
  private closed = false;
  private exited = false;
  private exitPromise: Promise<void>;
  private readonly permissionMode: PermissionMode;
  private readonly onSessionUpdate?: (update: Record<string, unknown>) => void;

  constructor(options: AcpClientOptions) {
    this.permissionMode = options.permissionMode;
    this.onSessionUpdate = options.onSessionUpdate;

    const detached = process.platform !== 'win32';
    this.child = spawn(options.binaryPath, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached,
    });

    this.exitPromise = new Promise<void>(resolve => {
      this.child.once('close', code => {
        this.exited = true;
        if (!this.closed) {
          const err = new AcpProcessError(classifyProcessExit(code, this.stderrTail));
          this.rejectAllPending(err);
        }
        resolve();
      });

      this.child.once('error', spawnErr => {
        this.exited = true;
        const err = new AcpProcessError(classifySpawnError(spawnErr));
        this.rejectAllPending(err);
        resolve();
      });
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      let nl = this.stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (line.length > 0) {
          this.handleLine(line);
        }
        nl = this.stdoutBuf.indexOf('\n');
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrTail += chunk;
      if (this.stderrTail.length > MAX_STDERR_CHARS) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_CHARS);
      }
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  private rejectAllPending(err: Error): void {
    for (const req of this.pending.values()) {
      req.reject(err);
    }
    this.pending.clear();
  }

  private writeFrame(frame: Record<string, unknown>): void {
    if (this.closed || this.exited || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // Child already closed
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to one of our requests
    if (typeof msg.id === 'number' && !('method' in msg)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error && typeof msg.error === 'object') {
        pending.reject(new AcpRpcError(msg.error as JsonRpcErrorLike));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming notification from agy acp
    if (typeof msg.method === 'string' && msg.id === undefined) {
      if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
        const params = msg.params as Record<string, unknown>;
        if (params.update && typeof params.update === 'object') {
          this.onSessionUpdate?.(params.update as Record<string, unknown>);
        }
      }
      return;
    }

    // Incoming server-to-client request (e.g. session/request_permission)
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      this.handleServerRequest(msg.id, msg.method, msg.params);
    }
  }

  private handleServerRequest(id: unknown, method: string, params: unknown): void {
    if (method === 'session/request_permission') {
      const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
      const options = Array.isArray(p.options)
        ? (p.options as Array<Record<string, unknown>>)
        : [];

      if (this.permissionMode === 'bypass') {
        const allow =
          options.find(o => o.kind === 'allow_always') ??
          options.find(o => o.kind === 'allow_once') ??
          options.find(o => typeof o.kind === 'string' && o.kind.startsWith('allow')) ??
          options[0];
        if (allow && typeof allow.optionId === 'string') {
          this.writeFrame({
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'selected', optionId: allow.optionId } },
          });
          return;
        }
      }

      const reject =
        options.find(o => o.kind === 'reject_once') ??
        options.find(o => o.kind === 'reject_always');
      if (reject && typeof reject.optionId === 'string') {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'selected', optionId: reject.optionId } },
        });
        return;
      }

      this.writeFrame({
        jsonrpc: '2.0',
        id,
        result: { outcome: { outcome: 'cancelled' } },
      });
      return;
    }

    this.writeFrame({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    });
  }

  request<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Aborted'));
    }
    if (this.closed || this.exited) {
      return Promise.reject(new AcpProcessError(classifyProcessExit(this.child.exitCode, this.stderrTail)));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        reject(new Error('Aborted'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, {
        resolve: val => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val as T);
        },
        reject: err => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
      this.writeFrame({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.writeFrame({ jsonrpc: '2.0', method, params });
  }

  async initialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
    return this.request<AcpInitializeResult>(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'archon-provider-antigravity', version: '0.1.0' },
      },
      signal
    );
  }

  async newSession(
    params: {
      cwd: string;
      mcpServers: unknown[];
      _meta?: Record<string, unknown>;
    },
    signal?: AbortSignal
  ): Promise<AcpNewSessionResult> {
    return this.request<AcpNewSessionResult>('session/new', params, signal);
  }

  async resumeSession(
    params: {
      sessionId: string;
      cwd: string;
      mcpServers: unknown[];
      _meta?: Record<string, unknown>;
    },
    signal?: AbortSignal
  ): Promise<AcpNewSessionResult> {
    return this.request<AcpNewSessionResult>('session/resume', params, signal);
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    return this.request(
      'session/set_config_option',
      { sessionId, configId, value },
      signal
    );
  }

  async prompt(
    sessionId: string,
    text: string,
    signal?: AbortSignal
  ): Promise<AcpPromptResult> {
    return this.request<AcpPromptResult>(
      'session/prompt',
      {
        sessionId,
        prompt: [{ type: 'text', text }],
      },
      signal
    );
  }

  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId });
  }

  /**
   * Gracefully terminate child and its entire process group (SIGTERM -> 1500ms -> SIGKILL).
   */
  async terminate(graceMs = 1500): Promise<void> {
    if (this.closed) {
      await this.exitPromise;
      return;
    }
    this.closed = true;
    this.rejectAllPending(new Error('ACP client closed'));

    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }

    if (this.exited) return;

    const pid = this.child.pid;
    const killGroup = (sig: NodeJS.Signals) => {
      if (!pid) return;
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, sig);
          return;
        } catch {
          // fallback to direct pid
        }
      }
      try {
        this.child.kill(sig);
      } catch {
        // already dead
      }
    };

    killGroup('SIGTERM');

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        if (!this.exited) {
          killGroup('SIGKILL');
        }
        resolve();
      }, graceMs);
    });

    await Promise.race([this.exitPromise, timeout]);
    if (timer) clearTimeout(timer);
    await this.exitPromise;
  }
}
