import {
  truncateToolOutput,
  type ProviderEvent,
  type ProviderStopReason,
  type TokenUsage,
} from '@archon/provider-contract';

export interface AcpUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

const VALID_STOP_REASONS = new Set<ProviderStopReason>([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
]);

export function mapAcpStopReason(raw: unknown): ProviderStopReason | undefined {
  if (typeof raw !== 'string') return undefined;
  if (VALID_STOP_REASONS.has(raw as ProviderStopReason)) {
    return raw as ProviderStopReason;
  }
  if (raw === 'canceled') return 'cancelled';
  return undefined;
}

export function mapAcpUsage(raw: AcpUsageLike | undefined): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = typeof raw.inputTokens === 'number' ? raw.inputTokens : undefined;
  const output = typeof raw.outputTokens === 'number' ? raw.outputTokens : undefined;
  if (input === undefined && output === undefined) return undefined;

  const usage: TokenUsage = {
    input: input ?? 0,
    output: output ?? 0,
  };
  if (typeof raw.cachedReadTokens === 'number') {
    usage.cacheRead = raw.cachedReadTokens;
  }
  if (typeof raw.cachedWriteTokens === 'number') {
    usage.cacheWrite = raw.cachedWriteTokens;
  }
  if (typeof raw.totalTokens === 'number') {
    usage.total = raw.totalTokens;
  } else if (typeof raw.thoughtTokens === 'number') {
    usage.total = (input ?? 0) + (output ?? 0) + raw.thoughtTokens;
  }
  return usage;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join('\n');
  }
  const obj = content as Record<string, unknown>;
  if (typeof obj.text === 'string') return obj.text;
  if (obj.content !== undefined) return extractTextFromContent(obj.content);
  return '';
}

function extractToolOutputText(update: Record<string, unknown>): string | undefined {
  if (typeof update.output === 'string') return update.output;
  const fromContent = extractTextFromContent(update.content);
  if (fromContent.length > 0) return fromContent;
  if (update.rawOutput !== undefined) {
    if (typeof update.rawOutput === 'string') return update.rawOutput;
    try {
      return JSON.stringify(update.rawOutput);
    } catch {
      return String(update.rawOutput);
    }
  }
  return undefined;
}

function normalizeJsonValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/**
 * Stateful ACP `session/update` -> Archon `ProviderEvent` translator.
 *
 * Enforces Archon's stream invariants:
 * - Whole-block coalescing for `agent_thought_chunk` and `agent_message_chunk`
 * - `continuesPreviousBlock: true` when a warning splits a reply block
 * - Single `tool_call` open + single terminal `tool_call_update` close per `toolCallId`
 * - Output truncation via `truncateToolOutput()` (<= 16,384 code points)
 */
export class AcpStreamMapper {
  private thoughtBuffer = '';
  private messageBuffer = '';
  private allReplyParts: string[] = [];
  private continuationPending = false;
  private startedToolCalls = new Set<string>();
  private openToolCalls = new Set<string>();
  private closedToolCalls = new Set<string>();
  private syntheticCallSeq = 0;

  get fullReplyText(): string {
    return this.allReplyParts.join('');
  }

  flushThought(): ProviderEvent[] {
    if (this.thoughtBuffer.length === 0) return [];
    const text = this.thoughtBuffer;
    this.thoughtBuffer = '';
    return [{ type: 'agent_thought_chunk', text }];
  }

  flushMessage(): ProviderEvent[] {
    if (this.messageBuffer.length === 0) return [];
    const text = this.messageBuffer;
    this.messageBuffer = '';
    const continues = this.continuationPending;
    this.continuationPending = false;
    return [
      continues
        ? { type: 'agent_message_chunk', text, continuesPreviousBlock: true }
        : { type: 'agent_message_chunk', text },
    ];
  }

  flushAllBlocks(): ProviderEvent[] {
    return [...this.flushThought(), ...this.flushMessage()];
  }

  /** Emit a provider warning, preserving reply-block continuity if mid-message. */
  emitWarning(code: string, message: string): ProviderEvent[] {
    const out: ProviderEvent[] = [];
    out.push(...this.flushThought());
    const wasInReply = this.messageBuffer.length > 0;
    out.push(...this.flushMessage());
    if (wasInReply) {
      this.continuationPending = true;
    }
    out.push({ type: 'warning', code, message });
    return out;
  }

  /** Translate one ACP `session/update` payload into zero or more Archon `ProviderEvent`s. */
  handleUpdate(update: Record<string, unknown>): ProviderEvent[] {
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

    if (kind === 'agent_thought_chunk') {
      const text = extractTextFromContent(update.content);
      if (!text) return [];
      const out = this.flushMessage();
      this.continuationPending = false;
      this.thoughtBuffer += text;
      return out;
    }

    if (kind === 'agent_message_chunk') {
      const text = extractTextFromContent(update.content);
      if (!text) return [];
      const out = this.flushThought();
      this.messageBuffer += text;
      this.allReplyParts.push(text);
      return out;
    }

    if (kind === 'tool_call') {
      const out = this.flushAllBlocks();
      this.continuationPending = false;
      const toolCallId =
        typeof update.toolCallId === 'string' && update.toolCallId.length > 0
          ? update.toolCallId
          : `agy-tc-${++this.syntheticCallSeq}`;

      if (!this.startedToolCalls.has(toolCallId)) {
        this.startedToolCalls.add(toolCallId);
        this.openToolCalls.add(toolCallId);
        const title =
          typeof update.title === 'string' && update.title.length > 0 ? update.title : undefined;
        const name =
          typeof update.name === 'string' && update.name.length > 0
            ? update.name
            : typeof update.kind === 'string' && update.kind.length > 0
              ? update.kind
              : title ?? 'tool';
        const rawInput = normalizeJsonValue(update.rawInput);
        out.push({
          type: 'tool_call',
          toolCallId,
          name,
          ...(title !== undefined ? { title } : {}),
          ...(rawInput !== undefined ? { rawInput: rawInput as never } : {}),
        });
      }

      // Some ACP servers include terminal status directly on tool_call
      const status = typeof update.status === 'string' ? update.status : undefined;
      if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'canceled') {
        out.push(...this.closeToolCall(toolCallId, status === 'canceled' ? 'cancelled' : status, update));
      }
      return out;
    }

    if (kind === 'tool_call_update') {
      const status = typeof update.status === 'string' ? update.status : '';
      // Ignore non-terminal ACP statuses (`pending`, `in_progress`) per Archon contract
      if (status !== 'completed' && status !== 'failed' && status !== 'cancelled' && status !== 'canceled') {
        return [];
      }
      const toolCallId =
        typeof update.toolCallId === 'string' && update.toolCallId.length > 0
          ? update.toolCallId
          : '';
      if (!toolCallId) return [];
      const out = this.flushAllBlocks();
      this.continuationPending = false;
      // Ensure tool_call was opened first if the server jumped straight to tool_call_update
      if (!this.startedToolCalls.has(toolCallId)) {
        this.startedToolCalls.add(toolCallId);
        this.openToolCalls.add(toolCallId);
        const title =
          typeof update.title === 'string' && update.title.length > 0 ? update.title : undefined;
        const name =
          typeof update.name === 'string' && update.name.length > 0 ? update.name : title ?? 'tool';
        out.push({
          type: 'tool_call',
          toolCallId,
          name,
          ...(title !== undefined ? { title } : {}),
        });
      }
      out.push(
        ...this.closeToolCall(toolCallId, status === 'canceled' ? 'cancelled' : status, update)
      );
      return out;
    }

    if (kind === 'usage_update') {
      return [{ type: 'heartbeat' }];
    }

    return [];
  }

  private closeToolCall(
    toolCallId: string,
    status: 'completed' | 'failed' | 'cancelled',
    update: Record<string, unknown>
  ): ProviderEvent[] {
    if (this.closedToolCalls.has(toolCallId)) return [];
    this.closedToolCalls.add(toolCallId);
    this.openToolCalls.delete(toolCallId);

    const rawText = extractToolOutputText(update);
    const truncated = rawText !== undefined ? truncateToolOutput(rawText) : undefined;
    const exitCode =
      typeof update.exitCode === 'number' && Number.isInteger(update.exitCode)
        ? update.exitCode
        : undefined;

    return [
      {
        type: 'tool_call_update',
        toolCallId,
        status,
        ...(truncated !== undefined ? truncated : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    ];
  }

  /** Close any tool calls still open at turn end as `cancelled`. */
  closeOpenToolCallsAsCancelled(): ProviderEvent[] {
    const out: ProviderEvent[] = [];
    for (const toolCallId of [...this.openToolCalls]) {
      this.openToolCalls.delete(toolCallId);
      this.closedToolCalls.add(toolCallId);
      out.push({
        type: 'tool_call_update',
        toolCallId,
        status: 'cancelled',
      });
    }
    return out;
  }
}
