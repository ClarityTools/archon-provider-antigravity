#!/usr/bin/env bun
/**
 * Hermetic fake `agy` binary supporting BOTH:
 *  - Phase 1 (Option A): `agy acp --stdio` JSON-RPC 2.0
 *  - Phase 2 (Option B): `agy -p <prompt> --output-format stream-json --json-schema <schema>`
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const scenario = process.env.FAKE_AGY_SCENARIO ?? 'normal';

// Phase 2 headless stream-json mode
if (argv[0] === '-p' || argv.includes('--output-format')) {
  const schemaIdx = argv.indexOf('--json-schema');
  const rawSchema = schemaIdx >= 0 ? argv[schemaIdx + 1] : '{}';
  const modelIdx = argv.indexOf('--model');
  const model = modelIdx >= 0 ? argv[modelIdx + 1] : 'gemini-3.8-flash';
  const convIdx = argv.indexOf('--conversation');
  const convId = convIdx >= 0 ? argv[convIdx + 1] : 'headless-conv-001';

  const emit = (obj: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  if (scenario === 'headless-fail') {
    emit({
      event: 'init',
      conversation_id: convId,
      init: { model, cwd: process.cwd(), tools: [] },
    });
    emit({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        error: 'Schema validation failed in headless mode',
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
      },
    });
    process.exit(0);
  }

  emit({
    event: 'init',
    conversation_id: convId,
    init: { model, cwd: process.cwd(), tools: ['list_dir'], json_schema: JSON.parse(rawSchema || '{}') },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'list_dir',
      tool_info: { name: 'list_dir', parameters: { path: '.' } },
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'list_dir',
      tool_info: { name: 'list_dir', output: 'package.json\nREADME.md' },
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: '{"ok":true,"score":99}\n',
    },
  });
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: '{"ok":true,"score":99}\n',
      num_turns: 2,
      structured_output: { ok: true, score: 99 },
      usage: {
        input_tokens: 150,
        output_tokens: 18,
        thinking_tokens: 12,
        cache_read_tokens: 64,
        total_tokens: 180,
      },
    },
  });
  process.exit(0);
}

// Phase 1 ACP mode
let buf = '';
let activeSessionId = 'fake-sess-001';
let activeMcpServers: Array<{ type?: string; name?: string; url?: string; headers?: Array<{ name: string; value: string }> }> = [];
let promptCount = 0;

function send(obj: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendUpdate(update: Record<string, unknown>) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: activeSessionId, update },
  });
}

async function handleRequest(msg: Record<string, unknown>) {
  const id = msg.id;
  const method = String(msg.method ?? '');
  const params = (msg.params ?? {}) as Record<string, unknown>;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Fake Antigravity ACP Server', version: '1.5.20-test' },
        agentCapabilities: {
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
        authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
      },
    });
    return;
  }

  if (method === 'session/new') {
    if (scenario === 'auth-error') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: 'Authentication required' },
      });
      return;
    }
    activeSessionId = 'fake-sess-001';
    activeMcpServers = Array.isArray(params.mcpServers) ? (params.mcpServers as typeof activeMcpServers) : [];
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: activeSessionId,
        models: { currentModelId: 'gemini-3.8-flash' },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-3.8-flash',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
              { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
          },
        ],
        _meta: { antigravity: { tier: { name: 'Google AI Ultra' } } },
      },
    });
    return;
  }

  if (method === 'session/resume') {
    if (scenario === 'resume-miss') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Session not found' },
      });
      return;
    }
    activeSessionId = String(params.sessionId ?? 'resumed-sess');
    activeMcpServers = Array.isArray(params.mcpServers) ? (params.mcpServers as typeof activeMcpServers) : [];
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: activeSessionId,
        models: { currentModelId: 'gemini-3.8-flash' },
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash' }] },
        ],
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    promptCount++;

    if (scenario === 'rate-limited') {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32001,
          message: 'Upstream 429 Too Many Requests',
          data: { status: 429, retryAfterMs: 2500 },
        },
      });
      return;
    }

    if (scenario === 'overloaded') {
      send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32002,
          message: 'Backend 503 Service Unavailable',
          data: { status: 503 },
        },
      });
      return;
    }

    if (scenario === 'tool-turn') {
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Plan: ' } });
      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'run two tools.' } });
      sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'view_file', title: 'Read README', rawInput: { path: 'README.md' } });
      sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress' });
      sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', output: 'X'.repeat(20_000) });
      sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', name: 'run_command', title: 'sleep 10', rawInput: { cmd: 'sleep 10' } });
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done ' } });
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'with tools.' } });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 15, cachedReadTokens: 40, totalTokens: 135 },
        },
      });
      return;
    }

    if (scenario === 'native-tools') {
      const server = activeMcpServers[0];
      if (!server?.url) {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'No MCP server provided' } });
        return;
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      for (const h of server.headers ?? []) {
        headers[h.name] = h.value;
      }
      const listResp = await fetch(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
      const toolName = listJson.result.tools[0]?.name ?? 'unknown';

      const callResp = await fetch(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: toolName, arguments: { value: 'hello-archon' } },
        }),
      });
      const callJson = (await callResp.json()) as { result: { content: Array<{ text: string }> } };
      const reply = callJson.result.content[0]?.text ?? '';

      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Tool replied: ${reply}` } });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } },
      });
      return;
    }

    if (scenario === 'steering-refused') {
      if (promptCount > 1) {
        send({ jsonrpc: '2.0', id, error: { code: -32010, message: 'Concurrent prompt busy' } });
        return;
      }
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 1 ' } });
      await new Promise(r => setTimeout(r, 150));
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 2' } });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      });
      return;
    }

    if (scenario === 'structured') {
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Here is the result:\n```json\n{"ok": true, "score": 99}\n```' },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 12, totalTokens: 32 } },
      });
      return;
    }

    if (scenario === 'cancel-descendant') {
      const pidFile = process.env.FAKE_DESCENDANT_PID_FILE;
      const descendant = spawn('sleep', ['60'], { stdio: 'ignore' });
      if (pidFile && descendant.pid) {
        writeFileSync(pidFile, String(descendant.pid));
      }
      await new Promise(() => {});
      return;
    }

    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world!' } });
    sendUpdate({ sessionUpdate: 'usage_update', used: 100, size: 1048576 });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 10, totalTokens: 100 },
      },
    });
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl = buf.indexOf('\n');
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line.length > 0) {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.id !== undefined && typeof msg.method === 'string') {
        void handleRequest(msg);
      }
    }
    nl = buf.indexOf('\n');
  }
});
