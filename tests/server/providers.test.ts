import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_PROVIDER_IDS, type ToolActivity } from '../../shared/types';
import { runAcpTurn } from '../../server/src/drivers/acp';
import { probeOpenAiModels, runDeepSeekTurn } from '../../server/src/drivers/deepseek';
import { formatDiagnosticMarkdown, getProviderDiagnostic, scrubSecrets } from '../../server/src/drivers/diagnostics';
import { getProviderCatalog, getProviderResumeMode, providerCommand } from '../../server/src/drivers/index';
import { AgentOutput } from '../../server/src/drivers/output';
import { getProviderApiConfig, setProviderApiConfig } from '../../server/src/drivers/secrets';
import { childEnvironment, spawnProvider } from '../../server/src/drivers/process';
import { getProviderSetupCoverage } from '../../server/src/drivers/setup';

describe('17-Provider Contract & Protocol Suite', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('covers all 17 providers in catalog, setup recipes, and providerCommand() across all permission modes', () => {
    const catalog = getProviderCatalog();
    expect(catalog).toHaveLength(ALL_PROVIDER_IDS.length);
    expect(new Set(catalog.map((c) => c.id))).toEqual(new Set(ALL_PROVIDER_IDS));

    const hugePrompt = 'X'.repeat(10_000);
    for (const spec of catalog) {
      expect(spec.models.length).toBeGreaterThan(0);
      expect(spec.displayName.trim()).not.toBe('');
      const cov = getProviderSetupCoverage(spec.id);
      if (spec.protocol === 'api') {
        expect(cov.hasInstall).toBe(false);
        expect(cov.hasLogin).toBe(false);
      } else {
        expect(cov.hasInstall).toBe(true);
        expect(cov.hasLogin).toBe(true);
      }

      for (const perm of ['plan', 'workspace', 'full'] as const) {
        const cmd = providerCommand({
          member: {
            id: `m-${spec.id}`,
            provider: spec.id,
            model: spec.models[0][0],
            effort: spec.defaultEffort || undefined,
            label: spec.displayName,
            sessionId: 'sess-123',
          },
          cwd: process.cwd(),
          prompt: hugePrompt,
          permissionMode: perm,
        });
        expect(Array.isArray(cmd.args)).toBe(true);
        expect(cmd.args.every((a) => typeof a === 'string')).toBe(true);
        // Long prompts (>8KB) must never overflow Windows command line args
        expect(cmd.args.every((a) => a.length < 2_000)).toBe(true);
      }
    }

    // Regression checks for audited CLI specs
    const qwenCmd = providerCommand({
      member: { id: 'q1', provider: 'qwen', model: 'qwen3-coder-plus', label: 'Qwen' },
      cwd: process.cwd(),
      prompt: 'Inspect repo',
      permissionMode: 'workspace',
    });
    expect(qwenCmd.args).toContain('--output-format');
    expect(qwenCmd.args).toContain('stream-json');
    expect(qwenCmd.args).not.toContain('-p');
    expect(qwenCmd.stdin).toBe('Inspect repo');

    const devinCov = getProviderSetupCoverage('devin');
    const kimiCov = getProviderSetupCoverage('kimi');
    expect(devinCov.loginMode).toBe('direct');
    expect(kimiCov.loginMode).toBe('direct');
  });

  it('executes full universal ACP JSON-RPC 2.0 lifecycle (covers devin, kiro, copilot, kimi, goose, auggie, kilo)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nm-acp-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    // Real child-process ACP agent simulator written in JS and executed via process.execPath
    const fakeAcpScript = join(dir, 'fake-acp.mjs');
    await writeFile(
      fakeAcpScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let setModelCalls = [];
let setModeCalls = [];
let loadedSession = null;
let pendingPermResolve = null;

rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (pendingPermResolve) {
      const r = pendingPermResolve;
      pendingPermResolve = null;
      r(msg.result);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'acp-sess-1' } });
    return;
  }
  if (msg.method === 'session/load') {
    loadedSession = msg.params.sessionId;
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/set_model') {
    setModelCalls.push(msg.params.modelId);
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/set_mode') {
    setModeCalls.push(msg.params.modeId);
    if (process.argv.includes('no-plan')) send({ id: msg.id, error: { code: -32601, message: 'Unsupported mode' } });
    else send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = msg.params.prompt?.[0]?.text ?? '';
    send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning changes...' } } } });
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'edit', title: 'Edit app.ts', status: 'running', locations: [{ path: 'src/app.ts' }] } } });
    // Request edit permission from NodeMesh client
    const permOutcome = await new Promise((resolve) => {
      pendingPermResolve = resolve;
      send({
        id: 900,
        method: 'session/request_permission',
        params: {
          sessionId: process.argv.includes('wrong-session') ? 'different-session' : msg.params.sessionId,
          toolCall: { kind: process.argv.includes('execute') ? 'execute' : 'edit',
            title: 'Edit app.ts', locations: process.argv.includes('no-locations') ? [] : [
              { path: process.argv.includes('outside-workspace') ? '../other/app.ts' : 'src/app.ts' },
            ] },
          options: [
            { optionId: 'allow-1', kind: 'allow_once' },
            { optionId: 'reject-1', kind: 'reject_once' },
          ],
        },
      });
    });
    const chosen = permOutcome?.outcome?.optionId ?? 'none';
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: chosen === 'allow-1' ? 'completed' : 'failed' } } });
    // Test array-style ACP content chunks as well as object-style
    send({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: [{ type: 'text', text: \`perm=\${chosen}|models=\${setModelCalls.join(',')}|modes=\${setModeCalls.join(',')}|loaded=\${loadedSession ?? 'new'}|prompt=\${text}\` }],
        },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );

    // 1. Plan mode: must REJECT edit permission, send session/set_mode('plan'), skip 'default' model
    let out1 = '';
    const acts1: ToolActivity[] = [];
    const res1 = await runAcpTurn(process.execPath, [fakeAcpScript], {
      member: { id: 'm1', provider: 'devin', model: 'default', label: 'Devin' },
      cwd: dir,
      prompt: 'Audit only',
      permissionMode: 'plan',
      signal: new AbortController().signal,
      onDelta: (d) => { out1 += d; },
      onActivity: (a) => { acts1.push(a); },
    });
    expect(res1.sessionId).toBe('acp-sess-1');
    expect(out1).toContain('perm=reject-1');
    expect(out1).toContain('models=|'); // 'default' skipped cleanly
    expect(out1).toContain('modes=plan');
    expect(out1).toContain('loaded=new');
    expect(acts1.some((a) => a.kind === 'thinking')).toBe(true);
    expect(acts1.some((a) => a.kind === 'edit' && a.filePath === 'src/app.ts')).toBe(true);

    // 2. Workspace mode with session resume & concrete model: must ALLOW edit and call session/load + session/set_model
    let out2 = '';
    const res2 = await runAcpTurn(process.execPath, [fakeAcpScript], {
      member: { id: 'm1', provider: 'kiro', model: 'claude-sonnet-4.5', label: 'Kiro', sessionId: 'acp-sess-1' },
      cwd: dir,
      prompt: 'Apply fix',
      permissionMode: 'workspace',
      signal: new AbortController().signal,
      onDelta: (d) => { out2 += d; },
    });
    expect(res2.sessionId).toBe('acp-sess-1');
    expect(out2).toContain('perm=allow-1');
    expect(out2).toContain('models=claude-sonnet-4.5');
    expect(out2).toContain('loaded=acp-sess-1');

    for (const fixture of ['execute', 'no-locations', 'outside-workspace', 'wrong-session']) {
      let output = '';
      await runAcpTurn(process.execPath, [fakeAcpScript, fixture], {
        member: { id: 'm1', provider: 'kiro', model: 'default', label: 'Kiro' },
        cwd: dir, prompt: 'Check policy', permissionMode: 'workspace',
        signal: new AbortController().signal, onDelta: (chunk) => { output += chunk; },
      });
      expect(output).toContain('perm=reject-1');
    }

    const prompts: string[] = [];
    await expect(runAcpTurn(process.execPath, [fakeAcpScript, 'no-plan'], {
      member: { id: 'm1', provider: 'devin', model: 'default', label: 'Devin' },
      cwd: dir,
      prompt: 'Plan only',
      permissionMode: 'plan',
      signal: new AbortController().signal,
      onDelta: (delta) => prompts.push(delta),
    })).rejects.toThrow('did not enable Plan mode');
    expect(prompts).toEqual([]);
  });

  it('executes DeepSeek native API driver with reasoning_effort, thinking toggle, SSE streaming, and tool loop', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nm-ds-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'hello.txt'), 'secret-answer-42', 'utf8');

    const receivedBodies: Array<Record<string, unknown>> = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }));
        return;
      }
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        receivedBodies.push(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const messages = body.messages as Array<Record<string, unknown>>;
        const hasToolReply = messages.some((m) => m.role === 'tool');
        if (!hasToolReply && body.reasoning_effort === 'max') {
          // Turn 1: emit reasoning_content + tool_call to read hello.txt
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Let me read hello.txt.' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"hello.txt"}' } }] } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        const toolMsg = messages.find((m) => m.role === 'tool');
        const reply = toolMsg ? `Found: ${String(toolMsg.content)}` : 'Fast non-thinking answer';
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Live /models probe attaches official 4-tier reasoning efforts
    const models = await probeOpenAiModels(baseUrl, 'sk-test-key');
    expect(models.map((m) => m.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
    expect(models[0].efforts).toEqual(['none', 'low', 'high', 'max']);
    expect(models[0].defaultEffort).toBe('high');

    // Temporarily point provider_secrets to mock baseUrl in an isolated data dir
    const prevDataDir = process.env.NODEMESH_DATA_DIR;
    process.env.NODEMESH_DATA_DIR = dir;
    cleanups.push(async () => {
      if (prevDataDir === undefined) delete process.env.NODEMESH_DATA_DIR;
      else process.env.NODEMESH_DATA_DIR = prevDataDir;
    });
    const secretsFile = join(dir, 'provider_secrets.json');
    await writeFile(secretsFile, JSON.stringify({ deepseek: { apiKey: 'sk-test-key', baseUrl } }));
    expect(getProviderApiConfig('deepseek').apiKey).toBe('sk-test-key');
    if (process.platform === 'win32') {
      const saved = await readFile(secretsFile, 'utf8');
      expect(saved).not.toContain('sk-test-key');
      expect(JSON.parse(saved).deepseek.protectedApiKey).toMatch(/^[A-Za-z0-9+/=]+$/);
      setProviderApiConfig('deepseek', { apiKey: 'rotated-fixture-key', baseUrl });
      expect(await readFile(secretsFile, 'utf8')).not.toContain('rotated-fixture-key');
      expect(getProviderApiConfig('deepseek').apiKey).toBe('rotated-fixture-key');
    }
    expect(() => setProviderApiConfig('deepseek', { baseUrl: 'https://example.invalid' })).toThrow('Enter the API key');
    expect(() => setProviderApiConfig('deepseek', { baseUrl: 'http://example.invalid' })).toThrow('require HTTPS');

    // 2. effort='max' sends thinking.enabled + reasoning_effort='max', runs read_file tool, echoes reasoning_content back
    let streamed = '';
    const acts: ToolActivity[] = [];
    const r1 = await runDeepSeekTurn({
      member: { id: 'ds1', provider: 'deepseek', model: 'deepseek-v4-pro', effort: 'max', label: 'DeepSeek' },
      sessionOwner: { canvasId: 'canvas-a', nodeId: 'node-a' },
      cwd: dir,
      prompt: 'Read hello.txt',
      permissionMode: 'plan',
      signal: new AbortController().signal,
      onDelta: (d) => { streamed += d; },
      onActivity: (a) => { acts.push(a); },
    });
    expect(r1.output).toContain('secret-answer-42');
    expect(streamed).toContain('secret-answer-42');
    expect(receivedBodies[0].thinking).toEqual({ type: 'enabled' });
    expect(receivedBodies[0].reasoning_effort).toBe('max');
    // Round 2 assistant history MUST include reasoning_content per DeepSeek API requirement
    const round2Messages = receivedBodies[1].messages as Array<Record<string, unknown>>;
    const assistantMsg = round2Messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.reasoning_content).toBe('Let me read hello.txt.');
    expect(acts.some((a) => a.kind === 'thinking')).toBe(true);
    expect(acts.some((a) => a.kind === 'read' && a.filePath === 'hello.txt')).toBe(true);

    // 3. effort='none' sends thinking.disabled and omits reasoning_effort
    let fastOut = '';
    await runDeepSeekTurn({
      member: { id: 'ds2', provider: 'deepseek', model: 'deepseek-flash', effort: 'none', label: 'DeepSeek Flash' },
      cwd: dir,
      prompt: 'Quick ping',
      permissionMode: 'plan',
      signal: new AbortController().signal,
      onDelta: (d) => { fastOut += d; },
    });
    expect(fastOut).toBe('Fast non-thinking answer');
    expect(receivedBodies[2].thinking).toEqual({ type: 'disabled' });
    expect(receivedBodies[2].reasoning_effort).toBeUndefined();

    const followup = {
      member: { id: 'ds1', provider: 'deepseek', model: 'deepseek-v4-pro', effort: 'none', label: 'DeepSeek', sessionId: r1.sessionId },
      sessionOwner: { canvasId: 'canvas-a', nodeId: 'node-a' },
      cwd: dir, prompt: 'Next', permissionMode: 'plan', signal: new AbortController().signal, onDelta: () => {},
    } as const;
    expect((await runDeepSeekTurn(followup)).sessionId).toBe(r1.sessionId);
    expect(JSON.stringify(receivedBodies.at(-1)?.messages)).toContain('Read hello.txt');
    for (const request of [
      { ...followup, sessionOwner: { canvasId: 'canvas-b', nodeId: 'node-a' } },
      { ...followup, sessionOwner: { canvasId: 'canvas-a', nodeId: 'node-b' } },
      { ...followup, member: { ...followup.member, id: 'ds3' } },
      followup,
    ]) {
      const override = request === followup ? { apiKey: 'new-fixture-identity', baseUrl } : undefined;
      expect((await runDeepSeekTurn(request, override)).sessionId).not.toBe(r1.sessionId);
      expect(JSON.stringify(receivedBodies.at(-1)?.messages)).not.toContain('Read hello.txt');
    }
  }, 20_000);

  it('passes only the runtime and selected provider environment to children', () => {
    const env = {
      PATH: 'fixture', HTTPS_PROXY: 'fixture-proxy', OPENAI_API_KEY: 'codex-fixture',
      ANTHROPIC_API_KEY: 'claude-fixture', DEEPSEEK_API_KEY: 'deepseek-fixture',
      GH_TOKEN: 'github-fixture', NODE_OPTIONS: 'fixture', DATABASE_URL: 'fixture',
    };
    expect(childEnvironment('codex', env)).toMatchObject({ PATH: 'fixture', HTTPS_PROXY: 'fixture-proxy', OPENAI_API_KEY: 'codex-fixture' });
    expect(childEnvironment('codex', env)).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(childEnvironment('claude', env)).not.toHaveProperty('OPENAI_API_KEY');
    expect(childEnvironment('claude', env)).not.toHaveProperty('GH_TOKEN');
    expect(childEnvironment('claude', env)).not.toHaveProperty('DATABASE_URL');
    expect(childEnvironment('copilot', env)).toHaveProperty('GH_TOKEN');
    expect(childEnvironment(undefined, env)).not.toHaveProperty('DEEPSEEK_API_KEY');
    expect(childEnvironment(undefined, env)).not.toHaveProperty('NODE_OPTIONS');
  });

  it('starts a provider child without another provider’s credentials', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'codex-fixture');
    vi.stubEnv('ANTHROPIC_API_KEY', 'claude-fixture');
    try {
      const child = spawnProvider(process.execPath, ['-p', '[process.env.OPENAI_API_KEY === "codex-fixture", Boolean(process.env.ANTHROPIC_API_KEY)].join(",")'], process.cwd(), 'codex');
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      expect((await once(child, 'close'))[0]).toBe(0);
      expect(stdout.trim()).toBe('true,false');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('limits DeepSeek Workspace to regular files inside the real workspace', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nm-workspace-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const cwd = join(dir, 'workspace');
    const other = join(dir, 'other');
    await mkdir(cwd);
    await mkdir(other);
    await writeFile(join(other, 'fixture.txt'), 'outside fixture');
    await symlink(other, join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await link(join(other, 'fixture.txt'), join(cwd, 'alias.txt'));
    await writeFile(join(cwd, 'shared.txt'), 'First and second');

    const calls = [
      ['write_file', { path: 'nested/new.txt', content: 'local fixture' }],
      ['write_file', { path: 'linked/fixture.txt', content: 'replacement' }],
      ['search_files', { dir: 'linked', query: 'fixture' }],
      ['edit_file', { path: 'alias.txt', old_text: 'outside', new_text: 'changed' }],
      ['run_command', { command: 'echo fixture' }],
    ] as const;
    const payloads: Array<{ tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string }> }> = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body) as typeof payloads[number];
      payloads.push(payload);
      const term = payload.messages.find(({ role }) => role === 'user')?.content;
      const pending = term === 'First' || term === 'second'
        ? [['edit_file', { path: 'shared.txt', old_text: term, new_text: term.toUpperCase() }]] as const
        : calls;
      const delta = !payload.messages.some(({ role }) => role === 'tool') ? {
        tool_calls: pending.map(([name, args], index) => ({
          index, id: `tool-${index}`, function: { name, arguments: JSON.stringify(args) },
        })),
      } : { content: 'Done.' };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await runDeepSeekTurn({
      member: { id: 'ds-workspace', provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek' },
      cwd, prompt: 'Check the workspace methods', permissionMode: 'workspace',
      signal: new AbortController().signal, onDelta: () => {},
    }, { apiKey: 'test-fixture', baseUrl });

    expect(payloads[0].tools.map((tool) => tool.function.name)).not.toContain('run_command');
    const results = payloads[1].messages.filter(({ role }) => role === 'tool').map(({ content }) => content);
    expect(results).toEqual([
      expect.stringContaining('Wrote'),
      expect.stringContaining('Symbolic links and junctions'),
      expect.stringContaining('Symbolic links and junctions'),
      expect.stringContaining('without hard links'),
      expect.stringContaining('require Full mode'),
    ]);
    expect(await readFile(join(other, 'fixture.txt'), 'utf8')).toBe('outside fixture');
    expect(await readFile(join(cwd, 'nested/new.txt'), 'utf8')).toBe('local fixture');
    await Promise.all(['First', 'second'].map((word) => runDeepSeekTurn({
      member: { id: word, provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek' },
      cwd, prompt: word, permissionMode: 'workspace', signal: new AbortController().signal, onDelta: () => {},
    }, { apiKey: 'test-fixture', baseUrl })));
    expect(await readFile(join(cwd, 'shared.txt'), 'utf8')).toBe('FIRST and SECOND');
  });

  it('parses stream-json & jsonl output streams across claude, codex, gemini/qwen, amp, droid, and opencode', () => {
    const cases: Array<{ provider: 'claude' | 'codex' | 'gemini' | 'qwen' | 'amp' | 'droid' | 'opencode'; lines: string[]; expectText: string }> = [
      {
        provider: 'claude',
        lines: [
          JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-1' }),
          JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello Claude' } } }),
        ],
        expectText: 'Hello Claude',
      },
      {
        provider: 'codex',
        lines: [
          JSON.stringify({ type: 'thread.started', thread_id: 'cx-1' }),
          JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Hello Codex' } }),
        ],
        expectText: 'Hello Codex',
      },
      {
        provider: 'gemini',
        lines: [
          JSON.stringify({ type: 'init', session_id: 'gm-1' }),
          JSON.stringify({ type: 'message', role: 'assistant', content: 'Hello Gemini', delta: true }),
        ],
        expectText: 'Hello Gemini',
      },
      {
        provider: 'qwen',
        lines: [
          JSON.stringify({ type: 'message', role: 'assistant', content: 'Hello Qwen', delta: true }),
        ],
        expectText: 'Hello Qwen',
      },
      {
        provider: 'amp',
        lines: [
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello Amp' }] } }),
        ],
        expectText: 'Hello Amp',
      },
      {
        provider: 'droid',
        lines: [
          JSON.stringify({ type: 'message', role: 'assistant', text: 'Hello Droid' }),
        ],
        expectText: 'Hello Droid',
      },
      {
        provider: 'opencode',
        lines: [
          JSON.stringify({ type: 'text', sessionID: 'oc-1', part: { type: 'text', text: 'Hello OpenCode' } }),
        ],
        expectText: 'Hello OpenCode',
      },
    ];

    for (const tc of cases) {
      let received = '';
      const parser = new AgentOutput(tc.provider, (d) => { received += d; });
      for (const line of tc.lines) parser.line(line);
      expect(received || parser.finalOutput || '').toContain(tc.expectText);
    }
  });

  it('scrubs secrets and records reproducible diagnostic snapshots for provider runs', () => {
    const raw = 'Authorization: Bearer secret_token_123456789 key=sk-live9876543210abc ghp_abcdefghij123456';
    const clean = scrubSecrets(raw);
    expect(clean).not.toContain('secret_token_123456789');
    expect(scrubSecrets('{"access_token":"opaque fixture","apiKey":"sample"}')).not.toMatch(/opaque fixture|sample/);
    expect(clean).not.toContain('sk-live9876543210abc');
    expect(clean).not.toContain('ghp_abcdefghij123456');
    expect(clean).toContain('***REDACTED***');

    // DeepSeek test above recorded a real diagnostic snapshot
    const dsDiag = getProviderDiagnostic('deepseek');
    expect(dsDiag).not.toBeNull();
    const md = formatDiagnosticMarkdown(dsDiag!);
    expect(md).toContain('### MutuCode Provider Diagnostic Report');
    expect(md).toContain('`deepseek`');
  });

  it('extracts real token & cache telemetry without fabricating zeros when absent', () => {
    const claude = new AgentOutput('claude', () => {});
    claude.line(JSON.stringify({
      type: 'result',
      result: 'Done',
      total_cost_usd: 0.0123,
      usage: {
        input_tokens: 200,
        cache_read_input_tokens: 1800,
        cache_creation_input_tokens: 500,
        output_tokens: 150,
      },
    }));
    expect(claude.usage).toEqual({
      inputTokens: 2500,
      cachedInputTokens: 1800,
      outputTokens: 150,
      costUsd: 0.0123,
    });

    const codex = new AgentOutput('codex', () => {});
    codex.line(JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 900, cached_input_tokens: 700, output_tokens: 80 },
    }));
    expect(codex.usage).toEqual({
      inputTokens: 900,
      cachedInputTokens: 700,
      outputTokens: 80,
    });

    const opencode = new AgentOutput('opencode', () => {});
    opencode.line(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 300, output: 40, cache: { read: 200, write: 50 } }, cost: 0.002 } }));
    opencode.line(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 100, output: 20, cache: { read: 80 } }, cost: 0.001 } }));
    expect(opencode.usage?.inputTokens).toBe(400);
    expect(opencode.usage?.outputTokens).toBe(60);
    expect(opencode.usage?.cachedInputTokens).toBe(280);
    expect(opencode.usage?.costUsd).toBeCloseTo(0.003, 6);

    // Absent usage remains undefined (never fabricated as 0)
    const empty = new AgentOutput('gemini', () => {});
    empty.line(JSON.stringify({ type: 'message', role: 'assistant', content: 'Hi', delta: true }));
    expect(empty.usage).toBeUndefined();

    // Provider resume modes accurately flag stateless amp vs stateful providers
    expect(getProviderResumeMode('amp')).toBe('none');
    expect(getProviderResumeMode('claude')).toBe('cli');
    expect(getProviderResumeMode('codex')).toBe('cli');
    expect(getProviderResumeMode('deepseek')).toBe('memory');
    expect(getProviderResumeMode('kiro')).toBe('acp-load');
  });

  it('gates ACP session/load history replay and falls back to coldPrompt when loadSession is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nm-acp-gate-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const fakeAcp = join(dir, 'acp-replay.mjs');
    await writeFile(fakeAcp, `
      import readline from 'node:readline';
      const mode = process.argv[2] || 'load-replay';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: mode === 'load-replay' },
          } });
        } else if (msg.method === 'session/load') {
          // Replay old transcript BEFORE session/prompt begins — must NOT leak to output
          send({ jsonrpc: '2.0', method: 'session/update', params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE_REPLAY_LEAK ' } },
          } });
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-new-1' } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0]?.text || '';
          send({ jsonrpc: '2.0', method: 'session/update', params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LIVE:' + text } },
          } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    `, 'utf8');

    // 1. loadSession succeeds: replayed chunks dropped, warm prompt used, resumed=true, usage undefined
    let streamed1 = '';
    const r1 = await runAcpTurn(process.execPath, [fakeAcp, 'load-replay'], {
      member: { id: 'a1', provider: 'kiro', model: 'default', label: 'Kiro', sessionId: 'acp-existing' },
      cwd: dir,
      prompt: 'WARM_DELTA',
      coldPrompt: 'COLD_FULL',
      permissionMode: 'workspace',
      signal: new AbortController().signal,
      onDelta: (d) => { streamed1 += d; },
    });
    expect(streamed1).toBe('LIVE:WARM_DELTA');
    expect(streamed1).not.toContain('STALE_REPLAY_LEAK');
    expect(r1.resumed).toBe(true);
    expect(r1.sessionId).toBe('acp-existing');
    expect(r1.usage).toBeUndefined();

    // 2. loadSession unsupported: falls back to coldPrompt, resumed=false, does not store bogus sessionId
    let streamed2 = '';
    const r2 = await runAcpTurn(process.execPath, [fakeAcp, 'no-load'], {
      member: { id: 'a2', provider: 'kiro', model: 'default', label: 'Kiro', sessionId: 'acp-stale' },
      cwd: dir,
      prompt: 'WARM_DELTA',
      coldPrompt: 'COLD_FULL',
      permissionMode: 'workspace',
      signal: new AbortController().signal,
      onDelta: (d) => { streamed2 += d; },
    });
    expect(streamed2).toBe('LIVE:COLD_FULL');
    expect(r2.resumed).toBe(false);
    expect(r2.sessionId).toBeUndefined();
  });

  it('tracks DeepSeek KV-cache usage, supports read_file line ranges, and preserves system prompt across turns', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nm-ds-cache-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'lines.txt'), ['L1', 'L2', 'L3', 'L4', 'L5'].join('\n'), 'utf8');

    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        bodies.push(body);
        const msgs = body.messages as Array<Record<string, unknown>>;
        const hasTool = msgs.some((m) => m.role === 'tool');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (bodies.length === 1 && !hasTool) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking...', tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":"lines.txt","start_line":2,"end_line":4}' } }] } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 30, prompt_cache_hit_tokens: 400, prompt_cache_miss_tokens: 100 } })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Read complete.' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 600, completion_tokens: 20, prompt_cache_hit_tokens: 500, prompt_cache_miss_tokens: 100 } })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const t1 = await runDeepSeekTurn({
      member: { id: 'ds-cache', provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek' },
      cwd: dir,
      prompt: 'Read lines 2-4',
      permissionMode: 'plan',
      signal: new AbortController().signal,
      onDelta: () => {},
    }, { apiKey: 'test-key', baseUrl });

    expect(bodies[0].stream_options).toEqual({ include_usage: true });
    const toolResult = (bodies[1].messages as Array<Record<string, unknown>>).find((m) => m.role === 'tool');
    expect(String(toolResult?.content)).toContain('Lines 2-4 of 5:');
    expect(String(toolResult?.content)).toContain('2: L2\n3: L3\n4: L4');
    expect(t1.usage).toEqual({
      inputTokens: 1100,
      cachedInputTokens: 900,
      outputTokens: 50,
    });

    // Second turn resumes same session: system prompt stays pinned, reasoning_content stripped
    const t2 = await runDeepSeekTurn({
      member: { id: 'ds-cache', provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek', sessionId: t1.sessionId },
      cwd: dir,
      prompt: 'Follow-up warm delta',
      coldPrompt: 'Should not use cold',
      permissionMode: 'plan',
      signal: new AbortController().signal,
      onDelta: () => {},
    }, { apiKey: 'test-key', baseUrl });

    expect(t2.resumed).toBe(true);
    const turn2Msgs = bodies[2].messages as Array<Record<string, unknown>>;
    expect(turn2Msgs[0].role).toBe('system');
    expect(turn2Msgs.some((m) => 'reasoning_content' in m)).toBe(false);
    expect(turn2Msgs[turn2Msgs.length - 1].content).toBe('Follow-up warm delta');
  });

  it('wires native attachment flags for Codex/Claude/OpenCode and native ACP image blocks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nm-att-drv-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const imgPath = join(dir, 'ui.png');
    const txtPath = join(dir, 'notes.md');
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(txtPath, '# Spec\nHello', 'utf8');

    const attachments = [
      { id: 'img1', name: 'ui.png', mimeType: 'image/png', size: 4, kind: 'image' as const, path: imgPath },
      { id: 'txt1', name: 'notes.md', mimeType: 'text/markdown', size: 12, kind: 'text' as const, path: txtPath },
    ];

    const codexInit = providerCommand({
      member: { id: 'c1', provider: 'codex', model: 'gpt-5', label: 'Codex' },
      cwd: dir, prompt: 'Check UI', attachments,
    });
    expect(codexInit.args).toContain('-i');
    expect(codexInit.args).toContain(imgPath);
    expect(codexInit.args).not.toContain(txtPath);

    const codexResume = providerCommand({
      member: { id: 'c1', provider: 'codex', model: 'gpt-5', label: 'Codex', sessionId: 'sess-1' },
      cwd: dir, prompt: 'Check again', attachments,
    });
    expect(codexResume.args).toContain('resume');
    expect(codexResume.args).toContain('-i');
    expect(codexResume.args).toContain(imgPath);

    const claudeCmd = providerCommand({
      member: { id: 'cl1', provider: 'claude', model: 'sonnet', label: 'Claude' },
      cwd: dir, prompt: 'Check UI', attachments,
    });
    expect(claudeCmd.args).toContain('--add-dir');
    expect(claudeCmd.args).toContain(dir);

    const ocCmd = providerCommand({
      member: { id: 'oc1', provider: 'opencode', model: 'default', label: 'OpenCode' },
      cwd: dir, prompt: 'Check UI', attachments,
    });
    // Text attachments are already inlined; OpenCode --file passes only non-text attachments to avoid double-billing
    expect(ocCmd.args.filter((a) => a === '--file')).toHaveLength(1);
    expect(ocCmd.args).toContain(imgPath);
    expect(ocCmd.args).not.toContain(txtPath);

    // Gemini & Qwen receive --include-directories for upload dirs (and missing paths are safely skipped)
    const geminiCmd = providerCommand({
      member: { id: 'gm1', provider: 'gemini', model: 'gemini-2.5-pro', label: 'Gemini' },
      cwd: dir,
      prompt: 'Check UI',
      attachments: [...attachments, { id: 'gone', name: 'missing.png', mimeType: 'image/png', size: 1, kind: 'image', path: join(dir, 'does-not-exist.png') }],
      attachmentDirs: [dir],
    });
    expect(geminiCmd.args).toContain('--include-directories');
    expect(geminiCmd.args).toContain(dir);
    expect(geminiCmd.args).not.toContain(join(dir, 'does-not-exist.png'));

    const qwenCmd = providerCommand({
      member: { id: 'qw1', provider: 'qwen', model: 'qwen3-coder', label: 'Qwen' },
      cwd: dir, prompt: 'Check UI', attachmentDirs: [dir],
    });
    expect(qwenCmd.args).toContain('--include-directories');
    expect(qwenCmd.args).toContain(dir);

    // ACP native image content block when promptCapabilities.image is true
    const fakeAcp = join(dir, 'acp-image.mjs');
    await writeFile(fakeAcp, `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: false, promptCapabilities: { image: true } },
          } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-img-1' } });
        } else if (msg.method === 'session/prompt') {
          const blocks = msg.params.prompt || [];
          const summary = blocks.map((b) => b.type === 'image' ? 'IMG:' + b.mimeType + ':' + b.data : 'TXT').join('|');
          send({ jsonrpc: '2.0', method: 'session/update', params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } },
          } });
          send({ jsonrpc: '2.0', id: msg.id, result: {
            stopReason: 'end_turn',
            usage: { totalTokens: 25000, inputTokens: 4000, cachedReadTokens: 16000, outputTokens: 3000, thoughtTokens: 2000 },
          } });
        }
      });
    `, 'utf8');

    let streamed = '';
    const acpRes = await runAcpTurn(process.execPath, [fakeAcp], {
      member: { id: 'a1', provider: 'antigravity', model: 'default', label: 'Antigravity' },
      cwd: dir,
      prompt: 'Inspect screenshot',
      attachments,
      permissionMode: 'workspace',
      signal: new AbortController().signal,
      onDelta: (d) => { streamed += d; },
    });
    expect(streamed).toBe(`TXT|IMG:image/png:${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`);
    expect(acpRes.usage).toEqual({
      inputTokens: 20000,
      outputTokens: 5000,
      cachedInputTokens: 16000,
    });
  });
});
