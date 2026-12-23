import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentEvent } from '@bugpatrol/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import { serveTools } from '../mcp-server.js';
import type { RoleTask, Tool } from '../types.js';
import { CliRuntime, parseCliOutput } from './cli.js';

const echo: Tool = {
  name: 'echo',
  description: 'Echo',
  inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
  async run(input) {
    return { content: [{ type: 'text', text: String(input.value) }] };
  },
};
const finish: Tool = {
  name: 'finish',
  description: 'Finish',
  inputSchema: { type: 'object' },
  async run() {
    return { content: [{ type: 'text', text: 'all done' }], done: true };
  },
};
const require = createRequire(import.meta.url);
const canListen = await new Promise<boolean>((done) => {
  const server = createServer();
  server.once('error', () => done(false));
  server.listen(0, '127.0.0.1', () => server.close(() => done(true)));
});
function task(workdir: string): RoleTask {
  return {
    role: 'fixer',
    sessionId: 'session',
    system: 'system',
    prompt: 'prompt',
    tools: [echo, finish],
    maxSteps: 2,
    budgetUsd: 1,
    timeoutMs: 5000,
    workdir,
  };
}

describe('MCP and CLI runtime', () => {
  it.each([true, false])('requires completion only when finish is exposed: %s', async (requiresFinish) => {
    const runtime = new CliRuntime({ runtime: 'cli', command: 'true {mcp}' });
    const request = task(tmpdir());
    request.tools = requiresFinish ? [finish] : [];
    const outcome = await runtime.run(request, () => {});
    expect(outcome).toMatchObject({ stop: requiresFinish ? 'error' : 'done', finished: false });
  });

  it.skipIf(!canListen)('serves unchanged schemas to sequential SDK client sessions with a call budget', async () => {
    const server = await serveTools([echo, finish], { maxCalls: 1 });
    try {
      for (let n = 0; n < 2; n++) {
        const client = new Client({ name: 'test', version: '1' });
        const transport = new StreamableHTTPClientTransport(new URL(server.url));
        await client.connect(transport);
        const listed = await client.listTools();
        expect(listed.tools[0]?.inputSchema).toEqual(echo.inputSchema);
        const result = await client.callTool({ name: 'echo', arguments: { value: 'hi' } });
        expect((result.content as { type: string; text: string }[])[0]).toMatchObject({
          type: 'text',
          text: n === 0 ? 'hi' : 'The step budget is used. Call finish now.',
        });
        await client.close();
      }
    } finally {
      await server.close();
    }
  });

  it.skipIf(!canListen)('still takes a bug report once the steps are used, and counts no step for it', async () => {
    const report: Tool = { ...echo, name: 'report_bug' };
    const steps: boolean[] = [];
    const server = await serveTools([echo, report, finish], {
      maxCalls: 1,
      onCall: (_name, _input, _result, _ms, step) => steps.push(step),
    });
    try {
      const client = new Client({ name: 'test', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
      const text = async (name: string) =>
        ((await client.callTool({ name, arguments: { value: 'hi' } })).content as { text: string }[])[0]?.text;
      expect(await text('echo')).toBe('hi');
      expect(await text('echo')).toContain('Report each bug that you found');
      expect(await text('report_bug')).toBe('hi');
      expect(await text('finish')).toBe('all done');
      expect(steps).toEqual([true, false, false, false]);
      await client.close();
    } finally {
      await server.close();
    }
  });

  it.skipIf(!canListen)('runs a CLI that calls echo and finish over MCP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-cli-test-'));
    const script = join(root, 'client.mjs');
    const clientUrl = pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/index.js')).href;
    const transportUrl = pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js')).href;
    const source = `import { readFile } from 'node:fs/promises';
import { Client } from ${JSON.stringify(clientUrl)};
import { StreamableHTTPClientTransport } from ${JSON.stringify(transportUrl)};
const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const client = new Client({ name: 'fake-cli', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(config.mcpServers.bugpatrol.url)));
await client.callTool({ name: 'echo', arguments: { value: 'hello' } });
await client.callTool({ name: 'finish', arguments: {} });
await client.close();
console.log('cli complete');
`;
    await writeFile(script, source);
    try {
      const events: Partial<AgentEvent>[] = [];
      const runtime = new CliRuntime({ runtime: 'cli', command: `node ${JSON.stringify(script)} {mcp}` });
      const outcome = await runtime.run(task(root), (event) => events.push(event));
      expect(outcome).toMatchObject({ stop: 'done', summary: 'all done' });
      const calls = events.filter((event) => event.kind === 'tool-call').map((event) => event.tool);
      expect(calls).toEqual(['echo', 'finish']);
      expect(events.some((event) => event.kind === 'thought')).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!canListen)('times out a CLI process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-cli-timeout-'));
    try {
      const runtime = new CliRuntime({ runtime: 'cli', command: 'sleep 10' });
      expect((await runtime.run({ ...task(root), timeoutMs: 100 }, () => {})).stop).toBe('timeout');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('CLI token usage', () => {
  it('reports the final error of a failed claude run, not the warnings before it', () => {
    const failed = JSON.stringify({ type: 'result', is_error: true, result: 'Credit balance is too low', usage: {} });
    expect(parseCliOutput(failed, undefined).error).toBe('Credit balance is too low');
    const ok = JSON.stringify({ type: 'result', is_error: false, result: 'done', usage: {} });
    expect(parseCliOutput(ok, undefined).error).toBeUndefined();
  });

  it('reads the result, the usage, the list price, and the model from claude --output-format json', () => {
    const out = JSON.stringify({
      type: 'result',
      result: 'Filed 2 issues.',
      total_cost_usd: 0.12,
      usage: { input_tokens: 2, output_tokens: 40, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 },
      modelUsage: {
        'claude-haiku-4-5': { inputTokens: 10, outputTokens: 1 },
        'claude-sonnet-5': { inputTokens: 1492, outputTokens: 39 },
      },
    });
    expect(parseCliOutput(out, undefined)).toEqual({
      text: 'Filed 2 issues.',
      model: 'claude-sonnet-5',
      tokens: { input: 1502, output: 40, cacheRead: 1000, cacheWrite: 500, listCostUsd: 0.12 },
    });
  });

  it('answers with the turn before a background-task notification, and sums every turn of claude stream-json', () => {
    const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output });
    const out = [
      '{"type":"system","subtype":"init"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"READY"}]}}',
      JSON.stringify({
        type: 'result',
        result: 'The report is wrong: the label is set in Settings.tsx.',
        total_cost_usd: 0.005,
        usage: usage(4, 283),
        modelUsage: { 'claude-haiku-5-5': { inputTokens: 4, outputTokens: 283 } },
      }),
      '{"type":"system","subtype":"task_notification","status":"completed"}',
      JSON.stringify({
        type: 'result',
        result: 'The background search finished and adds nothing.',
        origin: { kind: 'task-notification' },
        total_cost_usd: 0.006,
        usage: usage(4, 46),
        modelUsage: { 'claude-haiku-5-5': { inputTokens: 8, outputTokens: 329 } },
      }),
    ].join('\n');
    expect(parseCliOutput(out, undefined)).toEqual({
      text: 'The report is wrong: the label is set in Settings.tsx.',
      model: 'claude-haiku-5-5',
      tokens: { input: 8, output: 329, listCostUsd: 0.006 },
    });
  });

  it('adds up each turn of codex exec --json, and keeps only the message text', () => {
    const out = [
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"item.completed","item":{"id":"i0","type":"agent_message","text":"Looking at Settings."}}',
      '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":20}}',
      '{"type":"item.completed","item":{"id":"i1","type":"command_execution","command":"ls"}}',
      '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"Done."}}',
      '{"type":"turn.completed","usage":{"input_tokens":500,"cached_input_tokens":0,"output_tokens":5}}',
    ].join('\n');
    expect(parseCliOutput(out, 'codex')).toEqual({
      text: 'Looking at Settings.\nDone.',
      tokens: { input: 1500, output: 25, cacheRead: 800 },
    });
  });

  it('reports the codex error message instead of a generic CLI exit', () => {
    const out = [
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"turn.started"}',
      '{"type":"error","message":"You’ve hit your usage limit."}',
      '{"type":"turn.failed","error":{"message":"You’ve hit your usage limit."}}',
    ].join('\n');
    expect(parseCliOutput(out, 'codex')).toEqual({
      text: '',
      tokens: undefined,
      error: 'You’ve hit your usage limit.',
    });
  });

  it('ignores a transient codex retry error after the turn completes', () => {
    const out = [
      '{"type":"error","message":"Reconnecting... 1/2"}',
      '{"type":"item.completed","item":{"id":"i0","type":"agent_message","text":"Done."}}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}',
    ].join('\n');
    expect(parseCliOutput(out, 'codex')).toEqual({
      text: 'Done.',
      tokens: { input: 10, output: 2 },
    });
  });

  it.skipIf(!canListen)('surfaces a codex error event as the run error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-codex-error-'));
    const path = process.env.PATH;
    try {
      const fake = join(root, 'codex');
      await writeFile(
        fake,
        [
          '#!/bin/sh',
          'printf \'%s\\n\' \'{"type":"thread.started","thread_id":"t"}\'',
          'printf \'%s\\n\' \'{"type":"error","message":"You’ve hit your usage limit."}\'',
          'printf \'%s\\n\' \'{"type":"turn.failed","error":{"message":"You’ve hit your usage limit."}}\'',
          'exit 1',
        ].join('\n'),
      );
      const { chmod } = await import('node:fs/promises');
      await chmod(fake, 0o755);
      process.env.PATH = `${root}:${path}`;
      const outcome = await new CliRuntime({ runtime: 'cli', command: 'codex exec --json -' }).run(
        task(root),
        () => {},
      );
      expect(outcome).toMatchObject({ stop: 'error', error: 'You’ve hit your usage limit.' });
    } finally {
      process.env.PATH = path;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps plain text, with no usage', () => {
    expect(parseCliOutput('All done\n', undefined)).toEqual({ text: 'All done', tokens: undefined });
  });

  it.skipIf(!canListen)('emits one usage event with the tokens and the model', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-cli-usage-'));
    try {
      const out = JSON.stringify({
        result: 'ok',
        usage: { input_tokens: 7, output_tokens: 3 },
        modelUsage: { m1: { inputTokens: 7, outputTokens: 3 } },
      });
      await writeFile(join(root, 'out.json'), out);
      const events: Omit<AgentEvent, 'at' | 'sessionId' | 'role'>[] = [];
      const outcome = await new CliRuntime({ runtime: 'cli', command: `cat ${join(root, 'out.json')}` }).run(
        task(root),
        (event) => {
          events.push(event);
        },
      );
      expect(outcome).toMatchObject({ stop: 'done', summary: 'ok' });
      expect(events.find((event) => event.kind === 'usage')).toMatchObject({
        model: 'm1',
        tokens: { input: 7, output: 3 },
      });
      expect(events.some((event) => event.kind === 'thought' && event.summary.startsWith('{'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('opencode --format json', () => {
  const textEvent = (text: string) =>
    JSON.stringify({ type: 'text', timestamp: 2, sessionID: 'ses_1', part: { type: 'text', text } });

  it('joins the text events, and skips the step and tool events', () => {
    const out = [
      '{"type":"step_start","timestamp":1,"sessionID":"ses_1","part":{"type":"step-start"}}',
      textEvent('Looking at the dashboard.'),
      '{"type":"tool_use","timestamp":3,"sessionID":"ses_1","part":{"type":"tool","tool":"execute"}}',
      '{"type":"step_finish","timestamp":4,"sessionID":"ses_1","part":{"type":"step-finish","reason":"tool-calls"}}',
      textEvent('Done.'),
    ].join('\n');
    expect(parseCliOutput(out, 'opencode')).toEqual({ text: 'Looking at the dashboard.\nDone.', tokens: undefined });
  });

  it('strips the thinking blocks, also one that never closes', () => {
    const out = [
      textEvent('<thinking>Not needed.</thinking>\n\nok'),
      textEvent("Let's try that.\n\n<thinking>I will use the search tool."),
    ].join('\n');
    expect(parseCliOutput(out, 'opencode')).toEqual({ text: "ok\nLet's try that.", tokens: undefined });
  });

  it('passes non-JSON lines through', () => {
    const out = ['starting up', textEvent('hi')].join('\n');
    expect(parseCliOutput(out, 'opencode')).toEqual({ text: 'starting up\nhi', tokens: undefined });
  });

  it('reads a real v2 error line, message at error.message', () => {
    const out =
      '{"type":"error","timestamp":1791554237076,"sessionID":"ses_edf0bd7b0ffeVMG5lgWPZuOnAL","error":{"type":"provider.auth","message":"anthropic.claude-haiku-5-5 is not available for this account. You can explore other available models on Amazon Bedrock.","status":403}}';
    expect(parseCliOutput(out, 'opencode')).toEqual({
      text: '',
      tokens: undefined,
      error:
        'anthropic.claude-haiku-5-5 is not available for this account. You can explore other available models on Amazon Bedrock.',
    });
  });

  it('reads a real v1 error line, message at error.data.message', () => {
    const out =
      '{"type":"error","timestamp":1791582347153,"sessionID":"ses_edd5ee6ebffe6bob6Pa2CPSmJj","error":{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details.","ref":"err_bb7f88d9"}}}';
    expect(parseCliOutput(out, 'opencode')).toEqual({
      text: '',
      tokens: undefined,
      error: 'Unexpected server error. Check server logs for details.',
    });
  });

  it('reads a real v1 text and step_finish pair, with the thinking block stripped', () => {
    const out = [
      '{"type": "text", "timestamp": 1791619869981, "sessionID": "ses_edb226d01ffeFkg9XPeCpJLypW", "part": {"type": "text", "text": "<thinking>The user asked for a specific reply.</thinking>\\n\\nok", "time": {"start": 1, "end": 2}}}',
      '{"type": "step_finish", "timestamp": 1791619869981, "sessionID": "ses_edb226d01ffeFkg9XPeCpJLypW", "part": {"type": "step-finish", "reason": "stop", "tokens": {"total": 7435, "input": 7402, "output": 33, "reasoning": 0, "cache": {"write": 0, "read": 0}}, "cost": 0.00045204}}',
    ].join('\n');
    expect(parseCliOutput(out, 'opencode')).toEqual({
      text: 'ok',
      tokens: { input: 7402, output: 33, cacheRead: 0, cacheWrite: 0, listCostUsd: 0.00045204 },
    });
  });

  it('keeps the text and the error apart when both arrive', () => {
    const out = [
      textEvent('Fixing the clipped label.'),
      '{"type":"error","timestamp":5,"sessionID":"ses_1","error":{"type":"provider.quota","message":"Insufficient Balance","status":402}}',
    ].join('\n');
    expect(parseCliOutput(out, 'opencode')).toEqual({
      text: 'Fixing the clipped label.',
      tokens: undefined,
      error: 'Insufficient Balance',
    });
  });

  it('sums the tokens and the cost across step_finish events, reasoning into output', () => {
    const stepFinish = (tokens: object, cost: number) =>
      JSON.stringify({
        type: 'step_finish',
        timestamp: 1,
        sessionID: 'ses_1',
        part: { type: 'step-finish', tokens, cost },
      });
    const out = [
      textEvent('Working.'),
      stepFinish({ input: 3, output: 175, reasoning: 0, cache: { read: 15054, write: 1367 } }, 0.0225),
      stepFinish({ input: 3, output: 313, reasoning: 40, cache: { read: 20, write: 0 } }, 0.0451),
    ].join('\n');
    expect(parseCliOutput(out, 'opencode')).toEqual({
      text: 'Working.',
      tokens: { input: 6, output: 528, cacheRead: 15074, cacheWrite: 1367, listCostUsd: 0.0676 },
    });
  });

  it('does not parse opencode events when the flavor is not opencode', () => {
    const out = [
      '{"type":"item.completed","item":{"id":"i0","type":"agent_message","text":"Looking at Settings."}}',
      '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":20}}',
      '{"type":"turn.failed","error":{"message":"model response stream ended unexpectedly"}}',
    ].join('\n');
    expect(parseCliOutput(out, undefined)).toEqual({
      text: 'Looking at Settings.',
      tokens: { input: 1000, output: 20, cacheRead: 800 },
    });
  });

  it.skipIf(!canListen)('marks the run an error when the CLI exits non-zero with an error event', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-cli-error-'));
    const path = process.env.PATH;
    try {
      const fake = join(root, 'opencode');
      await writeFile(
        fake,
        [
          '#!/bin/sh',
          'printf \'%s\\n\' \'{"type":"text","part":{"type":"text","text":"half the work done"}}\'',
          'printf \'%s\\n\' \'{"type":"error","error":{"type":"provider.quota","message":"Insufficient Balance"}}\'',
          'exit 1',
        ].join('\n'),
      );
      const { chmod } = await import('node:fs/promises');
      await chmod(fake, 0o755);
      process.env.PATH = `${root}:${path}`;
      const outcome = await new CliRuntime({ runtime: 'cli', command: 'opencode run --auto --format json' }).run(
        task(root),
        () => {},
      );
      expect(outcome).toMatchObject({ stop: 'error', error: 'Insufficient Balance' });
    } finally {
      process.env.PATH = path;
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!canListen)('marks the run an error when an error event arrives on a clean exit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-cli-clean-error-'));
    const path = process.env.PATH;
    try {
      const fake = join(root, 'opencode');
      await writeFile(
        fake,
        '#!/bin/sh\nprintf \'%s\\n\' \'{"type":"error","error":{"message":"model rejected the request"}}\'',
      );
      const { chmod } = await import('node:fs/promises');
      await chmod(fake, 0o755);
      process.env.PATH = `${root}:${path}`;
      const outcome = await new CliRuntime({ runtime: 'cli', command: 'opencode run --auto --format json' }).run(
        task(root),
        () => {},
      );
      expect(outcome).toMatchObject({ stop: 'error', error: 'model rejected the request' });
    } finally {
      process.env.PATH = path;
      await rm(root, { recursive: true, force: true });
    }
  });
});
