import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AgentMember, CanvasDocument, CanvasNodeData, ServerWsEvent } from '../../shared/types';
import { CliAgentDriver, foldCursorModels, providerCommand } from '../../server/src/drivers';
import { runAcpTurn } from '../../server/src/drivers/acp';
import { runDeepSeekTurn } from '../../server/src/drivers/deepseek';
import { AgentOutput } from '../../server/src/drivers/output';
import { execGit } from '../../server/src/drivers/process';
import { createNodeMeshServer, type AgentDriver, type AgentRunRequest } from '../../server/src/index';
import { CanvasStore } from '../../server/src/store';

const directory = fileURLToPath(new URL('.', import.meta.url));
const member: AgentMember = { id: 'm-test', provider: 'codex', model: 'gpt-test', label: 'Test Agent' };
const testAgent: AgentDriver = {
  async run({ onDelta, member, prompt }) {
    onDelta('Result for ');
    onDelta(prompt);
    return { sessionId: member.sessionId ?? 'test-session' };
  },
};

describe('NodeMesh API and WebSocket', () => {
  let dir: string;
  let instance: ReturnType<typeof createNodeMeshServer>;
  let base: string;
  let canvas: CanvasDocument;
  let socket: WebSocket | undefined;
  let executions: AgentRunRequest[];
  let driver: AgentDriver;

  async function request<T>(method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}/api${path}`, {
      method,
      headers: body !== undefined || method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as T };
  }

  const canvasPath = () => `/canvases/${canvas.id}`;
  const nodePath = (node: CanvasNodeData) => `${canvasPath()}/nodes/${node.id}`;
  const createNode = async (title: string) => {
    const response = await request<{ node: CanvasNodeData; canvas: CanvasDocument }>('POST', `${canvasPath()}/nodes`, {
      position: { x: 4, y: -2 }, title, members: [member], prompt: `Run ${title}`,
    });
    expect(response.status).toBe(201);
    return response.body.node;
  };
  const readCanvas = async () => (await request<{ canvas: CanvasDocument }>('GET', canvasPath())).body.canvas;
  const waitForDone = (nodeId: string) => vi.waitFor(async () => {
    expect((await readCanvas()).nodes.find(({ id }) => id === nodeId)?.status).toBe('done');
  }, { timeout: 8_000 });

  beforeEach(async () => {
    dir = await mkdtemp(join(directory, '.api-'));
    executions = [];
    driver = testAgent;
    instance = createNodeMeshServer({ dataDir: dir, driver: { run: (request) => {
      executions.push(request);
      return driver.run(request);
    } } });
    instance.server.listen(0, '127.0.0.1');
    await once(instance.server, 'listening');
    base = `http://127.0.0.1:${(instance.server.address() as { port: number }).port}`;
    const started = await request<{ canvases: Array<{ id: string; name: string; nodeCount: number; runningCount: number }> }>('GET', '/canvases');
    expect(started.body.canvases).toMatchObject([{ name: 'Starter Canvas', nodeCount: 0, runningCount: 0 }]);
    const response = await request<{ canvas: CanvasDocument }>('POST', '/canvases', { name: 'API', workspaceDir: dir });
    expect(response.status).toBe(201);
    canvas = response.body.canvas;
  });

  afterEach(async () => {
    socket?.terminate();
    socket = undefined;
    try { await instance.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('persists canvas and node edits, validates edges and exposes CRUD response shapes', async () => {
    const patched = await request<{ canvas: CanvasDocument }>('PATCH', canvasPath(), { name: 'Renamed' });
    expect(patched.body.canvas.name).toBe('Renamed');
    const a = await createNode('A');
    const b = await createNode('B');
    const nodeEdit = await request<{ node: CanvasNodeData }>('PATCH', nodePath(a), {
      prompt: 'Updated prompt', cwd: dir, position: { x: 100, y: 200 }, useWorktree: true, councilMode: 'relay',
    });
    expect(nodeEdit.body.node).toMatchObject({ prompt: 'Updated prompt', cwd: dir, useWorktree: true, councilMode: 'relay' });
    expect((await request('PATCH', nodePath(a), { councilRounds: 0 })).status).toBe(400);
    const edgePath = `${canvasPath()}/edges`;
    const linked = await request<{ edge: { id: string }; canvas: CanvasDocument }>('POST', edgePath, { source: a.id, target: b.id });
    expect(linked.status).toBe(201);
    for (const [source, target] of [[a.id, a.id], [b.id, a.id], [a.id, b.id]]) {
      expect((await request('POST', edgePath, { source, target })).status).toBe(400);
    }
    const deleted = await request<{ ok: boolean; canvas: CanvasDocument }>('DELETE', `${edgePath}/${linked.body.edge.id}`);
    expect(deleted.body).toMatchObject({ ok: true, canvas: { edges: [] } });
    const persisted = JSON.parse(await readFile(instance.store.filePath, 'utf8')) as CanvasDocument[];
    expect(persisted.find(({ id }) => id === canvas.id)).toEqual(await readCanvas());
    expect((await request('DELETE', canvasPath())).body).toEqual({ ok: true });
    expect((await request('GET', canvasPath())).status).toBe(404);
  });

  it('recovers interrupted runs and streaming messages when CanvasStore reloads after a crash', async () => {
    const dataDir = await mkdtemp(join(directory, '.store-recover-'));
    const canvasId = 'crash-canvas';
    const runningMessageId = 'msg-running';
    const messageBody = 'Partial assistant reply before crash';
    const doneFinishedAt = '2026-01-01T10:02:00.000Z';
    const node = (id: string, title: string, status: CanvasNodeData['status'], extra: Partial<CanvasNodeData> = {}): CanvasNodeData => ({
      id,
      kind: 'agent',
      title,
      position: { x: 0, y: 0 },
      members: [member],
      prompt: 'task',
      useWorktree: false,
      councilRounds: 2,
      councilMode: 'debate',
      status,
      lastOutput: status === 'done' ? 'finished output' : '',
      livePreview: '',
      messages: [],
      ...extra,
    });
    try {
      const seed: CanvasDocument[] = [{
        id: canvasId,
        name: 'Crash recovery',
        workspaceDir: dataDir,
        nodes: [
          node('n-running', 'Runner', 'running', {
            startedAt: '2026-01-01T10:00:00.000Z',
            messages: [{
              id: runningMessageId,
              role: 'assistant',
              memberId: member.id,
              provider: member.provider,
              model: member.model,
              senderLabel: member.label,
              content: messageBody,
              streaming: true,
              createdAt: '2026-01-01T10:00:30.000Z',
            }],
          }),
          node('n-waiting', 'Queued', 'waiting', { startedAt: '2026-01-01T10:01:00.000Z' }),
          node('n-done', 'Finished', 'done', { finishedAt: doneFinishedAt, startedAt: '2026-01-01T09:59:00.000Z' }),
        ],
        edges: [],
        createdAt: '2026-01-01T09:58:00.000Z',
        updatedAt: '2026-01-01T10:01:00.000Z',
      }];
      await writeFile(join(dataDir, 'canvases.json'), JSON.stringify(seed));

      const first = new CanvasStore(dataDir);
      const recovered = first.get(canvasId);
      expect(recovered).toBeDefined();
      const running = recovered!.nodes.find(({ id }) => id === 'n-running')!;
      const waiting = recovered!.nodes.find(({ id }) => id === 'n-waiting')!;
      const done = recovered!.nodes.find(({ id }) => id === 'n-done')!;
      expect(running.status).toBe('stopped');
      expect(waiting.status).toBe('stopped');
      expect(running.finishedAt).toBeTruthy();
      expect(waiting.finishedAt).toBeTruthy();
      expect(done.status).toBe('done');
      expect(done.finishedAt).toBe(doneFinishedAt);
      expect(running.messages[0]?.content).toBe(messageBody);
      expect(running.messages[0]?.streaming).toBe(false);

      const persisted = JSON.parse(await readFile(join(dataDir, 'canvases.json'), 'utf8')) as CanvasDocument[];
      expect(persisted[0].nodes.find(({ id }) => id === 'n-running')).toMatchObject({
        status: 'stopped',
        messages: [expect.objectContaining({ content: messageBody, streaming: false })],
      });

      const firstFinishedAt = { running: running.finishedAt, waiting: waiting.finishedAt };
      const second = new CanvasStore(dataDir);
      const reloaded = second.get(canvasId)!;
      expect(reloaded.nodes.find(({ id }) => id === 'n-running')?.finishedAt).toBe(firstFinishedAt.running);
      expect(reloaded.nodes.find(({ id }) => id === 'n-waiting')?.finishedAt).toBe(firstFinishedAt.waiting);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('streams typed messages, chunk deltas, statuses and a pulse, then resumes a chat session', async () => {
    await request('PATCH', canvasPath(), { autoCascade: true });
    const a = await createNode('A');
    const b = await createNode('B');
    const { body: { edge } } = await request<{ edge: { id: string } }>('POST', `${canvasPath()}/edges`, {
      source: a.id, target: b.id,
    });
    const events: ServerWsEvent[] = [];
    socket = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    socket.on('message', (data) => events.push(JSON.parse(data.toString()) as ServerWsEvent));
    await once(socket, 'open');

    expect((await request('POST', `${canvasPath()}/run`, { nodeIds: [a.id, b.id] })).body)
      .toEqual({ ok: true, startedNodeIds: [a.id], waitingNodeIds: [b.id] });
    await waitForDone(b.id);
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'edge:active', canvasId: canvas.id, edgeId: edge.id, active: false }));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'canvas:updated', canvas: expect.objectContaining({ id: canvas.id }) }),
      expect.objectContaining({ type: 'node:status', canvasId: canvas.id, nodeId: a.id, status: 'running' }),
      expect.objectContaining({ type: 'node:status', canvasId: canvas.id, nodeId: a.id, status: 'done' }),
      expect.objectContaining({ type: 'node:status', canvasId: canvas.id, nodeId: b.id, status: 'waiting' }),
      expect.objectContaining({ type: 'node:message', nodeId: a.id, message: expect.objectContaining({
        role: 'assistant', memberId: member.id, provider: member.provider, model: member.model, senderLabel: member.label,
      }) }),
      expect.objectContaining({ type: 'node:chunk', nodeId: a.id, delta: 'Result for ', livePreview: 'Result for ' }),
      { type: 'edge:active', canvasId: canvas.id, edgeId: edge.id, active: true },
    ]));

    expect((await request('POST', `${nodePath(b)}/chat`, { message: 'Revise the summary.' })).body).toEqual({
      ok: true,
      queued: false,
    });
    await waitForDone(b.id);
    expect(executions.at(-1)?.member.sessionId).toBe('test-session');
    expect(executions.at(-1)?.prompt).toContain('Revise the summary.');
    expect((await readCanvas()).nodes.find(({ id }) => id === b.id)?.messages.at(-2))
      .toMatchObject({ content: 'Revise the summary.', role: 'user' });
  }, 15_000);

  it('pauses for manual approval by default and supports /approve and /rework REST routes', async () => {
    const a = await createNode('Architect');
    const b = await createNode('Reviewer');
    await request('POST', `${canvasPath()}/edges`, { source: a.id, target: b.id });

    expect((await request('POST', `${canvasPath()}/run`, { nodeIds: [a.id, b.id] })).status).toBe(200);
    await waitForDone(a.id);

    const paused = await readCanvas();
    expect(paused.nodes.find(({ id }) => id === a.id)?.awaitingApproval).toBe(true);
    expect(paused.nodes.find(({ id }) => id === b.id)?.status).toBe('waiting');

    const approved = await request<{ ok: boolean; startedNodeIds: string[] }>('POST', `${nodePath(a)}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.body).toEqual({ ok: true, startedNodeIds: [b.id] });
    await waitForDone(b.id);

    const reworked = await request<{ ok: boolean; parentNodeId: string }>('POST', `${nodePath(b)}/rework`, {
      reason: 'Need clearer error handling spec',
    });
    expect(reworked.status).toBe(200);
    expect(reworked.body).toEqual({ ok: true, parentNodeId: a.id });
    await waitForDone(a.id);
    expect(executions.at(-1)?.prompt).toContain('Need clearer error handling spec');
  }, 15_000);

  it('merges nodes through the REST route and persists the council settings', async () => {
    const a = await createNode('Source');
    const b = await createNode('Target');
    await request('POST', `${canvasPath()}/edges`, { source: a.id, target: b.id });
    const merged = await request<{ node: CanvasNodeData; canvas: CanvasDocument }>('POST', `${canvasPath()}/nodes/merge`, {
      sourceNodeId: a.id, targetNodeId: b.id, title: 'Council', councilRounds: 3, councilMode: 'relay',
    });
    expect(merged.body.node).toMatchObject({ id: b.id, kind: 'council', title: 'Council', councilRounds: 3, councilMode: 'relay' });
    expect(merged.body.node.members).toHaveLength(2);
    expect(merged.body.canvas.nodes).toEqual([merged.body.node]);
    expect(merged.body.canvas.edges).toEqual([]);
    expect(merged.body.canvas).toEqual(await readCanvas());
  });

  it('stops canvas runs and acknowledges node deletion only after abort completes', async () => {
    let release: (() => void) | undefined;
    driver = {
      run: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { release = () => reject(signal.reason); }, { once: true });
      }),
    };
    const a = await createNode('Slow');
    expect((await request('POST', `${nodePath(a)}/run`)).body).toEqual({ ok: true });
    await vi.waitFor(() => expect(executions).toHaveLength(1));
    const stop = request('POST', `${canvasPath()}/stop`);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release?.();
    expect((await stop).body).toEqual({ ok: true });
    expect((await readCanvas()).nodes[0].status).toBe('stopped');

    release = undefined;
    expect((await request('POST', `${nodePath(a)}/run`)).body).toEqual({ ok: true });
    await vi.waitFor(() => expect(executions).toHaveLength(2));
    const deletion = request('DELETE', nodePath(a));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect((await readCanvas()).nodes).toHaveLength(1);
    const finishAbort = release as (() => void) | undefined;
    finishAbort?.();
    expect((await deletion).body).toMatchObject({ ok: true, canvas: { nodes: [] } });
  });

  it.runIf(process.platform === 'win32')('kills a real Windows child process tree before deleting the node', async () => {
    const fixture = join(dir, 'process-tree.cjs');
    await writeFile(fixture, `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)']);
      child.on('spawn', () => console.log(JSON.stringify({
        type: 'item.completed', item: { type: 'agent_message', text: process.pid + ',' + child.pid },
      })));
      setInterval(() => {}, 60_000);
    `);
    await writeFile(join(dir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${fixture}"\r\n`);
    driver = new CliAgentDriver();
    const a = await createNode('Process tree');
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    try {
      await request('POST', `${nodePath(a)}/run`);
      const pids = await vi.waitFor(async () => {
        const preview = (await readCanvas()).nodes[0].livePreview;
        expect(preview).toMatch(/^\d+,\d+$/);
        return preview.split(',').map(Number);
      }, { timeout: 8_000 });
      expect((await request('DELETE', nodePath(a))).body).toMatchObject({ ok: true, canvas: { nodes: [] } });
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it('lists workspace files, reads file content, and blocks path traversal', async () => {
    await writeFile(join(dir, 'hello.txt'), 'hello nodemesh');
    const listed = await request<{ entries: Array<{ name: string; relPath: string }> }>('GET', `${canvasPath()}/workspace/files`);
    expect(listed.status).toBe(200);
    expect(listed.body.entries.some((e) => e.name === 'hello.txt')).toBe(true);

    const read = await request<{ content: string; binary: boolean }>('GET', `${canvasPath()}/workspace/file?path=hello.txt`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ content: 'hello nodemesh', binary: false });

    const escapeAttempt = await request('GET', `${canvasPath()}/workspace/file?path=../../package.json`);
    expect(escapeAttempt.status).toBe(400);
  });

  it('reads, updates, persists, and resets global settings and lists local folders', async () => {
    const initial = await request<{ settings: { defaultCouncilRounds: number; debateEarlyConsensus: boolean; sendShortcut: string } }>('GET', '/settings');
    expect(initial.status).toBe(200);
    expect(initial.body.settings).toMatchObject({
      defaultCouncilRounds: 2,
      debateEarlyConsensus: true,
      sendShortcut: 'enter',
    });

    const patched = await request<{ settings: { defaultCouncilRounds: number; sendShortcut: string; showMiniMap: boolean } }>('PATCH', '/settings', {
      defaultCouncilRounds: 4,
      sendShortcut: 'ctrl_enter',
      showMiniMap: false,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.settings).toMatchObject({
      defaultCouncilRounds: 4,
      sendShortcut: 'ctrl_enter',
      showMiniMap: false,
    });

    const reset = await request<{ settings: { defaultCouncilRounds: number; sendShortcut: string; showMiniMap: boolean } }>('POST', '/settings/reset');
    expect(reset.status).toBe(200);
    expect(reset.body.settings).toMatchObject({
      defaultCouncilRounds: 2,
      sendShortcut: 'enter',
      showMiniMap: true,
    });

    const fsRes = await request<{ path: string; drives: string[]; entries: unknown[] }>('GET', `/fs/list?path=${encodeURIComponent(dir)}`);
    expect(fsRes.status).toBe(200);
    expect(fsRes.body.path).toBe(dir);
    expect(fsRes.body.drives.length).toBeGreaterThan(0);
    expect(Array.isArray(fsRes.body.entries)).toBe(true);
  });

  it('serves workspace image media safely and discovers local extensions', async () => {
    const imgPath = join(dir, 'sample.png');
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const txtPath = join(dir, 'secret.txt');
    await writeFile(txtPath, 'not an image');

    const imgRes = await fetch(`${base}/api/media?path=${encodeURIComponent(imgPath)}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toBe('image/png');
    expect(imgRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(imgRes.headers.get('content-security-policy')).toContain("default-src 'none'");

    const svgPath = join(dir, 'xss.svg');
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgRes = await fetch(`${base}/api/media?path=${encodeURIComponent(svgPath)}`);
    expect(svgRes.status).toBe(404);

    const blockedRes = await fetch(`${base}/api/media?path=${encodeURIComponent(txtPath)}`);
    expect(blockedRes.status).toBe(404);

    const extRes = await request<{ mcpServers: unknown[]; skills: unknown[] }>('GET', `/extensions?workspaceDir=${encodeURIComponent(dir)}`);
    expect(extRes.status).toBe(200);
    expect(Array.isArray(extRes.body.mcpServers)).toBe(true);
    expect(Array.isArray(extRes.body.skills)).toBe(true);
  });

  it('uploads canvas attachments safely, serves image previews, rejects spoofed paths, and cleans up on canvas delete', async () => {
    const created = await request<{ canvas: CanvasDocument }>('POST', '/canvases', { name: 'Upload Test', workspaceDir: dir });
    expect(created.status).toBe(201);
    const canvasId = created.body.canvas.id;

    // 1. Upload PNG image -> kind='image' + servable previewUrl
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const upImg = await request<{ attachment: { id: string; name: string; kind: string; path: string; previewUrl?: string; size: number } }>(
      'POST',
      `/canvases/${canvasId}/attachments`,
      { name: '../evil/screen.png', mimeType: 'image/png', dataBase64: pngBuf.toString('base64') },
    );
    expect(upImg.status).toBe(201);
    expect(upImg.body.attachment.name).toBe('screen.png');
    expect(upImg.body.attachment.kind).toBe('image');
    expect(upImg.body.attachment.previewUrl).toMatch(/^\/api\/media\?path=/);
    const previewRes = await fetch(`${base}${upImg.body.attachment.previewUrl}`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('content-type')).toBe('image/png');

    // 2. Upload SVG -> treated safely as 'text' (no previewUrl)
    const upSvg = await request<{ attachment: { kind: string; previewUrl?: string } }>(
      'POST',
      `/canvases/${canvasId}/attachments`,
      { name: 'diagram.svg', mimeType: 'image/svg+xml', dataBase64: Buffer.from('<svg></svg>').toString('base64') },
    );
    expect(upSvg.status).toBe(201);
    expect(upSvg.body.attachment.kind).toBe('text');
    expect(upSvg.body.attachment.previewUrl).toBeUndefined();

    // 2b. Comma in filename is stripped (Codex -i splits on ','), and plain text disguised as .png is NOT classified as image
    const upComma = await request<{ attachment: { id: string; name: string; kind: string; path: string } }>(
      'POST',
      `/canvases/${canvasId}/attachments`,
      { name: 'shot, 2026 & v1.png', mimeType: 'image/png', dataBase64: pngBuf.toString('base64') },
    );
    expect(upComma.status).toBe(201);
    expect(upComma.body.attachment.id).toMatch(/^[A-Za-z0-9]{12}$/);
    expect(upComma.body.attachment.name).not.toContain(',');
    expect(upComma.body.attachment.name).not.toContain('&');
    expect(upComma.body.attachment.kind).toBe('image');

    const upFakePng = await request<{ attachment: { kind: string; previewUrl?: string } }>(
      'POST',
      `/canvases/${canvasId}/attachments`,
      { name: 'spoofed.png', mimeType: 'image/png', dataBase64: Buffer.from('just plain text').toString('base64') },
    );
    expect(upFakePng.status).toBe(201);
    expect(upFakePng.body.attachment.kind).toBe('text');
    expect(upFakePng.body.attachment.previewUrl).toBeUndefined();

    // 3. Create node, reject spoofed arbitrary local path in /chat & PATCH /nodes/:nodeId
    const nodeRes = await request<{ node: { id: string } }>('POST', `/canvases/${canvasId}/nodes`, {
      position: { x: 0, y: 0 },
      members: [{ id: 'm1', provider: 'claude', model: 'sonnet', label: 'Claude' }],
      prompt: 'Inspect',
    });
    const nodeId = nodeRes.body.node.id;
    const secretFile = join(dir, 'outside-secret.txt');
    await writeFile(secretFile, 'TOP_SECRET_VALUE', 'utf8');

    const spoofChat = await request('POST', `/canvases/${canvasId}/nodes/${nodeId}/chat`, {
      message: 'read this',
      attachments: [{ id: 'x1', name: 'outside-secret.txt', mimeType: 'text/plain', size: 16, kind: 'text', path: secretFile }],
    });
    expect(spoofChat.status).toBe(400);

    const spoofPatch = await request('PATCH', `/canvases/${canvasId}/nodes/${nodeId}`, {
      promptAttachments: [{ id: 'x1', name: 'outside-secret.txt', mimeType: 'text/plain', size: 16, kind: 'text', path: secretFile }],
    });
    expect(spoofPatch.status).toBe(400);

    // 4. Valid attachment-only chat (empty message text) succeeds
    const validChat = await request('POST', `/canvases/${canvasId}/nodes/${nodeId}/chat`, {
      message: '',
      attachments: [upImg.body.attachment],
    });
    expect(validChat.status).toBe(200);
    await vi.waitFor(() => expect(executions.length).toBeGreaterThanOrEqual(1));
    expect(executions.at(-1)?.prompt).toContain('<attached_files count="1">');
    expect(executions.at(-1)?.prompt).toContain('screen.png');
    await vi.waitFor(async () => {
      const c = await request<{ canvas: CanvasDocument }>('GET', `/canvases/${canvasId}`);
      expect(c.body.canvas.nodes.find((n) => n.id === nodeId)?.status).toBe('done');
    });

    // 5. Deleting canvas removes uploaded file from disk
    const uploadedPath = upImg.body.attachment.path;
    const del = await request('DELETE', `/canvases/${canvasId}`);
    expect(del.status).toBe(200);
    const afterDel = await fetch(`${base}/api/media?path=${encodeURIComponent(uploadedPath)}`);
    expect(afterDel.status).toBe(404);
  });

  it('enforces strict UI Origin/CORS allowlist, blocks cross-site GETs, rejects git pathspec magic, and validates CLI identifiers', async () => {
    // Untrusted localhost dev server (e.g. PreviewPane on port 3000) must be rejected
    const rogueOrigin = await fetch(`${base}/api/canvases`, { headers: { Origin: 'http://localhost:3000' } });
    expect(rogueOrigin.status).toBe(403);
    expect(rogueOrigin.headers.get('access-control-allow-origin')).not.toBe('*');

    // Both Vite's proxy and the production UI preserve the browser's Host.
    const uiOrigin = await fetch(`${base}/api/canvases`, { headers: { Origin: base, 'Sec-Fetch-Site': 'same-origin' } });
    expect(uiOrigin.status).toBe(200);
    expect(uiOrigin.headers.get('access-control-allow-origin')).toBe(base);
    expect(uiOrigin.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(uiOrigin.headers.get('cache-control')).toBe('no-store');

    // Cross-site GET without Origin (e.g. <img> / no-cors fetch) is blocked via Sec-Fetch-Site
    const crossSite = await fetch(`${base}/api/canvases`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    expect(crossSite.status).toBe(403);
    const sameSite = await fetch(`${base}/api/canvases`, { headers: { 'Sec-Fetch-Site': 'same-site' } });
    expect(sameSite.status).toBe(403);
    const sandboxed = await fetch(`${base}/api/canvases`, { headers: { Origin: 'null' } });
    expect(sandboxed.status).toBe(403);
    const legacyForm = await fetch(`${base}/api/settings/reset`, { method: 'POST', body: new URLSearchParams() });
    expect(legacyForm.status).toBe(415);

    const wsUrl = `${base.replace('http', 'ws')}/ws`;
    const foreignSocket = new WebSocket(wsUrl, { origin: 'http://127.0.0.1:4173' });
    await expect(once(foreignSocket, 'open')).rejects.toThrow(/401/);
    socket = new WebSocket(wsUrl, { origin: base });
    await once(socket, 'open');

    // Git pathspec magic is rejected on diff & revert
    expect((await request('GET', `${canvasPath()}/workspace/diff?file=${encodeURIComponent(':(top)secret.txt')}`)).status).toBe(400);
    expect((await request('POST', `${canvasPath()}/workspace/revert`, { file: ':' })).status).toBe(400);

    // Injected effort / model identifiers are rejected at API boundary
    const badMember = await request('POST', `${canvasPath()}/nodes`, {
      position: { x: 0, y: 0 },
      title: 'Bad',
      members: [{ id: 'm1', provider: 'codex', model: 'gpt-5', effort: 'high"\nsandbox="off', label: 'Bad' }],
    });
    expect(badMember.status).toBe(400);
  });

  it('only accepts explicit loopback preview probes and leaves redirects to the browser', async () => {
    const paths: string[] = [];
    const preview = createServer((req, res) => {
      paths.push(`${req.method} ${req.url}`);
      res.writeHead(302, { Location: '/later' }).end();
    });
    preview.listen(0, '127.0.0.1');
    await once(preview, 'listening');
    const url = `http://127.0.0.1:${(preview.address() as { port: number }).port}/page`;
    try {
      expect((await request('GET', `/preview/probe?url=${encodeURIComponent(url)}`)).status).toBe(404);
      expect((await request('POST', '/preview/probe', { url: 'https://example.invalid' })).body)
        .toMatchObject({ reachable: false, embeddable: false });
      expect((await request('POST', '/preview/probe', { url })).body)
        .toMatchObject({ reachable: true, status: 302 });
      expect(paths).toEqual(['HEAD /page']);
    } finally {
      await new Promise<void>((resolve) => preview.close(() => resolve()));
    }
  });

  it('preserves a file when Git cannot verify tracking status', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'mutucode-revert-'));
    try {
      const file = join(fixture, 'draft.txt');
      await writeFile(file, 'Keep this draft');
      expect((await request('PATCH', canvasPath(), { workspaceDir: fixture })).status).toBe(200);
      const revert = () => request('POST', `${canvasPath()}/workspace/revert`, { file: 'draft.txt' });
      expect((await revert()).status).toBe(400);
      expect(await readFile(file, 'utf8')).toBe('Keep this draft');

      await execGit(fixture, ['init', '-q']);
      await execGit(fixture, ['add', 'draft.txt']);
      await execGit(fixture, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture']);
      await writeFile(file, 'Temporary edit');
      expect((await revert()).status).toBe(200);
      expect(await readFile(file, 'utf8')).toBe('Keep this draft');
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });
});

describe('provider JSONL decoding', () => {
  it('converts Codex Extension image_gen items with savedPath into inline /api/media markdown images', () => {
    const chunks: string[] = [];
    const activities: Array<{ title: string; filePath?: string }> = [];
    const output = new AgentOutput('codex', (delta) => chunks.push(delta), (a) => activities.push(a));
    output.line(JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'Extension',
        kind: 'image_gen.generation',
        id: 'img-1',
        status: 'completed',
        savedPath: 'C:\\Users\\demo\\.codex\\generated_images\\s1\\cat.png',
        revisedPrompt: 'orange tabby cat by a rainy window',
      },
    }));
    expect(activities.at(-1)?.title).toContain('cat.png');
    expect(chunks.join('')).toContain('![Generated Image](/api/media?path=');
  });

  it('emits Claude partials without replaying full messages or result snapshots', () => {
    const chunks: string[] = [];
    const output = new AgentOutput('claude', (delta) => chunks.push(delta));
    for (const event of [
      { type: 'system', subtype: 'init', session_id: 'claude-session' },
      { type: 'stream_event', event: { type: 'message_start' } },
      { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi there' }, { type: 'tool_use' }] } },
      { type: 'result', result: 'Hi there' },
    ]) output.line(JSON.stringify(event));
    expect(chunks).toEqual(['Hi', ' there']);
    expect(output.sessionId).toBe('claude-session');
  });

  it('deduplicates Claude text when thinking block shifts stream index relative to assistant array index', () => {
    const chunks: string[] = [];
    const output = new AgentOutput('claude', (delta) => chunks.push(delta));
    for (const event of [
      { type: 'stream_event', event: { type: 'message_start' } },
      { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
      { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking repo.' } } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Checking repo.' }] } },
      { type: 'result', result: 'Checking repo.' },
    ]) output.line(JSON.stringify(event));
    expect(chunks.join('')).toBe('Checking repo.');
  });

  it('extracts Codex, OpenCode and Cursor text and stores their session IDs', () => {
    const fixtures = [
      ['codex', { type: 'thread.started', thread_id: 'thread' },
        { type: 'item.completed', item: { type: 'agent_message', text: 'answer' } }, 'thread'],
      ['opencode', { type: 'step_start', sessionID: 'session' },
        { type: 'text', part: { text: 'answer' } }, 'session'],
      ['cursor', { type: 'system', session_id: 'chat' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'answer' }] } }, 'chat'],
    ] as const;
    for (const [provider, session, message, id] of fixtures) {
      const chunks: string[] = [];
      const output = new AgentOutput(provider, (delta) => chunks.push(delta));
      output.line(JSON.stringify(session));
      output.line(JSON.stringify(message));
      expect(output.sessionId).toBe(id);
      expect(chunks).toEqual(['answer']);
    }
  });

  it('deduplicates Cursor model-call snapshots after streaming their text deltas', () => {
    const chunks: string[] = [];
    const output = new AgentOutput('cursor', (delta) => chunks.push(delta));
    const assistant = (text: string, metadata: object) => JSON.stringify({
      type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] },
      session_id: 'chat', ...metadata,
    });
    output.line(assistant('Hi', { timestamp_ms: 1 }));
    output.line(assistant(' there', { timestamp_ms: 2 }));
    output.line(assistant('Hi there', { timestamp_ms: 3, model_call_id: 'call' }));
    output.line('{"type":"result","subtype":"success","result":"Hi there","session_id":"chat"}');
    expect(chunks).toEqual(['Hi', ' there']);
    expect(output.finalOutput).toBe('Hi there');

    output.line(assistant('Retry', { timestamp_ms: 4 }));
    output.line(assistant('Retry', { timestamp_ms: 5 }));
    output.line('{"type":"retry","subtype":"scheduled","session_id":"chat"}');
    output.line(assistant('Reply', { timestamp_ms: 6 }));
    output.line(assistant('Reply', { model_call_id: 'retry-call', timestamp_ms: 7 }));
    expect(chunks).toEqual(['Hi', ' there', 'Retry', 'Reply']);
  });

  it('preserves plain-text output and surfaces JSONL failure messages', () => {
    const chunks: string[] = [];
    const output = new AgentOutput('opencode', (delta) => chunks.push(delta));
    output.line('First line');
    output.line('');
    output.line('Second paragraph');
    output.line('{"type":"error","error":{"message":"Model unavailable"}}');
    expect(chunks.join('')).toBe('First line\n\nSecond paragraph');
    expect(output.error).toBe('Model unavailable');
  });

  it('maps permissionMode cleanly across all 4 CLI drivers (defaults to workspace, never full)', () => {
    const cwd = 'D:\\repo';
    const base = { cwd, prompt: 'hello' };

    // Claude
    expect(providerCommand({ ...base, member: { id: '1', provider: 'claude', model: 'claude-sonnet-5-5', label: 'C' } }).args)
      .toContain('auto');
    expect(providerCommand({ ...base, permissionMode: 'plan', member: { id: '1', provider: 'claude', model: 'claude-sonnet-5-5', label: 'C' } }).args)
      .toContain('plan');
    expect(providerCommand({ ...base, permissionMode: 'full', member: { id: '1', provider: 'claude', model: 'claude-sonnet-5-5', label: 'C' } }).args)
      .toContain('bypassPermissions');

    // Codex (fresh + resume)
    expect(providerCommand({ ...base, member: { id: '2', provider: 'codex', model: 'gpt-6.2-sol', label: 'X' } }).args)
      .toEqual(expect.arrayContaining(['--sandbox', 'workspace-write']));
    expect(providerCommand({ ...base, permissionMode: 'plan', member: { id: '2', provider: 'codex', model: 'gpt-6.2-sol', label: 'X', sessionId: 's1' } }).args)
      .toEqual(expect.arrayContaining(['-c', 'sandbox_mode="read-only"']));
    expect(providerCommand({ ...base, permissionMode: 'full', member: { id: '2', provider: 'codex', model: 'gpt-6.2-sol', label: 'X' } }).args)
      .toContain('--dangerously-bypass-approvals-and-sandbox');

    // Cursor
    expect(providerCommand({ ...base, permissionMode: 'plan', member: { id: '3', provider: 'cursor', model: 'grok-4.7-high', label: 'U' } }).args)
      .toEqual(expect.arrayContaining(['--trust', '--mode', 'plan']));
    expect(providerCommand({ ...base, permissionMode: 'workspace', member: { id: '3', provider: 'cursor', model: 'grok-4.7-high', label: 'U' } }).args)
      .not.toContain('--force');
    expect(providerCommand({ ...base, permissionMode: 'full', member: { id: '3', provider: 'cursor', model: 'grok-4.7-high', label: 'U' } }).args)
      .toContain('--force');

    // OpenCode
    expect(providerCommand({ ...base, permissionMode: 'plan', member: { id: '4', provider: 'opencode', model: 'deepseek/deepseek-v4-pro', label: 'O' } }).args)
      .toEqual(expect.arrayContaining(['--agent', 'plan']));
    expect(providerCommand({ ...base, permissionMode: 'workspace', member: { id: '4', provider: 'opencode', model: 'deepseek/deepseek-v4-pro', label: 'O' } }).args)
      .not.toContain('--auto');
    expect(providerCommand({ ...base, permissionMode: 'full', member: { id: '4', provider: 'opencode', model: 'deepseek/deepseek-v4-pro', label: 'O' } }).args)
      .toContain('--auto');
  });

  it('extracts structured tool activities across Claude, Codex, Cursor and OpenCode', () => {
    const claudeActs: Array<{ id: string; kind: string; status: string; filePath?: string }> = [];
    const cOut = new AgentOutput('claude', () => {}, (a) => claudeActs.push({ id: a.id, kind: a.kind, status: a.status, filePath: a.filePath }));
    cOut.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'server/src/api.ts' } }] } }));
    cOut.line(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }));
    expect(claudeActs).toEqual([
      { id: 'tu1', kind: 'read', status: 'running', filePath: 'server/src/api.ts' },
      { id: 'tu1', kind: 'read', status: 'done', filePath: 'server/src/api.ts' },
    ]);

    const codexActs: Array<{ kind: string; status: string; filePath?: string }> = [];
    const xOut = new AgentOutput('codex', () => {}, (a) => codexActs.push({ kind: a.kind, status: a.status, filePath: a.filePath }));
    xOut.line(JSON.stringify({ type: 'item.started', item: { id: 'cmd1', type: 'command_execution', command: 'pnpm test' } }));
    xOut.line(JSON.stringify({ type: 'item.completed', item: { id: 'cmd1', type: 'command_execution', command: 'pnpm test', exit_code: 0, aggregated_output: 'pass' } }));
    xOut.line(JSON.stringify({ type: 'item.completed', item: { id: 'fc1', type: 'file_change', status: 'completed', changes: [{ path: 'src/a.ts', kind: 'update' }] } }));
    expect(codexActs).toEqual([
      { kind: 'command', status: 'running', filePath: undefined },
      { kind: 'command', status: 'done', filePath: undefined },
      { kind: 'edit', status: 'done', filePath: 'src/a.ts' },
    ]);

    const cursorActs: Array<{ kind: string; status: string; filePath?: string }> = [];
    const uOut = new AgentOutput('cursor', () => {}, (a) => cursorActs.push({ kind: a.kind, status: a.status, filePath: a.filePath }));
    uOut.line(JSON.stringify({ type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'README.md' } } } }));
    uOut.line(JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'README.md' }, result: { success: { content: 'hi' } } } } }));
    expect(cursorActs).toEqual([
      { kind: 'read', status: 'running', filePath: 'README.md' },
      { kind: 'read', status: 'done', filePath: 'README.md' },
    ]);

    // Cursor streaming thinking deltas followed by empty completed event
    const cursorThink: Array<{ kind: string; status: string; detail?: string }> = [];
    const ctOut = new AgentOutput('cursor', () => {}, (a) => cursorThink.push({ kind: a.kind, status: a.status, detail: a.detail }));
    ctOut.line(JSON.stringify({ type: 'thinking', subtype: 'delta', text: 'Step 1: ' }));
    ctOut.line(JSON.stringify({ type: 'thinking', subtype: 'delta', text: 'check files' }));
    ctOut.line(JSON.stringify({ type: 'thinking', subtype: 'completed' }));
    expect(cursorThink[cursorThink.length - 1]).toEqual({
      kind: 'thinking',
      status: 'done',
      detail: 'Step 1: check files',
    });

    // Claude streaming thinking_delta followed by content_block_stop + assistant snapshot (no duplicate)
    const claudeThink: Array<{ id: string; status: string; detail?: string }> = [];
    const clOut = new AgentOutput('claude', () => {}, (a) => claudeThink.push({ id: a.id, status: a.status, detail: a.detail }));
    clOut.line(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }));
    clOut.line(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } }));
    clOut.line(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me think' } } }));
    clOut.line(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }));
    clOut.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Let me think' }] } }));
    expect(new Set(claudeThink.map((x) => x.id)).size).toBe(1);
    expect(claudeThink[claudeThink.length - 1]).toMatchObject({ status: 'done', detail: 'Let me think' });
  });

  it('folds Cursor effort-suffixed models into clean base models and resolves effort back to CLI model ID', () => {
    const folded = foldCursorModels([
      { id: 'composer-2.5', label: 'Composer 2.5' },
      { id: 'grok-4.7-low', label: 'Grok 4.7 Low' },
      { id: 'grok-4.7-low-fast', label: 'Grok 4.7 Low Fast' },
      { id: 'grok-4.7-medium', label: 'Grok 4.7 Medium' },
      { id: 'grok-4.7-medium-fast', label: 'Grok 4.7 Medium Fast' },
      { id: 'grok-4.7-high', label: 'Grok 4.7 High' },
      { id: 'grok-4.7-high-fast', label: 'Grok 4.7 High Fast' },
      { id: 'grok-4.7-xhigh', label: 'Grok 4.7 Extra High' },
      { id: 'cursor-grok-4.6-medium', label: 'Grok 4.6 Medium' },
    ]);
    expect(folded.map((m) => ({ id: m.id, label: m.label, efforts: m.efforts }))).toEqual([
      { id: 'composer-2.5', label: 'Composer 2.5', efforts: [] },
      { id: 'grok-4.7', label: 'Grok 4.7', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'grok-4.7-fast', label: 'Grok 4.7 Fast', efforts: ['low', 'medium', 'high'] },
      { id: 'cursor-grok-4.6-medium', label: 'Grok 4.6', efforts: [] },
    ]);

    const cmd = providerCommand({
      cwd: 'D:\\repo',
      prompt: 'hi',
      member: { id: 'c1', provider: 'cursor', model: 'grok-4.7', effort: 'xhigh', label: 'Cursor' },
    });
    expect(cmd.args).toEqual(expect.arrayContaining(['--model', 'grok-4.7-xhigh']));

    const cmdFast = providerCommand({
      cwd: 'D:\\repo',
      prompt: 'hi',
      member: { id: 'c2', provider: 'cursor', model: 'grok-4.7-fast', effort: 'low', label: 'Cursor' },
    });
    expect(cmdFast.args).toEqual(expect.arrayContaining(['--model', 'grok-4.7-low-fast']));
  });

  it('builds CLI arguments cleanly for Antigravity (agy) and extended mainstream providers', () => {
    const agyWs = providerCommand({
      cwd: 'D:\\repo',
      prompt: 'Audit this repo',
      permissionMode: 'workspace',
      member: { id: 'a1', provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', label: 'Antigravity' },
    });
    expect(agyWs.args).toEqual(['acp']);

    const agyFull = providerCommand({
      cwd: 'D:\\repo',
      prompt: 'Full access',
      permissionMode: 'full',
      member: { id: 'a2', provider: 'antigravity', model: 'gemini-4-neon', sessionId: 'conv-42', label: 'Antigravity' },
    });
    expect(agyFull.args).toEqual(['acp', '--dangerously-skip-permissions']);

    const geminiCmd = providerCommand({
      cwd: 'D:\\repo',
      prompt: 'Check',
      permissionMode: 'workspace',
      member: { id: 'g1', provider: 'gemini', model: 'gemini-2.5-pro', label: 'Gemini' },
    });
    expect(geminiCmd.args).toEqual(expect.arrayContaining(['--output-format', 'stream-json', '--approval-mode', 'auto_edit', '-m', 'gemini-2.5-pro']));

    const qwenCmd = providerCommand({
      cwd: 'D:\\repo',
      prompt: 'Check',
      permissionMode: 'plan',
      member: { id: 'q1', provider: 'qwen', model: 'qwen3-coder-plus', label: 'Qwen' },
    });
    expect(qwenCmd.args).toEqual(expect.arrayContaining(['--approval-mode', 'plan', '-m', 'qwen3-coder-plus']));

    const droidCmd = providerCommand({
      cwd: 'D:\\repo',
      prompt: 'Check',
      permissionMode: 'full',
      member: { id: 'd1', provider: 'droid', model: 'claude-sonnet-4-6', label: 'Droid' },
    });
    expect(droidCmd.args).toEqual(expect.arrayContaining(['exec', '--output-format', 'stream-json', '--auto', 'high']));
  });

  it('executes a full Agent Client Protocol (ACP) JSON-RPC turn with streaming chunks, tools, and permission policy', async () => {
    const tmp = await mkdtemp(join(directory, '.acp-mock-'));
    const scriptPath = join(tmp, 'mock-acp.mjs');
    await writeFile(scriptPath, `
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      let pendingPromptId = null;
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: 'acp-sess-99' } });
        } else if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
          send({ id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          pendingPromptId = msg.id;
          send({ method: 'session/update', params: { sessionId: 'acp-sess-99', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning edit...' } } } });
          send({ method: 'session/update', params: { sessionId: 'acp-sess-99', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Edit app.ts', kind: 'edit', status: 'in_progress', locations: [{ path: 'src/app.ts' }] } } });
          send({ id: 900, method: 'session/request_permission', params: { sessionId: 'acp-sess-99', toolCall: { toolCallId: 'tc-1', kind: 'edit', locations: [{ path: 'src/app.ts' }] }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
        } else if (msg.id === 900) {
          const picked = msg.result?.outcome?.optionId ?? 'none';
          send({ method: 'session/update', params: { sessionId: 'acp-sess-99', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } } });
          send({ method: 'session/update', params: { sessionId: 'acp-sess-99', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Permission=' + picked } } } });
          send({ id: pendingPromptId, result: { stopReason: 'end_turn' } });
        }
      });
    `);
    try {
      const deltas: string[] = [];
      const activities: Array<{ kind: string; status: string; filePath?: string }> = [];
      const res = await runAcpTurn(process.execPath, [scriptPath], {
        cwd: tmp,
        prompt: 'Refactor',
        permissionMode: 'workspace',
        member: { id: 'k1', provider: 'kimi', model: 'kimi-k2.5', label: 'Kimi' },
        signal: new AbortController().signal,
        onDelta: (d) => deltas.push(d),
        onActivity: (a) => activities.push({ kind: a.kind, status: a.status, filePath: a.filePath }),
      });
      expect(res.sessionId).toBe('acp-sess-99');
      expect(deltas.join('')).toBe('Permission=allow');
      expect(activities).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'thinking', status: 'done' }),
        expect.objectContaining({ kind: 'edit', status: 'done', filePath: 'src/app.ts' }),
      ]));

      // In plan mode, mutating 'edit' permission must be rejected
      const planDeltas: string[] = [];
      await runAcpTurn(process.execPath, [scriptPath], {
        cwd: tmp,
        prompt: 'Plan only',
        permissionMode: 'plan',
        member: { id: 'k2', provider: 'kimi', model: 'kimi-k2.5', label: 'Kimi' },
        signal: new AbortController().signal,
        onDelta: (d) => planDeltas.push(d),
      });
      expect(planDeltas.join('')).toBe('Permission=deny');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('streams DeepSeek R1 reasoning_content, executes workspace read_file tools, and preserves session history', async () => {
    const tmp = await mkdtemp(join(directory, '.deepseek-mock-'));
    await writeFile(join(tmp, 'hello.txt'), 'secret-workspace-content');
    let reqCount = 0;
    const mockApi = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        reqCount += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (delta: Record<string, unknown>) =>
          res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
        if (reqCount === 1) {
          send({ reasoning_content: 'Let me inspect hello.txt first.' });
          send({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"hello.txt"}' } }] });
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
          const toolMsg = parsed.messages.find((m) => m.role === 'tool')?.content ?? '';
          send({ content: `Read back: ${toolMsg}` });
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });
    });
    mockApi.listen(0, '127.0.0.1');
    await once(mockApi, 'listening');
    const port = (mockApi.address() as { port: number }).port;
    try {
      const deltas: string[] = [];
      const activities: Array<{ kind: string; status: string; filePath?: string }> = [];
      const res = await runDeepSeekTurn(
        {
          cwd: tmp,
          prompt: 'Read hello.txt',
          permissionMode: 'plan',
          member: { id: 'ds1', provider: 'deepseek', model: 'deepseek-reasoner', label: 'DeepSeek' },
          signal: new AbortController().signal,
          onDelta: (d) => deltas.push(d),
          onActivity: (a) => activities.push({ kind: a.kind, status: a.status, filePath: a.filePath }),
        },
        { apiKey: 'sk-test-key', baseUrl: `http://127.0.0.1:${port}` },
      );
      expect(res.sessionId).toMatch(/^ds-/);
      expect(deltas.join('')).toBe('Read back: secret-workspace-content');
      expect(activities).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'thinking', status: 'done' }),
        expect.objectContaining({ kind: 'read', status: 'done', filePath: 'hello.txt' }),
      ]));
    } finally {
      mockApi.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
