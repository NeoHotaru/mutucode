import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMember, CanvasDocument, CanvasNodeData, ServerWsEvent } from '../../shared/types';
import { saveCanvasAttachment } from '../../server/src/attachments';
import { DagEngine, parseDelegations } from '../../server/src/dagEngine';
import { defaultSettings } from '../../server/src/settings';
import { execFileAsync } from '../../server/src/drivers/process';
import type { AgentDriver, AgentRunRequest, AgentRunResult } from '../../server/src/drivers';
import { CanvasStore } from '../../server/src/store';

const directory = fileURLToPath(new URL('.', import.meta.url));
const member = (id = 'm-1', provider: AgentMember['provider'] = 'claude'): AgentMember => ({
  id, provider, model: `${provider}-model`, label: `Speaker ${id}`,
});

class ControlledDriver implements AgentDriver {
  calls: Array<AgentRunRequest & { finish: (output: string, extra?: Partial<AgentRunResult>) => void; fail: (error: Error) => void }> = [];
  aborts: string[] = [];

  run(request: AgentRunRequest): Promise<AgentRunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.aborts.push(request.member.id);
        reject(request.signal.reason);
      };
      request.signal.addEventListener('abort', abort, { once: true });
      this.calls.push({
        ...request,
        finish: (output, extra) => {
          request.signal.removeEventListener('abort', abort);
          request.onDelta(output);
          resolve({ sessionId: `session-${request.member.id}`, ...extra });
        },
        fail: (error) => {
          request.signal.removeEventListener('abort', abort);
          reject(error);
        },
      });
    });
  }
}

describe('DagEngine', () => {
  let dir: string;
  let driver: ControlledDriver;
  let events: ServerWsEvent[];
  let engine: DagEngine;
  let canvas: CanvasDocument;

  beforeEach(async () => {
    dir = await mkdtemp(join(directory, '.dag-'));
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(dir));
    driver = new ControlledDriver();
    const store = new CanvasStore(dir);
    events = [];
    engine = new DagEngine(store, driver, (event) => events.push(structuredClone(event)));
    canvas = store.create({ name: 'DAG', workspaceDir: dir });
  });

  afterEach(async () => {
    try {
      await engine.close();
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  const add = (title: string, members = [member()], useWorktree = false) => engine.addNode(canvas, {
    position: { x: 0, y: 0 }, title, prompt: `Run ${title}`, members, useWorktree,
  });
  const calls = (count: number) => vi.waitFor(() => expect(driver.calls).toHaveLength(count), { timeout: 8_000 });

  it('holds higher privilege and cross-workspace handoffs until the target is run directly', async () => {
    const source = add('Plan');
    const elevated = add('Edit');
    const remote = add('Other project');
    const full = add('Full access');
    engine.updateNode(canvas, source, { permissionMode: 'plan' });
    engine.updateNode(canvas, full, { permissionMode: 'full' });
    engine.updateNode(canvas, remote, { permissionMode: 'plan', cwd: dirname(dir) });
    for (const target of [elevated, remote, full]) engine.addEdge(canvas, source.id, target.id);
    engine.runCanvas(canvas);
    await calls(1);
    driver.calls[0].finish('Draft for review');
    await vi.waitFor(() => expect([elevated.status, remote.status, full.status]).toEqual(['stopped', 'stopped', 'stopped']));
    expect(driver.calls).toHaveLength(1);
    expect(elevated.errorMessage).toContain('run this node directly');
    engine.approveNode(canvas, source);
    expect(driver.calls).toHaveLength(1);
    engine.runNode(canvas, elevated);
    await calls(2);
    expect(driver.calls[1].prompt).toContain('Draft for review');
  });

  it('keeps lower-privilege model rework requests for user review', async () => {
    const editor = add('Editor');
    const reviewer = add('Reviewer');
    engine.updateNode(canvas, reviewer, { permissionMode: 'plan' });
    engine.addEdge(canvas, editor.id, reviewer.id);
    engine.runNode(canvas, editor);
    await calls(1);
    driver.calls[0].finish('Draft');
    await calls(2);
    driver.calls[1].finish('<rework to="Editor">Revise the draft.</rework>');
    await vi.waitFor(() => expect(reviewer.status).toBe('done'));
    expect(reviewer.reworkRequest?.targetParentId).toBe(editor.id);
    expect(driver.calls).toHaveLength(2);
    engine.reworkNode(canvas, reviewer);
    await calls(3);
    expect(driver.calls[2].prompt).toContain('Revise the draft.');
  });

  it('rejects cycles, duplicate edges and self-loops', () => {
    const [a, b, c] = ['A', 'B', 'C'].map((title) => add(title));
    engine.addEdge(canvas, a.id, b.id);
    engine.addEdge(canvas, b.id, c.id);
    expect(() => engine.addEdge(canvas, c.id, a.id)).toThrow(/cycle/i);
    expect(() => engine.addEdge(canvas, a.id, b.id)).toThrow(/already exists/);
    expect(() => engine.addEdge(canvas, a.id, a.id)).toThrow(/itself/);
    expect(canvas.edges).toHaveLength(2);
  });

  it('runs configured roots in parallel and skips blank or unconfigured nodes', async () => {
    const [a, b] = ['A', 'B'].map((title) => add(title));
    const blank = engine.addNode(canvas, { position: { x: 0, y: 0 } });
    const unconfigured = add('No prompt');
    engine.updateNode(canvas, unconfigured, { prompt: ' ' });
    expect(engine.runCanvas(canvas)).toEqual({ startedNodeIds: [a.id, b.id], waitingNodeIds: [] });
    await calls(2);
    expect([a.status, b.status, blank.status, unconfigured.status]).toEqual(['running', 'running', 'idle', 'idle']);
    driver.calls.forEach((request) => request.finish(request.prompt));
    await vi.waitFor(() => expect([a.status, b.status]).toEqual(['done', 'done']));
  });

  it('hands A output to B and pulses the connecting edge', async () => {
    const a = add('A');
    const b = add('B');
    const edge = engine.addEdge(canvas, a.id, b.id);
    expect(engine.runCanvas(canvas)).toEqual({ startedNodeIds: [a.id], waitingNodeIds: [b.id] });
    await calls(1);
    driver.calls[0].finish('A final report');
    await calls(2);
    expect(driver.calls[1].prompt).toContain('Run B\n\n<upstream_context>');
    expect(driver.calls[1].prompt).toContain('<title>A</title>');
    expect(driver.calls[1].prompt).toContain('<model>claude-model</model>');
    expect(driver.calls[1].prompt).toContain('A final report');
    await vi.waitFor(() => expect(events.filter((event) => event.type === 'edge:active')).toEqual([
      { type: 'edge:active', canvasId: canvas.id, edgeId: edge.id, active: true },
      { type: 'edge:active', canvasId: canvas.id, edgeId: edge.id, active: false },
    ]), { timeout: 4_000 });
  });

  it('fans out from a manually run node into two parallel children', async () => {
    const [a, b, c] = ['A', 'B', 'C'].map((title) => add(title));
    engine.addEdge(canvas, a.id, b.id);
    engine.addEdge(canvas, a.id, c.id);
    engine.runNode(canvas, a);
    await calls(1);
    driver.calls[0].finish('shared result');
    await calls(3);
    expect([b.status, c.status]).toEqual(['running', 'running']);
    expect(driver.calls.slice(1).every(({ prompt }) => prompt.includes('shared result'))).toBe(true);
  });

  it('waits for every parent and uses fresh inputs when the canvas runs again', async () => {
    const [a, b, c] = ['A', 'B', 'C'].map((title) => add(title));
    engine.addEdge(canvas, a.id, c.id);
    engine.addEdge(canvas, b.id, c.id);
    for (const generation of [1, 2]) {
      const offset = (generation - 1) * 3;
      expect(engine.runCanvas(canvas)).toEqual({ startedNodeIds: [a.id, b.id], waitingNodeIds: [c.id] });
      await calls(offset + 2);
      driver.calls[offset].finish(`A output ${generation}`);
      await vi.waitFor(() => expect(a.status).toBe('done'));
      expect(c.status).toBe('waiting');
      expect(driver.calls).toHaveLength(offset + 2);
      driver.calls[offset + 1].finish(`B output ${generation}`);
      await calls(offset + 3);
      expect(driver.calls[offset + 2].prompt).toContain(`A output ${generation}`);
      expect(driver.calls[offset + 2].prompt).toContain(`B output ${generation}`);
      driver.calls[offset + 2].finish('combined');
      await vi.waitFor(() => expect(c.status).toBe('done'));
    }
  });

  it('merges members, stops the source and rewires edges without duplicates', async () => {
    const [a, source, target, b, c] = ['A', 'Source', 'Target', 'B', 'C'].map((title) => add(title));
    engine.addEdge(canvas, a.id, source.id);
    const kept = engine.addEdge(canvas, a.id, target.id);
    engine.addEdge(canvas, source.id, target.id);
    engine.addEdge(canvas, source.id, b.id);
    engine.addEdge(canvas, target.id, c.id);
    engine.runNode(canvas, source);
    await calls(1);
    const node = await engine.mergeNodes(canvas, { sourceNodeId: source.id, targetNodeId: target.id });
    expect(driver.aborts).toEqual(['m-1']);
    expect(canvas.nodes).not.toContain(source);
    expect(node.kind).toBe('council');
    expect(new Set(node.members.map(({ id }) => id)).size).toBe(2);
    expect(node.prompt).toContain('Run Source');
    expect(node.prompt).toContain('Run Target');
    expect(canvas.edges).toContainEqual(kept);
    expect(canvas.edges.map(({ source, target }) => [source, target])).toEqual(expect.arrayContaining([
      [a.id, target.id], [target.id, b.id], [target.id, c.id],
    ]));
    expect(canvas.edges).toHaveLength(3);
  });

  it('rejects a merge whose rewiring would introduce a cycle', async () => {
    const [a, b, c] = ['A', 'B', 'C'].map((title) => add(title));
    engine.addEdge(canvas, a.id, b.id);
    engine.addEdge(canvas, b.id, c.id);
    await expect(engine.mergeNodes(canvas, { sourceNodeId: a.id, targetNodeId: c.id })).rejects.toThrow(/cycle/);
    expect(canvas.nodes).toHaveLength(3);
    expect(canvas.edges).toHaveLength(2);
  });

  it('runs a two-round council debate and targets an interactive follow-up', async () => {
    const council = add('Council', [member('solver'), member('critic', 'codex')]);
    engine.runNode(canvas, council);
    await calls(1);
    expect(driver.calls[0].prompt).toContain('Propose an initial solution');
    driver.calls[0].finish('initial answer');
    await calls(2);
    expect(driver.calls[1].prompt).toContain('initial answer');
    driver.calls[1].finish('first critique');
    await calls(3);
    expect(driver.calls[2].prompt).toContain('Synthesize');
    expect(driver.calls[2].prompt).toContain('first critique');
    expect(driver.calls[2].member.sessionId).toBe('session-solver');
    driver.calls[2].finish('refined answer');
    await calls(4);
    expect(driver.calls[3].prompt).toContain('Close with a self-contained synthesis');
    driver.calls[3].finish('final consensus');
    await vi.waitFor(() => expect(council.status).toBe('done'));
    expect(council.lastOutput).toContain('refined answer');
    expect(council.lastOutput).toContain('final consensus');
    expect(council.messages.map(({ memberId, provider, model, senderLabel, round, streaming }) =>
      [memberId, provider, model, senderLabel, round, streaming])).toEqual([
      ['solver', 'claude', 'claude-model', 'Speaker solver', 1, false],
      ['critic', 'codex', 'codex-model', 'Speaker critic', 1, false],
      ['solver', 'claude', 'claude-model', 'Speaker solver', 2, false],
      ['critic', 'codex', 'codex-model', 'Speaker critic', 2, false],
    ]);

    engine.chat(canvas, council, { message: 'Reconsider the premise', targetMemberId: 'critic' });
    await calls(5);
    expect(driver.calls[4].member.sessionId).toBe('session-critic');
    expect(driver.calls[4].prompt).toContain('Reconsider the premise');
    // Warm resumed targeted follow-up skips duplicating prior history while coldPrompt retains it for fallback
    expect(driver.calls[4].prompt).not.toContain('final consensus');
    expect(driver.calls[4].coldPrompt).toContain('final consensus');
    driver.calls[4].finish('updated critique');
    await vi.waitFor(() => expect(council.status).toBe('done'));
    expect(driver.calls).toHaveLength(5);
    expect(council.messages.at(-2)).toMatchObject({ role: 'user', content: 'Reconsider the premise' });
  });

  it('relays a broadcast follow-up sequentially across members', async () => {
    const council = add('Council', [member('writer'), member('reviewer', 'opencode')]);
    engine.updateNode(canvas, council, { councilMode: 'relay' });
    engine.chat(canvas, council, { message: 'Prepare a handoff' });
    await calls(1);
    expect(driver.calls[0].prompt).toContain('Council relay');
    driver.calls[0].finish('writer handoff');
    await calls(2);
    expect(driver.calls[1].prompt).toContain('writer handoff');
    driver.calls[1].finish('reviewer handoff');
    await vi.waitFor(() => expect(council.status).toBe('done'));
    expect(council.lastOutput).toContain('reviewer handoff');
  });

  it('aborts a running node before deleting it and its connected edges', async () => {
    const [a, b] = ['A', 'B'].map((title) => add(title));
    engine.addEdge(canvas, a.id, b.id);
    engine.runCanvas(canvas);
    await calls(1);
    const deleted = engine.deleteNode(canvas, a);
    expect(driver.calls[0].signal.aborted).toBe(true);
    expect(canvas.nodes).toContain(a);
    await deleted;
    expect(canvas.nodes).toEqual([b]);
    expect(canvas.edges).toEqual([]);
    driver.calls[0].onDelta('late output');
    expect(a.lastOutput).toBe('');
    expect(driver.calls).toHaveLength(1);
  });

  it('reactivates a downstream branch when its parent is run after a canvas stop', async () => {
    const [a, b] = ['A', 'B'].map((title) => add(title));
    engine.addEdge(canvas, a.id, b.id);
    engine.runCanvas(canvas);
    await calls(1);
    await engine.stopCanvas(canvas);
    expect(b.status).toBe('stopped');
    engine.runNode(canvas, a);
    await calls(2);
    driver.calls[1].finish('fresh output');
    await calls(3);
    expect(driver.calls[2].prompt).toContain('fresh output');
  });

  it('uses the configured directory when worktree isolation is requested outside Git', async () => {
    const a = add('Non-Git directory', [member()], true);
    engine.runNode(canvas, a);
    await calls(1);
    expect(driver.calls[0].cwd).toBe(dir);
    expect(a.worktreePath).toBeUndefined();
    driver.calls[0].finish('success');
    await vi.waitFor(() => expect(a.status).toBe('done'));
  });

  it('creates, reuses and removes a Git worktree and passes status to downstream nodes', async () => {
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: dir, windowsHide: true });
    await git('init', '-q');
    await git('-c', 'user.name=NodeMesh Test', '-c', 'user.email=nodemesh@example.invalid', 'commit', '-qm', 'Initial', '--allow-empty');
    const a = add('Isolated', [member()], true);
    const b = add('Downstream');
    engine.addEdge(canvas, a.id, b.id);
    engine.runNode(canvas, a);
    await calls(1);
    const worktree = join(dir, '.nodemesh-worktrees', a.id);
    expect(driver.calls[0].cwd).toBe(worktree);
    expect(a.worktreeBranch).toBe(`nodemesh/${a.id}`);
    await writeFile(join(worktree, 'new-output.txt'), 'test');
    driver.calls[0].finish('generated file');
    await calls(2);
    expect(driver.calls[1].prompt).toContain('<git_status>\n?? new-output.txt');
    driver.calls[1].finish('read summary');
    await vi.waitFor(() => expect(b.status).toBe('done'));
    engine.runNode(canvas, a);
    await calls(3);
    expect(driver.calls[2].cwd).toBe(worktree);
    await engine.deleteNode(canvas, a);
    const { stdout } = await git('worktree', 'list', '--porcelain');
    expect(stdout).not.toContain(a.id);
  }, 25_000);

  it('removes a custom worktree branch prefix when deleteNode cleans up after a run', async () => {
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: dir, windowsHide: true });
    await git('init', '-q');
    await git('-c', 'user.name=NodeMesh Test', '-c', 'user.email=nodemesh@example.invalid', 'commit', '-qm', 'Initial', '--allow-empty');
    const marker = join(dir, 'keep-main.txt');
    await writeFile(marker, 'main workspace');

    const customEngine = new DagEngine(engine.store, driver, (event) => events.push(event), () => ({
      ...defaultSettings(dir),
      worktreeBranchPrefix: 'review/',
    }));
    const customCanvas = engine.store.create({ name: 'Review prefix', workspaceDir: dir });
    const isolated = customEngine.addNode(customCanvas, {
      position: { x: 0, y: 0 },
      title: 'Isolated review',
      prompt: 'Run review',
      members: [member()],
      useWorktree: true,
    });
    const downstream = customEngine.addNode(customCanvas, {
      position: { x: 240, y: 0 },
      title: 'Downstream',
      prompt: 'Run downstream',
      members: [member('m-2')],
    });
    customEngine.addEdge(customCanvas, isolated.id, downstream.id);

    customEngine.runNode(customCanvas, isolated);
    await calls(1);
    const worktree = join(dir, '.nodemesh-worktrees', isolated.id);
    expect(driver.calls[0].cwd).toBe(worktree);
    expect(isolated.worktreeBranch).toBe(`review/${isolated.id}`);
    driver.calls[0].finish('done in review worktree');
    await vi.waitFor(() => expect(isolated.status).toBe('done'));

    await customEngine.deleteNode(customCanvas, isolated);
    expect(customCanvas.nodes.map(({ id }) => id)).toEqual([downstream.id]);
    expect(customCanvas.edges).toEqual([]);
    await expect(access(worktree)).rejects.toThrow();
    const { stdout } = await git('worktree', 'list', '--porcelain');
    expect(stdout).not.toContain(isolated.id);
    expect(await readFile(marker, 'utf8')).toBe('main workspace');
    await customEngine.close();
  }, 25_000);

  it('queues runNode into waiting when an upstream parent is currently running and auto-starts on handoff', async () => {
    const [a, b] = ['Parent', 'Child'].map((title) => add(title));
    engine.addEdge(canvas, a.id, b.id);
    engine.runNode(canvas, a);
    await calls(1);
    engine.runNode(canvas, b);
    expect(b.status).toBe('waiting');
    expect(driver.calls).toHaveLength(1);
    driver.calls[0].finish('parent conclusion');
    await calls(2);
    expect(b.status).toBe('running');
    expect(driver.calls[1].prompt).toContain('parent conclusion');
    driver.calls[1].finish('child done');
    await vi.waitFor(() => expect(b.status).toBe('done'));
  });

  it('deduplicates unchanged upstream context on warm follow-up chat and re-injects when upstream changes', async () => {
    const [a, b] = ['Source', 'Reviewer'].map((title) => add(title));
    engine.addEdge(canvas, a.id, b.id);
    engine.runNode(canvas, a);
    await calls(1);
    driver.calls[0].finish('upstream architecture decision');
    await calls(2);
    expect(driver.calls[1].prompt).toContain('<upstream_context>');
    expect(driver.calls[1].prompt).toContain('upstream architecture decision');
    driver.calls[1].finish('initial review');
    await vi.waitFor(() => expect(b.status).toBe('done'));

    // Warm follow-up with unchanged upstream: omits redundant <upstream_context> from delta prompt, keeps it in coldPrompt
    engine.chat(canvas, b, { message: 'Did you see upstream?' });
    await calls(3);
    expect(driver.calls[2].prompt).not.toContain('<upstream_context>');
    expect(driver.calls[2].coldPrompt).toContain('<upstream_context>');
    expect(driver.calls[2].coldPrompt).toContain('upstream architecture decision');
    driver.calls[2].finish('Yes I already have it in session');
    await vi.waitFor(() => expect(b.status).toBe('done'));

    // Upstream updates manually -> next follow-up detects hash change, re-injects <upstream_context>, and records activity
    a.lastOutput = 'revised upstream architecture v2';
    a.handoffOutput = 'revised upstream architecture v2';
    engine.chat(canvas, b, { message: 'Check the revised upstream' });
    await calls(4);
    expect(driver.calls[3].prompt).toContain('<upstream_context>');
    expect(driver.calls[3].prompt).toContain('revised upstream architecture v2');
    driver.calls[3].finish('Reviewed v2');
    await vi.waitFor(() => expect(b.status).toBe('done'));
    const lastAssistant = b.messages.at(-1);
    expect(lastAssistant?.activities?.[0]?.title).toContain('Upstream context: Source');
  });

  it('ends a multi-round debate early when all reviewers confirm [CONSENSUS] and strips the tag', async () => {
    const council = add('Debate', [member('proposer'), member('reviewer', 'codex')]);
    engine.updateNode(canvas, council, { councilMode: 'debate', councilRounds: 4 });
    engine.runNode(canvas, council);
    await calls(1);
    driver.calls[0].finish('Proposed clean design');
    await calls(2);
    expect(driver.calls[1].prompt).toContain('[CONSENSUS]');
    driver.calls[1].finish('Looks solid, fully aligned.\n\n[CONSENSUS]');
    await vi.waitFor(() => expect(council.status).toBe('done'));
    // Should stop after round 1 (2 calls) instead of running all 4 rounds (8 calls)
    expect(driver.calls).toHaveLength(2);
    expect(council.messages.at(-1)?.content).toBe('Looks solid, fully aligned.');
    expect(council.lastOutput).not.toContain('[CONSENSUS]');
  });

  it('injects global customInstructions into node runs when configured in settings', async () => {
    const customEngine = new DagEngine(engine.store, driver, (event) => events.push(event), () => ({
      defaultWorkspaceDir: dir,
      recentWorkspaces: [dir],
      autoNameCanvasFromDir: true,
      notificationsEnabled: true,
      browserNotifications: false,
      notificationSound: false,
      confirmDeleteRunning: true,
      confirmDeleteCanvas: true,
      confirmRevertFile: true,
      appIcon: 'noir',
      colorTheme: 'zinc',
      contrast: 100,
      fontSize: 13,
      chatWidth: 'comfortable',
      canvasBackground: 'dots',
      showMiniMap: true,
      cardPreviewLines: 2,
      edgeAnimation: true,
      sendShortcut: 'enter',
      autoFocusComposer: true,
      autoTitleNodes: true,
      thinkingDisplay: 'streaming',
      autoScrollOnStream: true,
      showTimestamps: true,
      codeWordWrap: false,
      activityFoldThreshold: 2,
      showUpstreamActivity: true,
      defaultProvider: 'claude',
      defaultModel: 'claude-sonnet-5-5',
      defaultEffort: 'high',
      defaultPermissionMode: 'workspace',
      defaultUseWorktree: false,
      customInstructions: 'Always reply in concise Chinese.',
      defaultCouncilMode: 'debate',
      defaultCouncilRounds: 2,
      debateEarlyConsensus: true,
      autoCascadeDownstream: false,
      maxReworkRounds: 2,
      upstreamMaxChars: 12000,
      injectUpstreamGitStatus: true,
      nodeTimeoutMinutes: 0,
      preferredEditor: 'auto',
      worktreeBranchPrefix: 'nodemesh/',
      autoRefreshDiff: true,
      browserDefaultUrl: '',
      browserDefaultViewport: 'desktop',
      browserAutoDetectPorts: true,
    }));
    const n = customEngine.addNode(canvas, {
      position: { x: 0, y: 0 },
      title: 'CustomRule',
      members: [member('m1')],
      prompt: 'Audit server',
    });
    customEngine.runNode(canvas, n);
    await calls(1);
    expect(driver.calls[0].prompt).toContain('<custom_instructions>\nAlways reply in concise Chinese.\n</custom_instructions>');
    driver.calls[0].finish('完成');
    await vi.waitFor(() => expect(n.status).toBe('done'));
    await customEngine.close();
  });

  it('enters standby awaiting user approval in manual gate mode, lets user revise via chat, and advances on approveNode', async () => {
    engine.updateCanvas(canvas, { autoCascade: false });
    const [arch, fe, be] = ['Architect', 'Frontend', 'Backend'].map((title) => add(title));
    engine.addEdge(canvas, arch.id, fe.id);
    engine.addEdge(canvas, arch.id, be.id);

    // Start Architect -> finishes in standby awaiting approval, NOTHING downstream starts yet
    engine.runNode(canvas, arch);
    await calls(1);
    driver.calls[0].finish('initial draft spec');
    await vi.waitFor(() => expect(arch.status).toBe('done'));
    expect(arch.awaitingApproval).toBe(true);
    expect(fe.status).toBe('idle');
    expect(be.status).toBe('idle');
    expect(driver.calls).toHaveLength(1);

    // User disagrees and sends revision feedback directly in Architect's input box
    engine.chat(canvas, arch, { message: 'Please also add rate limiting' });
    await calls(2);
    expect(arch.awaitingApproval).toBeUndefined();
    driver.calls[1].finish('revised spec with rate limiting');
    await vi.waitFor(() => expect(arch.status).toBe('done'));
    expect(arch.awaitingApproval).toBe(true);
    expect(fe.status).toBe('idle');

    // User approves advancing to next nodes -> both Frontend & Backend launch with revised spec
    const { startedNodeIds } = engine.approveNode(canvas, arch);
    expect(startedNodeIds).toEqual([fe.id, be.id]);
    expect(arch.awaitingApproval).toBeUndefined();
    await calls(4);
    expect(driver.calls[2].prompt).toContain('revised spec with rate limiting');
    expect(driver.calls[3].prompt).toContain('revised spec with rate limiting');
    driver.calls[2].finish('frontend done');
    driver.calls[3].finish('backend done');
    await vi.waitFor(() => expect([fe.status, be.status]).toEqual(['done', 'done']));
  });

  it('auto-summarizes untitled canvas names from the first task prompt while preserving custom names', async () => {
    engine.updateCanvas(canvas, { name: '未命名画布 2' });
    const n = engine.addNode(canvas, {
      position: { x: 0, y: 0 },
      title: 'Task',
      members: [member('m1')],
      prompt: '请你帮我重构用户登录鉴权模块并补齐单元测试。',
    });
    engine.runNode(canvas, n);
    await calls(1);
    expect(canvas.name).toBe('重构用户登录鉴权模块并补齐单元测试');
    driver.calls[0].finish('done');
    await vi.waitFor(() => expect(n.status).toBe('done'));

    // Custom user-renamed canvas must NOT be overwritten on subsequent runs
    engine.updateCanvas(canvas, { name: '我的自定义画布' });
    engine.chat(canvas, n, { message: '顺便再优化一下缓存策略' });
    await calls(2);
    expect(canvas.name).toBe('我的自定义画布');
    driver.calls[1].finish('ok');
    await vi.waitFor(() => expect(n.status).toBe('done'));

    // Folder-basename default canvas name (e.g. "codex-work") & provider-list node title MUST auto-summarize!
    const dirName = dir.split(/[\\/]/).filter(Boolean).pop()!;
    engine.updateCanvas(canvas, { name: dirName });
    const debate = engine.addNode(canvas, {
      position: { x: 0, y: 0 },
      title: 'Codex + Antigravity + Claude Code + DeepSeek',
      members: [member('d1', 'codex'), member('d2', 'claude')],
      prompt: '你们讨论一下：批判是否一定带有傲慢？',
    });
    engine.runNode(canvas, debate);
    await calls(3);
    expect(canvas.name).toBe('批判是否一定带有傲慢');
    expect(debate.title).toBe('批判是否一定带有傲慢');
    driver.calls[2].finish('debate done');
    await calls(4);
    driver.calls[3].finish('debate review done [CONSENSUS]');
    await vi.waitFor(() => expect(debate.status).toBe('done'));
  });

  it('delegates distinct tailored tasks from 1 lead node to N downstream nodes via <delegate to="..."> blocks', async () => {
    engine.updateCanvas(canvas, { autoCascade: false });
    const lead = add('架构规划');
    // Downstream N1/N2/N3 have models and role titles, with EMPTY manual prompts
    const n1 = engine.addNode(canvas, { position: { x: 200, y: 0 }, title: '修改代码', members: [member('c1', 'claude')], prompt: '' });
    const n2 = engine.addNode(canvas, { position: { x: 200, y: 120 }, title: '安全审查', members: [member('c2', 'codex')], prompt: '' });
    const n3 = engine.addNode(canvas, { position: { x: 200, y: 240 }, title: '运行测试', members: [member('c3', 'cursor')], prompt: '' });
    engine.addEdge(canvas, lead.id, n1.id);
    engine.addEdge(canvas, lead.id, n2.id);
    engine.addEdge(canvas, lead.id, n3.id);

    engine.runNode(canvas, lead);
    await calls(1);
    // Lead automatically receives the downstream topology guide
    expect(driver.calls[0].prompt).toContain('<downstream_nodes>');
    expect(driver.calls[0].prompt).toContain('title="修改代码"');
    expect(driver.calls[0].prompt).toContain('title="安全审查"');
    expect(driver.calls[0].prompt).toContain('title="运行测试"');

    driver.calls[0].finish([
      '整体方案已敲定：拆分登录服务并强化令牌校验。',
      '<delegate to="修改代码">实现 auth.ts 中的 JWT 刷新逻辑。</delegate>',
      '<delegate to="安全审查">审计 auth.ts 的重放攻击与 CSRF 防护。</delegate>',
      '<delegate to="运行测试">运行 pnpm test 并补充过期令牌单测。</delegate>',
    ].join('\n\n'));
    await vi.waitFor(() => expect(lead.status).toBe('done'));

    expect(lead.delegatedTasks).toEqual({
      [n1.id]: '实现 auth.ts 中的 JWT 刷新逻辑。',
      [n2.id]: '审计 auth.ts 的重放攻击与 CSRF 防护。',
      [n3.id]: '运行 pnpm test 并补充过期令牌单测。',
    });

    // Launching N1/N2/N3 works even though their manual prompts were empty, and each gets ONLY its own delegated task
    const { startedNodeIds } = engine.runCanvas(canvas, [n1.id, n2.id, n3.id]);
    expect(startedNodeIds).toEqual([n1.id, n2.id, n3.id]);
    await calls(4);

    const byMember = new Map(driver.calls.slice(1).map((c) => [c.member.id, c.prompt]));
    expect(byMember.get('c1')).toContain('<delegated_task from="架构规划"');
    expect(byMember.get('c1')).toContain('实现 auth.ts 中的 JWT 刷新逻辑');
    expect(byMember.get('c1')).not.toContain('审计 auth.ts 的重放攻击');

    expect(byMember.get('c2')).toContain('审计 auth.ts 的重放攻击与 CSRF 防护');
    expect(byMember.get('c2')).not.toContain('运行 pnpm test');

    expect(byMember.get('c3')).toContain('运行 pnpm test 并补充过期令牌单测');
    expect(byMember.get('c3')).not.toContain('实现 auth.ts 中的 JWT 刷新逻辑');

    driver.calls[1].finish('code done');
    driver.calls[2].finish('sec done');
    driver.calls[3].finish('test done');
    await vi.waitFor(() => expect([n1.status, n2.status, n3.status]).toEqual(['done', 'done', 'done']));
  });

  it('parseDelegations ignores blank-title children for fuzzy targets and unrelated delegate names', () => {
    const blank = { id: 'blank-1', title: '' } as CanvasNodeData;
    const smellReview = { id: 'smell-1', title: '代码异味审查' } as CanvasNodeData;
    const children = [blank, smellReview];
    const tailored = parseDelegations(
      '<delegate to="代码异味">只审查命名与重复逻辑。</delegate>',
      children,
    );
    expect(tailored).toEqual({ 'smell-1': '只审查命名与重复逻辑。' });
    expect(tailored?.['blank-1']).toBeUndefined();

    expect(parseDelegations('<delegate to="无关任务">不应路由到任何人。</delegate>', children)).toBeUndefined();
  });

  it('allows a +N downstream node to bounce work back to its upstream parent via <rework> without re-running already-done siblings', async () => {
    engine.updateCanvas(canvas, { autoCascade: true });
    const lead = add('架构讨论');
    const codeNode = add('修改代码', [member('m-code', 'claude')]);
    const secNode = add('安全审查', [member('m-sec', 'codex')]);
    engine.addEdge(canvas, lead.id, codeNode.id);
    engine.addEdge(canvas, lead.id, secNode.id);

    engine.runNode(canvas, lead);
    await calls(1);
    driver.calls[0].finish('初步方案（缺少 CSRF 防护说明）');
    await calls(3);

    // Code node finishes normally; Security node rejects and triggers <rework> back to lead!
    const codeCall = driver.calls.find((c) => c.member.id === 'm-code')!;
    const secCall = driver.calls.find((c) => c.member.id === 'm-sec')!;
    codeCall.finish('代码修改完成');
    await vi.waitFor(() => expect(codeNode.status).toBe('done'));
    secCall.finish('无法完成安全审查。\n\n<rework to="架构讨论">未明确 Cookie SameSite 与 CSRF Token 校验策略，请重新讨论。</rework>');

    // Lead should automatically receive the rework request; Security goes to waiting; already-done Code stays done!
    await calls(4);
    expect(driver.calls[3].prompt).toContain('未明确 Cookie SameSite 与 CSRF Token 校验策略');
    expect(secNode.status).toBe('waiting');
    expect(codeNode.status).toBe('done');

    // Lead finishes rework -> ONLY Security re-runs (Code is NOT needlessly re-run!)
    driver.calls[3].finish('补充决议：启用 SameSite=Lax + Double Submit CSRF。\n<delegate to="安全审查">按新 CSRF 方案完成审计。</delegate>');
    await calls(5);
    expect(driver.calls[4].member.id).toBe('m-sec');
    expect(driver.calls[4].prompt).toContain('按新 CSRF 方案完成审计');
    driver.calls[4].finish('安全审查通过');
    await vi.waitFor(() => expect(secNode.status).toBe('done'));
    expect(driver.calls).toHaveLength(5);
  });

  it('handles 1+N+1 diamond with manual approval gate: holds join node until EVERY parent is approved and supports approveAll', async () => {
    engine.updateCanvas(canvas, { autoCascade: false });
    const a = add('Lead', [member('m-a')]);
    const b1 = add('Worker 1', [member('m-b1')]);
    const b2 = add('Worker 2', [member('m-b2')]);
    const b3 = add('Worker 3', [member('m-b3')]);
    const c = add('Synthesizer', [member('m-c')]);
    engine.addEdge(canvas, a.id, b1.id);
    engine.addEdge(canvas, a.id, b2.id);
    engine.addEdge(canvas, a.id, b3.id);
    engine.addEdge(canvas, b1.id, c.id);
    engine.addEdge(canvas, b2.id, c.id);
    engine.addEdge(canvas, b3.id, c.id);

    engine.runCanvas(canvas);
    await calls(1);
    driver.calls[0].finish('plan from A');
    await vi.waitFor(() => expect(a.status).toBe('done'));
    expect(a.awaitingApproval).toBe(true);
    expect([b1.status, b2.status, b3.status, c.status]).toEqual(['waiting', 'waiting', 'waiting', 'waiting']);

    // Approve A -> B1, B2, B3 launch in parallel
    expect(engine.approveNode(canvas, a).startedNodeIds).toEqual([b1.id, b2.id, b3.id]);
    await calls(4);
    driver.calls.find((x) => x.member.id === 'm-b1')!.finish('result B1');
    driver.calls.find((x) => x.member.id === 'm-b2')!.finish('result B2');
    driver.calls.find((x) => x.member.id === 'm-b3')!.finish('result B3');
    await vi.waitFor(() => expect([b1.status, b2.status, b3.status]).toEqual(['done', 'done', 'done']));
    expect([b1.awaitingApproval, b2.awaitingApproval, b3.awaitingApproval]).toEqual([true, true, true]);

    // Approving ONLY B1 must NOT prematurely start C while B2 & B3 are still awaitingApproval!
    expect(engine.approveNode(canvas, b1).startedNodeIds).toEqual([]);
    expect(c.status).toBe('waiting');
    expect(driver.calls).toHaveLength(4);

    // Batch-approve remaining B2 & B3 -> C launches ONCE with all 3 outputs!
    const batch = engine.approveAll(canvas);
    expect(batch.approvedNodeIds).toEqual([b2.id, b3.id]);
    expect(batch.startedNodeIds).toEqual([c.id]);
    await calls(5);
    const cCall = driver.calls[4];
    expect(cCall.member.id).toBe('m-c');
    expect(cCall.prompt).toContain('result B1');
    expect(cCall.prompt).toContain('result B2');
    expect(cCall.prompt).toContain('result B3');
    cCall.finish('final 1+N+1 deliverable');
    await vi.waitFor(() => expect(c.status).toBe('done'));
  });

  it('handles 1+N+1 targeted rework both from join node (C->B2) and mid-layer (B2->A) without re-running done sibling B1', async () => {
    engine.updateCanvas(canvas, { autoCascade: true });
    const a = add('Architect', [member('m-a')]);
    const b1 = add('Backend', [member('m-b1')]);
    const b2 = add('Frontend', [member('m-b2')]);
    const c = add('QA Join', [member('m-c')]);
    engine.addEdge(canvas, a.id, b1.id);
    engine.addEdge(canvas, a.id, b2.id);
    engine.addEdge(canvas, b1.id, c.id);
    engine.addEdge(canvas, b2.id, c.id);

    engine.runCanvas(canvas);
    await calls(1);
    driver.calls[0].finish('spec v1');
    await calls(3);
    driver.calls.find((x) => x.member.id === 'm-b1')!.finish('backend v1');
    driver.calls.find((x) => x.member.id === 'm-b2')!.finish('frontend v1');
    await calls(4);
    expect(driver.calls[3].prompt).toContain('Valid upstream targets: "Backend", "Frontend"');

    // Join node C rejects ONLY Frontend (B2)
    driver.calls[3].finish('Bug found.\n<rework to="Frontend">Button handler missing</rework>');
    await calls(5);
    expect(driver.calls[4].member.id).toBe('m-b2');
    expect(b1.status).toBe('done');
    expect(c.status).toBe('waiting');
    driver.calls[4].finish('frontend v2 fixed');
    await calls(6);
    expect(driver.calls[5].member.id).toBe('m-c');
    expect(driver.calls[5].prompt).toContain('backend v1');
    expect(driver.calls[5].prompt).toContain('frontend v2 fixed');
    driver.calls[5].finish('qa pass v2');
    await vi.waitFor(() => expect(c.status).toBe('done'));

    // Now B2 manually bounces rework back to A: B2 & downstream C invalidate, while sibling B1 stays done!
    engine.reworkNode(canvas, b2, { parentNodeId: a.id, reason: 'Need dark mode tokens in spec' });
    expect(b1.status).toBe('done');
    expect(b2.status).toBe('waiting');
    expect(c.status).toBe('waiting');
    await calls(7);
    expect(driver.calls[6].member.id).toBe('m-a');
    driver.calls[6].finish('spec v2 with dark mode tokens');
    // Only B2 re-runs (B1 NOT re-run!), then C automatically runs with old B1 + new B2!
    await calls(8);
    expect(driver.calls[7].member.id).toBe('m-b2');
    expect(b1.status).toBe('done');
    driver.calls[7].finish('frontend v3 dark mode');
    await calls(9);
    expect(driver.calls[8].member.id).toBe('m-c');
    expect(driver.calls[8].prompt).toContain('backend v1');
    expect(driver.calls[8].prompt).toContain('frontend v3 dark mode');
    driver.calls[8].finish('qa pass v3');
    await vi.waitFor(() => expect(c.status).toBe('done'));
  });

  it('handles N+1+N hourglass with empty-prompt downstream nodes and automatic resume after partial failure retry', async () => {
    engine.updateCanvas(canvas, { autoCascade: true });
    const a1 = add('Research 1', [member('m-a1')]);
    const a2 = add('Research 2', [member('m-a2')]);
    // Middle bottleneck B and downstream C1/C2 have EMPTY prompts
    const b = engine.addNode(canvas, { position: { x: 200, y: 0 }, title: 'Consolidator', members: [member('m-b')], prompt: '' });
    const c1 = engine.addNode(canvas, { position: { x: 400, y: 0 }, title: 'Deliverable A', members: [member('m-c1')], prompt: '' });
    const c2 = engine.addNode(canvas, { position: { x: 400, y: 120 }, title: 'Deliverable B', members: [member('m-c2')], prompt: '' });
    engine.addEdge(canvas, a1.id, b.id);
    engine.addEdge(canvas, a2.id, b.id);
    engine.addEdge(canvas, b.id, c1.id);
    engine.addEdge(canvas, b.id, c2.id);

    const started = engine.runCanvas(canvas);
    expect(started.startedNodeIds).toEqual([a1.id, a2.id]);
    expect(started.waitingNodeIds).toEqual([b.id, c1.id, c2.id]);
    await calls(2);

    // A1 succeeds, A2 fails -> B stays waiting
    driver.calls.find((x) => x.member.id === 'm-a1')!.finish('finding 1');
    driver.calls.find((x) => x.member.id === 'm-a2')!.fail(new Error('network blip'));
    await vi.waitFor(() => expect([a1.status, a2.status]).toEqual(['done', 'error']));
    expect(b.status).toBe('waiting');
    expect(driver.calls).toHaveLength(2);

    // User retries A2 -> succeeds -> B automatically runs -> delegates to C1 & C2 -> both finish!
    engine.runNode(canvas, a2);
    await calls(3);
    driver.calls[2].finish('finding 2');
    await calls(4);
    expect(driver.calls[3].member.id).toBe('m-b');
    expect(driver.calls[3].prompt).toContain('finding 1');
    expect(driver.calls[3].prompt).toContain('finding 2');
    driver.calls[3].finish([
      'Unified plan.',
      '<delegate to="Deliverable A">Write API docs.</delegate>',
      '<delegate to="Deliverable B">Write migration script.</delegate>',
    ].join('\n'));
    await calls(6);
    const c1Call = driver.calls.find((x) => x.member.id === 'm-c1')!;
    const c2Call = driver.calls.find((x) => x.member.id === 'm-c2')!;
    expect(c1Call.prompt).toContain('Write API docs.');
    expect(c2Call.prompt).toContain('Write migration script.');
    c1Call.finish('docs ready');
    c2Call.finish('migration ready');
    await vi.waitFor(() => expect([c1.status, c2.status]).toEqual(['done', 'done']));
  });

  it('prevents skip-layer shortcut race (A->C before A->B->C) when re-running A after prior completion', async () => {
    engine.updateCanvas(canvas, { autoCascade: true });
    const a = add('Root A', [member('m-a')]);
    const b = add('Mid B', [member('m-b')]);
    const c = add('Join C', [member('m-c')]);
    // Deliberately add shortcut edge A->C BEFORE A->B and B->C
    engine.addEdge(canvas, a.id, c.id);
    engine.addEdge(canvas, a.id, b.id);
    engine.addEdge(canvas, b.id, c.id);

    // Generation 1: all 3 complete
    engine.runCanvas(canvas);
    await calls(1);
    driver.calls[0].finish('A-v1');
    await calls(2);
    expect(driver.calls[1].member.id).toBe('m-b');
    driver.calls[1].finish('B-v1');
    await calls(3);
    expect(driver.calls[2].member.id).toBe('m-c');
    driver.calls[2].finish('C-v1');
    await vi.waitFor(() => expect(c.status).toBe('done'));

    // Generation 2: re-run ONLY A -> C MUST wait for fresh B instead of racing with stale B-v1!
    engine.runNode(canvas, a);
    await calls(4);
    driver.calls[3].finish('A-v2');
    await calls(5);
    expect(driver.calls[4].member.id).toBe('m-b');
    expect(c.status).toBe('waiting');
    expect(driver.calls).toHaveLength(5);

    driver.calls[4].finish('B-v2');
    await calls(6);
    expect(driver.calls[5].member.id).toBe('m-c');
    expect(driver.calls[5].prompt).toContain('A-v2');
    expect(driver.calls[5].prompt).toContain('B-v2');
    expect(driver.calls[5].prompt).not.toContain('B-v1');
    driver.calls[5].finish('C-v2');
    await vi.waitFor(() => expect(c.status).toBe('done'));
  });

  it('throttles wide fan-out with maxConcurrentNodes and drains queued nodes cleanly on 1+4+1', async () => {
    const throttledEngine = new DagEngine(engine.store, driver, (event) => events.push(event), () => ({
      ...defaultSettings(dir),
      autoCascadeDownstream: true,
      maxConcurrentNodes: 2,
    }));
    const wideCanvas = engine.store.create({ name: 'Wide 1+4+1', workspaceDir: dir });
    const mk = (title: string, mid: string) =>
      throttledEngine.addNode(wideCanvas, { position: { x: 0, y: 0 }, title, prompt: `Do ${title}`, members: [member(mid)] });
    const root = mk('Root', 'r');
    const workers = [mk('W1', 'w1'), mk('W2', 'w2'), mk('W3', 'w3'), mk('W4', 'w4')];
    const sink = mk('Sink', 's');
    for (const w of workers) {
      throttledEngine.addEdge(wideCanvas, root.id, w.id);
      throttledEngine.addEdge(wideCanvas, w.id, sink.id);
    }

    throttledEngine.runCanvas(wideCanvas);
    await calls(1);
    driver.calls[0].finish('root output');
    // Only 2 workers start immediately due to maxConcurrentNodes=2; W3 & W4 stay queued in waiting
    await calls(3);
    expect(workers.filter((w) => w.status === 'running')).toHaveLength(2);
    expect(workers.filter((w) => w.status === 'waiting')).toHaveLength(2);

    // Finish W1 -> W3 dequeues automatically
    driver.calls[1].finish('out 1');
    await calls(4);
    // Finish W2 -> W4 dequeues automatically
    driver.calls[2].finish('out 2');
    await calls(5);
    // Finish W3 & W4 -> Sink starts with all 4 outputs
    driver.calls[3].finish('out 3');
    driver.calls[4].finish('out 4');
    await calls(6);
    expect(driver.calls[5].member.id).toBe('s');
    expect(driver.calls[5].prompt).toContain('out 1');
    expect(driver.calls[5].prompt).toContain('out 4');
    driver.calls[5].finish('final sink');
    await vi.waitFor(() => expect(sink.status).toBe('done'));
    await throttledEngine.close();
  });

  it('supports parallel multi-parent <rework> from a join node to multiple upstream parents simultaneously', async () => {
    engine.updateCanvas(canvas, { autoCascade: true });
    const p1 = add('API', [member('m-p1')]);
    const p2 = add('DB', [member('m-p2')]);
    const p3 = add('UI', [member('m-p3')]);
    const join = add('Integration', [member('m-join')]);
    engine.addEdge(canvas, p1.id, join.id);
    engine.addEdge(canvas, p2.id, join.id);
    engine.addEdge(canvas, p3.id, join.id);

    engine.runCanvas(canvas);
    await calls(3);
    driver.calls.find((x) => x.member.id === 'm-p1')!.finish('api v1');
    driver.calls.find((x) => x.member.id === 'm-p2')!.finish('db v1');
    driver.calls.find((x) => x.member.id === 'm-p3')!.finish('ui v1');
    await calls(4);

    // Integration node sends parallel rework to BOTH API and UI, leaving DB untouched!
    driver.calls[3].finish([
      'Schema mismatch found.',
      '<rework to="API">Expose cursor field</rework>',
      '<rework to="UI">Consume cursor field</rework>',
    ].join('\n'));
    await calls(6);
    expect(p2.status).toBe('done');
    expect(join.status).toBe('waiting');
    const apiRework = driver.calls.slice(4).find((x) => x.member.id === 'm-p1')!;
    const uiRework = driver.calls.slice(4).find((x) => x.member.id === 'm-p3')!;
    expect(apiRework.prompt).toContain('Expose cursor field');
    expect(uiRework.prompt).toContain('Consume cursor field');

    apiRework.finish('api v2 cursor');
    await vi.waitFor(() => expect(p1.status).toBe('done'));
    // Join still waits for UI rework to finish
    expect(join.status).toBe('waiting');
    expect(driver.calls).toHaveLength(6);

    uiRework.finish('ui v2 cursor');
    await calls(7);
    expect(driver.calls[6].member.id).toBe('m-join');
    expect(driver.calls[6].prompt).toContain('api v2 cursor');
    expect(driver.calls[6].prompt).toContain('db v1');
    expect(driver.calls[6].prompt).toContain('ui v2 cursor');
    driver.calls[6].finish('integration passed');
    await vi.waitFor(() => expect(join.status).toBe('done'));
  });

  it('checkpoints an interrupted council and resumes directly from the interrupted member on chat() or runNode() without re-running finished models', async () => {
    const council = add('Debate 4', [
      member('m1', 'codex'),
      member('m2', 'antigravity'),
      member('m3', 'claude'),
      member('m4', 'deepseek'),
    ]);
    engine.updateNode(canvas, council, { councilMode: 'debate', councilRounds: 2 });

    engine.runNode(canvas, council);
    // Round 1: m1 succeeds, m2 succeeds, m3 fails!
    await calls(1);
    driver.calls[0].finish('m1 round 1');
    await calls(2);
    driver.calls[1].finish('m2 round 1');
    await calls(3);
    driver.calls[2].fail(new Error('temporary rate limit on m3'));
    await vi.waitFor(() => expect(council.status).toBe('error'));

    // Checkpoint must point directly at m3 (Round 1, index 2) with m1 & m2 preserved in transcript
    expect(council.councilCheckpoint?.round).toBe(1);
    expect(council.councilCheckpoint?.memberId).toBe('m3');
    expect(council.councilCheckpoint?.memberIndex).toBe(2);
    expect(council.councilCheckpoint?.transcript).toHaveLength(2);

    // User sends a follow-up message in chat -> MUST resume at m3 (NOT m1 or m2!) and finish Round 1 + Round 2!
    engine.chat(canvas, council, { message: '继续，别重跑前面两个模型' });
    await calls(4);
    expect(driver.calls[3].member.id).toBe('m3');
    expect(driver.calls[3].prompt).toContain('m1 round 1');
    expect(driver.calls[3].prompt).toContain('m2 round 1');
    expect(driver.calls[3].prompt).toContain('继续，别重跑前面两个模型');
    driver.calls[3].finish('m3 round 1 recovered');

    await calls(5);
    expect(driver.calls[4].member.id).toBe('m4');
    driver.calls[4].finish('m4 round 1');

    // Automatically advances into Round 2 from m1..m4
    await calls(6);
    expect(driver.calls[5].member.id).toBe('m1');
    driver.calls[5].finish('m1 round 2 synthesis');
    await calls(7);
    driver.calls[6].finish('m2 agrees [CONSENSUS]');
    await calls(8);
    driver.calls[7].finish('m3 agrees [CONSENSUS]');
    await calls(9);
    driver.calls[8].finish('m4 agrees [CONSENSUS]');
    await vi.waitFor(() => expect(council.status).toBe('done'));
    // Checkpoint cleared after successful completion
    expect(council.councilCheckpoint).toBeUndefined();
    // Empty failed m3 stub was pruned cleanly (no blank assistant message left behind)
    expect(council.messages.filter((m) => m.role === 'assistant' && !m.content.trim())).toHaveLength(0);
  });

  it('skips cleanly to the next member if the interrupted member was removed before resuming, and supports fresh restart', async () => {
    const council = add('Debate 3', [
      member('a', 'codex'),
      member('b', 'cursor'),
      member('c', 'deepseek'),
    ]);
    engine.updateNode(canvas, council, { councilMode: 'relay', councilRounds: 1 });

    engine.runNode(canvas, council);
    await calls(1);
    driver.calls[0].finish('A handoff');
    await calls(2);
    driver.calls[1].fail(new Error('B is down'));
    await vi.waitFor(() => expect(council.status).toBe('error'));
    expect(council.councilCheckpoint?.memberId).toBe('b');

    // User removes broken member B and clicks Resume (runNode without fresh) -> jumps straight to C!
    engine.updateNode(canvas, council, { members: [member('a', 'codex'), member('c', 'deepseek')] });
    engine.runNode(canvas, council);
    await calls(3);
    expect(driver.calls[2].member.id).toBe('c');
    expect(driver.calls[2].prompt).toContain('A handoff');
    driver.calls[2].finish('C finished');
    await vi.waitFor(() => expect(council.status).toBe('done'));
    expect(council.councilCheckpoint).toBeUndefined();

    // Fresh restart explicitly clears any checkpoint and starts at member 0
    engine.runNode(canvas, council, { fresh: true });
    await calls(4);
    expect(driver.calls[3].member.id).toBe('a');
    driver.calls[3].finish('A fresh');
    await calls(5);
    driver.calls[4].finish('C fresh');
    await vi.waitFor(() => expect(council.status).toBe('done'));
  });

  it('honors councilRounds on @all debate follow-up chat AND continues into remaining rounds after checkpoint resume', async () => {
    const council = add('Multi-round Debate', [member('m1', 'codex'), member('m2', 'deepseek')]);
    engine.updateNode(canvas, council, { councilMode: 'debate', councilRounds: 3 });

    // Start a new debate topic via @all chat (not initial runNode)
    await engine.chat(canvas, council, { message: '新开一轮辩论：批判是否必然带有傲慢？' });
    await calls(1);
    expect(driver.calls[0].prompt).toContain('round 1/3');
    driver.calls[0].finish('m1 round 1 view');

    await calls(2);
    expect(driver.calls[1].prompt).toContain('round 1/3');
    // Simulate m2 crashing on round 1
    driver.calls[1].fail(new Error('network timeout'));
    await vi.waitFor(() => expect(council.status).toBe('error'));
    expect(council.councilCheckpoint).toMatchObject({ round: 1, totalRounds: 3, memberId: 'm2' });

    // Resume from checkpoint -> finishes m2 in round 1 AND automatically proceeds to round 2 and round 3!
    engine.runNode(canvas, council);
    await calls(3);
    expect(driver.calls[2].member.id).toBe('m2');
    expect(driver.calls[2].prompt).toContain('round 1/3');
    driver.calls[2].finish('m2 round 1 rebuttal');

    // Automatically enters Round 2!
    await calls(4);
    expect(driver.calls[3].member.id).toBe('m1');
    expect(driver.calls[3].prompt).toContain('round 2/3');
    driver.calls[3].finish('m1 round 2 synthesis');

    await calls(5);
    expect(driver.calls[4].member.id).toBe('m2');
    expect(driver.calls[4].prompt).toContain('round 2/3');
    driver.calls[4].finish('m2 round 2 agrees [CONSENSUS]');

    await vi.waitFor(() => expect(council.status).toBe('done'));
    expect(council.councilCheckpoint).toBeUndefined();
  });

  it('supports mid-run queue (single-agent + mid-council injection) and immediate steer interruption', async () => {
    // 1. Single-agent queue + immediate steer
    const agent = add('Coder', [member('dev', 'codex')]);
    engine.runNode(canvas, agent);
    await calls(1);

    // Queue a message while running
    const q1 = await engine.chat(canvas, agent, { message: '顺便补上单元测试', mode: 'queue' });
    expect(q1.queued).toBe(true);
    expect(agent.queuedMessages).toHaveLength(1);

    // Finish first run -> queued message runs automatically!
    driver.calls[0].finish('implemented feature');
    await calls(2);
    expect(agent.queuedMessages).toBeUndefined();
    expect(driver.calls[1].prompt).toContain('顺便补上单元测试');

    // Now immediately STEER while the 2nd turn is running!
    driver.calls[1].onDelta('partial draft...');
    const steerPromise = engine.chat(canvas, agent, { message: '停一下，先改用 Vitest mock', mode: 'steer' });
    expect(driver.calls[1].signal.aborted).toBe(true);
    driver.calls[1].fail(new Error('aborted'));
    const steerRes = await steerPromise;
    expect(steerRes.queued).toBe(false);

    await calls(3);
    expect(driver.calls[2].prompt).toContain('停一下，先改用 Vitest mock');
    // Partial content from interrupted run is preserved in thread history
    expect(agent.messages.some((m) => m.role === 'assistant' && m.content.includes('partial draft'))).toBe(true);
    driver.calls[2].finish('switched to Vitest mock');
    await vi.waitFor(() => expect(agent.status).toBe('done'));

    // 2. Mid-council queue injects cleanly before next speaker without interrupting current speaker
    const council = add('Council Queue', [member('c1', 'codex'), member('c2', 'claude')]);
    engine.updateNode(canvas, council, { councilMode: 'debate', councilRounds: 1 });
    engine.runNode(canvas, council);
    await calls(4);
    const qCouncil = await engine.chat(canvas, council, { message: '重点评估性能开销', mode: 'queue' });
    expect(qCouncil.queued).toBe(true);
    expect(driver.calls[3].signal.aborted).toBe(false);
    driver.calls[3].finish('c1 initial proposal');

    await calls(5);
    expect(council.queuedMessages).toBeUndefined();
    expect(driver.calls[4].member.id).toBe('c2');
    expect(driver.calls[4].prompt).toContain('重点评估性能开销');
    driver.calls[4].finish('c2 evaluated performance');
    await vi.waitFor(() => expect(council.status).toBe('done'));
  });

  it('sends delta-only prompts on resumed council rounds, accumulates token usage, and passes slim handoff downstream', async () => {
    const lead = add('Council Lead', [member('m1', 'claude'), member('m2', 'codex')]);
    const child = add('Worker', [member('w1', 'claude')]);
    engine.updateNode(canvas, lead, { councilMode: 'debate', councilRounds: 2 });
    engine.addEdge(canvas, lead.id, child.id);

    engine.runNode(canvas, lead);
    await calls(1);
    driver.calls[0].finish('R1_PROPOSAL_UNIQUE_TOKEN', {
      usage: { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 300, costUsd: 0.005 },
    });
    await calls(2);
    driver.calls[1].finish('R1_CRITIQUE_UNIQUE_TOKEN', {
      usage: { inputTokens: 1500, cachedInputTokens: 800, outputTokens: 250, costUsd: 0.004 },
    });
    await calls(3);
    // Round 2 warm delta for m1 must include m2's critique, must NOT re-send m1's own R1 proposal or full base prompt!
    expect(driver.calls[2].prompt).toContain('R1_CRITIQUE_UNIQUE_TOKEN');
    expect(driver.calls[2].prompt).not.toContain('R1_PROPOSAL_UNIQUE_TOKEN');
    expect(driver.calls[2].coldPrompt).toContain('R1_PROPOSAL_UNIQUE_TOKEN');
    driver.calls[2].finish('R2_REFINED_PROPOSAL', {
      usage: { inputTokens: 600, cachedInputTokens: 500, outputTokens: 180 },
    });
    await calls(4);
    driver.calls[3].finish('R2_FINAL_SYNTHESIS_ONLY', {
      usage: { inputTokens: 700, cachedInputTokens: 550, outputTokens: 200 },
    });

    // Downstream Worker automatically starts and receives slimmed handoff (R2_FINAL_SYNTHESIS_ONLY), NOT R2_REFINED_PROPOSAL
    await calls(5);
    expect(driver.calls[4].prompt).toContain('R2_FINAL_SYNTHESIS_ONLY');
    expect(driver.calls[4].prompt).not.toContain('R2_REFINED_PROPOSAL');
    driver.calls[4].finish('Worker done');
    await vi.waitFor(() => expect(child.status).toBe('done'));

    expect(lead.usage).toEqual({
      inputTokens: 4000,
      cachedInputTokens: 2250,
      outputTokens: 930,
      costUsd: 0.009,
    });
  });

  it('runs opt-in early-consensus ratification vote with unanimous single-veto + 1 bounded self-revision, and skips voting on final default round', async () => {
    const store = new CanvasStore(dir);
    let voteThreshold: 'unanimous' | 'majority' = 'unanimous';
    const votingEngine = new DagEngine(store, driver, (event) => events.push(structuredClone(event)), () => ({
      ...defaultSettings(dir),
      autoCascadeDownstream: false,
      debateEarlyConsensus: true,
      debateConsensusVote: true,
      debateVoteThreshold: voteThreshold,
    }));
    const vCanvas = store.create({ name: 'Vote Canvas', workspaceDir: dir });

    // 1. Unanimous single-veto: 1 of 2 voters rejects -> triggers ONE forced-pass self-revision by converger (m3)
    const c1 = votingEngine.addNode(vCanvas, {
      position: { x: 0, y: 0 },
      title: 'Unanimous Council',
      prompt: 'Design billing engine',
      members: [member('m1', 'claude'), member('m2', 'codex'), member('m3', 'gemini')],
      useWorktree: false,
    });
    votingEngine.updateNode(vCanvas, c1, { councilMode: 'debate', councilRounds: 3 });
    votingEngine.runNode(vCanvas, c1);

    await calls(1);
    driver.calls[0].finish('m1 initial design');
    await calls(2);
    driver.calls[1].finish('m2 agrees [CONSENSUS]');
    await calls(3);
    expect(driver.calls[2].prompt).toContain('All prior reviewers signaled consensus');
    driver.calls[2].finish('m3 converged summary [CONSENSUS]');

    // Parallel read-only ratification votes from m1 and m2
    await calls(5);
    const voteCalls = driver.calls.slice(3, 5);
    expect(voteCalls.map((c) => c.member.id).sort()).toEqual(['m1', 'm2']);
    expect(voteCalls.every((c) => c.permissionMode === 'plan')).toBe(true);
    voteCalls.find((c) => c.member.id === 'm1')!.finish('[APPROVE] Looks clean.');
    voteCalls.find((c) => c.member.id === 'm2')!.finish('[REJECT] Missing idempotency key on retries.');

    // Single veto triggers ONE bounded self-revision by m3, then force-passes with NO 2nd vote
    await calls(6);
    expect(driver.calls[5].member.id).toBe('m3');
    expect(driver.calls[5].prompt).toContain('Missing idempotency key on retries.');
    driver.calls[5].finish('m3 final revised solution with idempotency key');
    await vi.waitFor(() => expect(c1.status).toBe('done'));
    expect(driver.calls).toHaveLength(6);
    expect(c1.handoffOutput).toBe('m3 final revised solution with idempotency key');
    expect(c1.messages.filter((m) => m.vote === 'approve')).toHaveLength(1);
    expect(c1.messages.filter((m) => m.vote === 'reject')).toHaveLength(1);

    // 2. Majority threshold: 2 of 3 voters approve, 1 rejects -> passes directly without revision!
    voteThreshold = 'majority';
    const c2 = votingEngine.addNode(vCanvas, {
      position: { x: 0, y: 0 },
      title: 'Majority Council',
      prompt: 'Design cache layer',
      members: [member('a1'), member('a2'), member('a3'), member('a4')],
      useWorktree: false,
    });
    votingEngine.updateNode(vCanvas, c2, { councilMode: 'debate', councilRounds: 3 });
    votingEngine.runNode(vCanvas, c2);
    const base = driver.calls.length;
    await calls(base + 1); driver.calls[base].finish('a1 proposal');
    await calls(base + 2); driver.calls[base + 1].finish('a2 ok [CONSENSUS]');
    await calls(base + 3); driver.calls[base + 2].finish('a3 ok [CONSENSUS]');
    await calls(base + 4); driver.calls[base + 3].finish('a4 converged cache plan [CONSENSUS]');

    await calls(base + 7);
    driver.calls[base + 4].finish('[APPROVE]');
    driver.calls[base + 5].finish('[APPROVE]');
    driver.calls[base + 6].finish('[REJECT] Minor naming nit.');
    await vi.waitFor(() => expect(c2.status).toBe('done'));
    // Passed by 2/3 majority -> NO extra revision call!
    expect(driver.calls).toHaveLength(base + 7);
    expect(c2.handoffOutput).toBe('a4 converged cache plan');

    // 3. Normal final round (round === rounds, no early consensus): NO vote at all!
    const c3 = votingEngine.addNode(vCanvas, {
      position: { x: 0, y: 0 },
      title: 'Default End Council',
      prompt: '1-round debate',
      members: [member('d1'), member('d2')],
      useWorktree: false,
    });
    votingEngine.updateNode(vCanvas, c3, { councilMode: 'debate', councilRounds: 1 });
    votingEngine.runNode(vCanvas, c3);
    const base3 = driver.calls.length;
    await calls(base3 + 1); driver.calls[base3].finish('d1 output');
    await calls(base3 + 2); driver.calls[base3 + 1].finish('d2 final synthesis');
    await vi.waitFor(() => expect(c3.status).toBe('done'));
    expect(driver.calls).toHaveLength(base3 + 2);

    await votingEngine.close();
  });

  it('inlines text attachments, forwards image attachments to drivers, and preserves attachments in queued chats', async () => {
    const specAtt = saveCanvasAttachment(dir, canvas.id, {
      name: 'spec.md',
      mimeType: 'text/markdown',
      dataBase64: Buffer.from('# Auth Spec\nUse PKCE flow.').toString('base64'),
    });
    const imgAtt = saveCanvasAttachment(dir, canvas.id, {
      name: 'mockup.png',
      mimeType: 'image/png',
      dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
    });

    // 1. Attachment-only initial node run (empty prompt text allowed when promptAttachments exist)
    const node = engine.addNode(canvas, {
      position: { x: 0, y: 0 },
      title: 'Untitled Node',
      prompt: '',
      members: [member('m1', 'codex')],
      useWorktree: false,
    });
    engine.updateNode(canvas, node, { promptAttachments: [specAtt, imgAtt] });
    engine.runNode(canvas, node);
    await calls(1);
    expect(driver.calls[0].prompt).toContain('<attached_files count="2">');
    expect(driver.calls[0].prompt).toContain('Use PKCE flow.');
    expect(driver.calls[0].prompt).toContain('mockup.png');
    expect(driver.calls[0].attachments?.map((a) => a.name)).toEqual(['spec.md', 'mockup.png']);

    // 2. Mid-run queued chat carrying a new attachment drains cleanly with attachment intact
    const logAtt = saveCanvasAttachment(dir, canvas.id, {
      name: 'error.log',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('TypeError: undefined is not a function').toString('base64'),
    });
    const queued = await engine.chat(canvas, node, {
      message: 'Also check this log',
      attachments: [logAtt],
      mode: 'queue',
    });
    expect(queued.queued).toBe(true);
    expect(node.queuedMessages?.[0]?.attachments?.[0]?.name).toBe('error.log');

    driver.calls[0].finish('Initial analysis done.');
    await calls(2);
    expect(driver.calls[1].prompt).toContain('Also check this log');
    expect(driver.calls[1].prompt).toContain('TypeError: undefined is not a function');
    expect(driver.calls[1].attachments?.map((a) => a.name)).toEqual(['error.log']);
    const userMsg = node.messages.find((m) => m.role === 'user');
    expect(userMsg?.attachments?.[0]?.name).toBe('error.log');

    driver.calls[1].finish('Log analyzed.');
    await vi.waitFor(() => expect(node.status).toBe('done'));
  });

  it('fixes audit P0/P1 cases: round>=2 early-consensus delegations, no warm upstream re-send, no double XML escaping, and vote abstention resilience', async () => {
    // 1. Upstream parent -> Council (3R, early consensus ON, vote OFF) -> 2 children (delegation)
    const parent = add('Parent', [member('p1')]);
    const council = add('Council', [member('m1', 'claude'), member('m2', 'codex')]);
    const childA = add('Child A', [member('ca')]);
    const childB = add('Child B', [member('cb')]);
    engine.updateNode(canvas, council, { councilMode: 'debate', councilRounds: 3 });
    engine.addEdge(canvas, parent.id, council.id);
    engine.addEdge(canvas, council.id, childA.id);
    engine.addEdge(canvas, council.id, childB.id);

    engine.runNode(canvas, parent);
    await calls(1);
    driver.calls[0].finish('UNIQUE_UPSTREAM_PAYLOAD_999');

    // Round 1 of council
    await calls(2);
    expect(driver.calls[1].prompt).toContain('UNIQUE_UPSTREAM_PAYLOAD_999');
    // Queue an attachment containing '&' mid-council to verify NO double XML escaping
    const codeAtt = saveCanvasAttachment(dir, canvas.id, {
      name: 'check.ts',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('if (a && b) return true;').toString('base64'),
    });
    await engine.chat(canvas, council, { message: 'Check logic', attachments: [codeAtt], mode: 'queue' });
    driver.calls[1].finish('R1 opener proposal');

    await calls(3);
    expect(driver.calls[2].prompt).toContain('<attached_files count="1">');
    expect(driver.calls[2].prompt).toContain('if (a &amp;&amp; b) return true;');
    expect(driver.calls[2].prompt).not.toContain('&amp;amp;');
    expect(driver.calls[2].prompt).not.toContain('&lt;attached_files');
    driver.calls[2].finish('R1 critique: needs adjustment');

    // Round 2 (warm resume): must NOT re-send UNIQUE_UPSTREAM_PAYLOAD_999 AND MUST include <downstream_nodes> + <rework_protocol>!
    await calls(4);
    expect(driver.calls[3].prompt).not.toContain('UNIQUE_UPSTREAM_PAYLOAD_999');
    expect(driver.calls[3].prompt).toContain('<downstream_nodes>');
    expect(driver.calls[3].prompt).toContain('<rework_protocol>');
    driver.calls[3].finish('R2 converged plan\n<delegate to="Child A">Build A</delegate>\n<delegate to="Child B">Build B</delegate>');

    await calls(5);
    expect(driver.calls[4].prompt).not.toContain('UNIQUE_UPSTREAM_PAYLOAD_999');
    driver.calls[4].finish('Agreed! [CONSENSUS]');

    // Early consensus landed at round 2 with vote OFF -> delegatedTasks MUST be populated!
    await vi.waitFor(() => expect(council.status).toBe('done'));
    expect(council.delegatedTasks?.[childA.id]).toBe('Build A');
    expect(council.delegatedTasks?.[childB.id]).toBe('Build B');

    // Finish auto-cascaded children cleanly
    await calls(7);
    driver.calls[5].finish('A done');
    driver.calls[6].finish('B done');
    await vi.waitFor(() => {
      expect(childA.status).toBe('done');
      expect(childB.status).toBe('done');
    });

    // 2. Ratification vote resilience: if one voter throws (e.g. Plan mode unsupported), abstain gracefully instead of failing run
    const vStore = new CanvasStore(dir);
    const vEngine = new DagEngine(vStore, driver, () => {}, () => ({
      ...defaultSettings(dir),
      autoCascadeDownstream: false,
      debateEarlyConsensus: true,
      debateConsensusVote: true,
      debateVoteThreshold: 'unanimous',
    }));
    const vCanvas = vStore.create({ name: 'Vote Resilience', workspaceDir: dir });
    const vc = vEngine.addNode(vCanvas, {
      position: { x: 0, y: 0 },
      title: 'Resilient Council',
      prompt: 'Plan API',
      members: [member('v1'), member('v2'), member('v3')],
      useWorktree: false,
    });
    vEngine.updateNode(vCanvas, vc, { councilMode: 'debate', councilRounds: 3 });
    vEngine.runNode(vCanvas, vc);

    const b = driver.calls.length;
    await calls(b + 1); driver.calls[b].finish('v1 proposal');
    await calls(b + 2); driver.calls[b + 1].finish('v2 ok [CONSENSUS]');
    await calls(b + 3); driver.calls[b + 2].finish('v3 converged [CONSENSUS]');

    // 2 parallel votes: v1 fails (Plan mode unsupported), v2 approves -> v1 abstains, vote passes cleanly!
    await calls(b + 5);
    driver.calls[b + 3].fail(new Error('This ACP provider did not enable Plan mode.'));
    driver.calls[b + 4].finish('No reason to [REJECT]; looks solid. [APPROVE]');

    await vi.waitFor(() => expect(vc.status).toBe('done'));
    expect(vc.errorMessage).toBeUndefined();
    expect(vc.messages.some((m) => m.role === 'system' && m.content.includes('abstained'))).toBe(true);
    expect(vc.messages.some((m) => m.memberId === 'v2' && m.vote === 'approve')).toBe(true);
    await vEngine.close();
  });
});
