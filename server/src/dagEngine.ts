import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  AgentMember, AppSettings, CanvasDocument, CanvasEdgeData, CanvasNodeData, CreateCanvasRequest, CreateNodeRequest,
  MergeNodesRequest, NodeMessage, PermissionMode, QueuedNodeMessage, SendNodeChatRequest, ServerWsEvent, UpdateNodeRequest,
} from '../../shared/types';
import { ProcessTerminationError, type AgentDriver } from './drivers';
import { CanvasStore, now } from './store';
import { ensureWorktree, gitStatus, removeWorktree } from './worktree';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Run = {
  controller: AbortController;
  finished: Promise<void>;
  stopError?: ProcessTerminationError;
};

type UpstreamInput = {
  id: string;
  title: string;
  model: string;
  lastOutput: string;
  delegatedTask?: string;
  cwd: string;
  hasManagedWorktree: boolean;
};

type QueuedRun = {
  canvas: CanvasDocument;
  cwd: string;
  permissionMode: PermissionMode;
  automatic: boolean;
};

const permissionRank: Record<PermissionMode, number> = { plan: 0, workspace: 1, full: 2 };
const handoffReview = 'Review the upstream output and run this node directly to authorize the handoff.';

const configured = (node: CanvasNodeData) => node.kind !== 'blank' && node.members.length > 0 && Boolean(node.prompt.trim());
const point = (nodeId: string, edges: CanvasEdgeData[]) => edges.filter((edge) => edge.target === nodeId);
const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

const DELEGATE_BLOCK_RE = /<delegate\s+(?:to|target)=["']([^"']+)["']\s*>([\s\S]*?)<\/delegate>/gi;
const REWORK_BLOCK_RE = /<rework(?:\s+(?:to|target)=["']([^"']+)["'])?\s*>([\s\S]*?)<\/rework>/gi;

export function stripDelegateBlocks(text: string): string {
  return text.replace(DELEGATE_BLOCK_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

export interface ParsedRework {
  targetParentId: string;
  targetParentTitle: string;
  reason: string;
}

export function parseReworks(output: string, parents: CanvasNodeData[]): ParsedRework[] {
  if (!output || parents.length === 0) return [];
  const byParent = new Map<string, ParsedRework>();
  for (const match of output.matchAll(REWORK_BLOCK_RE)) {
    const rawTarget = (match[1] ?? '').trim();
    const reason = (match[2] ?? '').trim();
    if (!reason) continue;
    let parent: CanvasNodeData | undefined;
    if (rawTarget) {
      const low = rawTarget.toLowerCase();
      parent =
        parents.find((p) => p.id === rawTarget) ??
        parents.find((p) => p.title.trim().toLowerCase() === low) ??
        parents.find((p) => {
          const t = p.title.trim().toLowerCase();
          return Boolean(t) && (t.includes(low) || low.includes(t));
        });
    }
    if (rawTarget && !parent) continue;
    parent ??= parents[0];
    const existing = byParent.get(parent.id);
    if (existing) {
      existing.reason = `${existing.reason}\n\n${reason}`;
    } else {
      byParent.set(parent.id, {
        targetParentId: parent.id,
        targetParentTitle: parent.title || parent.id,
        reason,
      });
    }
  }
  return [...byParent.values()];
}

export function parseRework(
  output: string,
  parents: CanvasNodeData[],
): ParsedRework | undefined {
  return parseReworks(output, parents)[0];
}

export function parseDelegations(output: string, children: CanvasNodeData[]): Record<string, string> | undefined {
  if (!output || children.length === 0) return undefined;
  const result: Record<string, string> = {};
  for (const match of output.matchAll(DELEGATE_BLOCK_RE)) {
    const rawTarget = match[1].trim();
    const taskBody = match[2].trim();
    if (!rawTarget || !taskBody) continue;
    const low = rawTarget.toLowerCase();
    const child =
      children.find((c) => c.id === rawTarget) ??
      children.find((c) => c.title.trim().toLowerCase() === low) ??
      children.find((c) => {
        const title = c.title.trim().toLowerCase();
        return Boolean(title) && (title.includes(low) || low.includes(title));
      });
    if (child) {
      result[child.id] = result[child.id] ? `${result[child.id]}\n\n${taskBody}` : taskBody;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function buildDownstreamGuide(children: CanvasNodeData[]): string {
  const configuredChildren = children.filter((c) => c.kind !== 'blank' || Boolean(c.title.trim()));
  if (configuredChildren.length < 2) return '';
  const lines = configuredChildren.map((c) => {
    const models = c.members.map((m) => m.label || m.model).join(' + ') || 'Unassigned';
    const roleHint = c.prompt.trim() ? ` | existing instructions: "${c.prompt.trim().slice(0, 120)}"` : '';
    return `- title="${c.title || c.id}" (id="${c.id}", agent: ${models}${roleHint})`;
  });
  const firstTitle = configuredChildren[0].title || configuredChildren[0].id;
  return [
    '<downstream_nodes>',
    'You have multiple downstream agent nodes connected after you. After finishing your analysis/discussion, delegate distinct, tailored tasks to each relevant downstream node by appending one <delegate to="EXACT_TITLE">...</delegate> block per target at the very end of your final response.',
    `When the user references a downstream node with @Title (e.g. @${firstTitle}), strictly follow their assignment and place that node's concrete instructions inside its <delegate to="EXACT_TITLE">...</delegate> block:`,
    ...lines,
    `Example:\n<delegate to="${firstTitle}">\nConcrete, self-contained instructions specifically for ${firstTitle}...\n</delegate>`,
    '</downstream_nodes>',
  ].join('\n');
}

const DEFAULT_CANVAS_NAME_RE = /^(?:starter canvas|untitled canvas(?:\s*\d+)?|未命名画布(?:\s*\d+)?|無題のキャンバス(?:\s*\d+)?)$/i;
const DEFAULT_NODE_TITLE_RE = /^(?:untitled node|blank node|未命名节点|空白节点|無題ノード|空のノード)$/i;
const AUTO_PROVIDER_TITLE_SEGMENT_RE =
  /^(?:antigravity|claude(?:\s+code)?|codex|cursor(?:\s+agent)?|opencode|deepseek|devin|kiro|gemini(?:\s+cli)?|github\s+copilot|copilot|kimi(?:\s+code)?|qwen(?:\s+code)?|amp|goose|factory\s+droid|droid|augment|kilo(?:\s+code)?)(?:\s+[\w.-]+)*$/i;

export function isDefaultCanvasName(name: string | undefined, workspaceDir?: string): boolean {
  const v = (name ?? '').trim();
  if (!v || DEFAULT_CANVAS_NAME_RE.test(v)) return true;
  if (workspaceDir) {
    const dirBase = workspaceDir.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop()?.trim();
    if (dirBase) {
      const escaped = dirBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const dirRe = new RegExp(`^${escaped}(?:\\s*(?:#?\\d+|\\(\\d+\\)))?$`, 'i');
      if (dirRe.test(v)) return true;
    }
  }
  return false;
}

export function isDefaultNodeTitle(node: Pick<CanvasNodeData, 'title' | 'members'>): boolean {
  const v = (node.title ?? '').trim();
  if (!v || DEFAULT_NODE_TITLE_RE.test(v)) return true;
  if (node.members.length === 1 && node.members[0].label.trim().toLowerCase() === v.toLowerCase()) return true;
  // Detect auto-generated provider/council titles like "Codex + Antigravity + Claude Code + Cursor Agent + DeepSeek"
  const parts = v.split(/\s*\+\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 0 && parts.every((p) => AUTO_PROVIDER_TITLE_SEGMENT_RE.test(p))) return true;
  return false;
}

export function summarizeTaskTitle(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s#>*\-•\d.)]+/, '').trim())
    .find(Boolean);
  if (!cleaned) return '';

  // Strip common conversational / debate filler prefixes so the title jumps straight to the core topic
  let phrase = cleaned
    .replace(
      /^(?:请问|请你帮我|请帮我|麻烦帮我|麻烦你|我想让你|能不能帮我|帮我|请|现在|先|你们|大家|各位)(?:做一下|看一下|分析一下|实现一下|讨论一下|辩论一下|聊一下|说说|评价一下|思考一下|探讨一下)?[\s：:，,]*/i,
      '',
    )
    .replace(
      /^(?:please\s+)?(?:help\s+me\s+|can\s+you\s+(?:please\s+)?|could\s+you\s+|i\s+want\s+(?:you\s+)?to\s+|let'?s\s+(?:discuss|debate)\s+)/i,
      '',
    )
    .trim();
  if (!phrase) phrase = cleaned;

  // Take the first sentence/clause
  const firstSentence = phrase.split(/[。！？!?]|(?:\.\s+)/)[0]?.trim() || phrase;
  const trimmed = firstSentence.replace(/[，,：:；;、.\s]+$/, '').trim();
  if (!trimmed) return '';

  const cjkCount = (trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) ?? []).length;
  const maxLen = cjkCount >= trimmed.length / 3 ? 22 : 38;
  if (trimmed.length <= maxLen) return trimmed;

  const slice = trimmed.slice(0, maxLen);
  if (cjkCount < trimmed.length / 3) {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace > 14) return `${slice.slice(0, lastSpace).trim()}…`;
  }
  return `${slice.replace(/[，,：:；;、.\s]+$/, '').trim()}…`;
}

function latestNodeOutput(node: CanvasNodeData): string {
  if (node.lastOutput.trim()) return node.lastOutput.trim();
  for (let i = node.messages.length - 1; i >= 0; i -= 1) {
    const m = node.messages[i];
    if (m.role === 'assistant' && m.content.trim()) return m.content.trim();
  }
  return '';
}

function assertDag(edges: CanvasEdgeData[]): void {
  const targets = new Map<string, Set<string>>();
  const incoming = new Map<string, number>();
  for (const { source, target } of edges) {
    if (source === target) throw new ApiError(400, 'An edge cannot connect a node to itself.');
    const connections = targets.get(source) ?? new Set<string>();
    if (connections.has(target)) throw new ApiError(400, 'This edge already exists.');
    connections.add(target);
    targets.set(source, connections);
    incoming.set(source, incoming.get(source) ?? 0);
    incoming.set(target, (incoming.get(target) ?? 0) + 1);
  }
  const queue = [...incoming].filter(([, count]) => count === 0).map(([id]) => id);
  for (const source of queue) {
    for (const target of targets.get(source) ?? []) {
      const count = incoming.get(target)! - 1;
      incoming.set(target, count);
      if (count === 0) queue.push(target);
    }
  }
  if (queue.length !== incoming.size) throw new ApiError(400, 'This change would create a cycle in the canvas.');
}

export class DagEngine {
  private readonly runs = new Map<string, Run>();
  private readonly pendingQueue = new Map<string, QueuedRun>();
  private readonly suppressed = new Set<string>();
  private readonly pulses = new Map<string, NodeJS.Timeout>();
  private readonly reworkCounts = new Map<string, number>();
  private readonly reworkTargets = new Map<string, Set<string>>();
  private readonly steering = new Set<string>();
  private closing = false;

  constructor(
    readonly store: CanvasStore,
    private readonly driver: AgentDriver,
    private readonly emit: (event: ServerWsEvent) => void = () => {},
    private readonly getSettings?: () => AppSettings,
  ) {}

  canvas(id: string): CanvasDocument {
    const canvas = this.store.get(id);
    if (!canvas) throw new ApiError(404, 'Canvas not found.');
    return canvas;
  }

  node(canvas: CanvasDocument, nodeId: string): CanvasNodeData {
    const node = canvas.nodes.find((item) => item.id === nodeId);
    if (!node) throw new ApiError(404, 'Node not found.');
    return node;
  }

  publish(canvas: CanvasDocument): void {
    this.store.save(canvas);
    this.emit({ type: 'canvas:updated', canvas });
  }

  broadcast(event: ServerWsEvent): void {
    this.emit(event);
  }

  updateCanvas(canvas: CanvasDocument, request: CreateCanvasRequest): void {
    if (request.workspaceDir !== undefined && request.workspaceDir !== canvas.workspaceDir) {
      for (const node of canvas.nodes) {
        if (!node.cwd) node.members = node.members.map(({ sessionId: _, ...member }) => member);
      }
    }
    Object.assign(canvas, request);
    this.publish(canvas);
  }

  addNode(canvas: CanvasDocument, request: CreateNodeRequest): CanvasNodeData {
    const members = request.members ?? [];
    const cfg = this.getSettings?.();
    const node: CanvasNodeData = {
      id: randomUUID(),
      kind: request.kind ?? (members.length > 1 ? 'council' : members.length === 1 ? 'agent' : 'blank'),
      title: request.title ?? 'Untitled Node',
      position: request.position,
      members,
      prompt: request.prompt ?? '',
      useWorktree: request.useWorktree ?? cfg?.defaultUseWorktree ?? false,
      permissionMode: request.permissionMode ?? cfg?.defaultPermissionMode ?? 'workspace',
      ...(request.manualTrigger ? { manualTrigger: true } : {}),
      councilMode: cfg?.defaultCouncilMode ?? 'debate',
      councilRounds: cfg?.defaultCouncilRounds ?? 2,
      status: 'idle',
      lastOutput: '',
      livePreview: '',
      messages: [],
    };
    canvas.nodes.push(node);
    this.publish(canvas);
    return node;
  }

  updateNode(canvas: CanvasDocument, node: CanvasNodeData, request: UpdateNodeRequest): void {
    const previousCwd = node.cwd;
    const previousWorktree = node.useWorktree;
    const previousPermission = node.permissionMode ?? 'workspace';
    const previousMembers = node.members;
    Object.assign(node, request);
    if (previousCwd !== node.cwd || previousWorktree !== node.useWorktree
      || previousPermission !== (node.permissionMode ?? 'workspace')) {
      node.members = node.members.map(({ sessionId: _, ...member }) => member);
    } else if (request.members) {
      node.members = request.members.map((member) => {
        const match = previousMembers.find((old) => old.id === member.id && old.provider === member.provider && old.model === member.model);
        return member.sessionId || !match?.sessionId ? member : { ...member, sessionId: match.sessionId };
      });
    }
    this.publish(canvas);
  }

  addEdge(canvas: CanvasDocument, source: string, target: string): CanvasEdgeData {
    this.node(canvas, source);
    this.node(canvas, target);
    const edge = { id: randomUUID(), source, target };
    assertDag([...canvas.edges, edge]);
    canvas.edges.push(edge);
    this.publish(canvas);
    return edge;
  }

  deleteEdge(canvas: CanvasDocument, edgeId: string): void {
    if (!canvas.edges.some((edge) => edge.id === edgeId)) throw new ApiError(404, 'Edge not found.');
    canvas.edges = canvas.edges.filter((edge) => edge.id !== edgeId);
    this.publish(canvas);
  }

  async deleteNode(canvas: CanvasDocument, node: CanvasNodeData): Promise<void> {
    this.suppressed.add(node.id);
    this.steering.delete(node.id);
    this.pendingQueue.delete(node.id);
    this.reworkTargets.delete(node.id);
    for (const targets of this.reworkTargets.values()) targets.delete(node.id);
    await this.stopNode(canvas, node);
    await this.cleanWorktree(node);
    canvas.edges = canvas.edges.filter(({ source, target }) => source !== node.id && target !== node.id);
    canvas.nodes = canvas.nodes.filter(({ id }) => id !== node.id);
    this.suppressed.delete(node.id);
    this.publish(canvas);
    this.drainQueue();
  }

  async deleteCanvas(canvas: CanvasDocument): Promise<void> {
    await this.stopCanvas(canvas);
    for (const node of canvas.nodes) {
      await this.cleanWorktree(node);
      this.suppressed.delete(node.id);
    }
    this.store.delete(canvas.id);
  }

  async mergeNodes(canvas: CanvasDocument, request: MergeNodesRequest): Promise<CanvasNodeData> {
    const source = this.node(canvas, request.sourceNodeId);
    const target = this.node(canvas, request.targetNodeId);
    if (source === target) throw new ApiError(400, 'Choose two different nodes to merge.');
    const edges: CanvasEdgeData[] = [];
    for (const edge of [...canvas.edges].sort((a, b) => {
      const touchesSource = (item: CanvasEdgeData) => Number(item.source === source.id || item.target === source.id);
      return touchesSource(a) - touchesSource(b);
    })) {
      const from = edge.source === source.id ? target.id : edge.source;
      const to = edge.target === source.id ? target.id : edge.target;
      if (from === to || edges.some((item) => item.source === from && item.target === to)) continue;
      edges.push({ id: edge.id, source: from, target: to });
    }
    assertDag(edges);

    this.suppressed.add(source.id);
    const targetWasSuppressed = this.suppressed.has(target.id);
    this.suppressed.add(target.id);
    try {
      await this.stopNode(canvas, source);
      await this.cleanWorktree(source);
      const memberIds = new Map(source.members.map(({ id }) => [
        id, target.members.some((member) => member.id === id) ? randomUUID() : id,
      ]));
      const sameDirectory = !source.useWorktree && !target.useWorktree
        && this.baseDirectory(canvas, source) === this.baseDirectory(canvas, target);
      target.members.push(...source.members.map((member) => ({
        ...member, id: memberIds.get(member.id)!, sessionId: sameDirectory ? member.sessionId : undefined,
      })));
      target.messages = [...target.messages, ...source.messages.map((message) => ({
        ...message, memberId: message.memberId ? memberIds.get(message.memberId) ?? message.memberId : undefined,
      }))].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      target.kind = 'council';
      target.prompt = request.prompt ?? [
        { title: target.title, prompt: target.prompt }, { title: source.title, prompt: source.prompt },
      ].filter(({ prompt }) => prompt.trim()).map(({ title, prompt }) => `## ${title}\n${prompt.trim()}`).join('\n\n');
      target.title = request.title ?? target.title;
      target.councilMode = request.councilMode ?? target.councilMode;
      target.councilRounds = request.councilRounds ?? target.councilRounds;
      canvas.nodes = canvas.nodes.filter((node) => node !== source);
      canvas.edges = edges;
      this.suppressed.delete(source.id);
      this.publish(canvas);
      return target;
    } finally {
      if (!targetWasSuppressed) this.suppressed.delete(target.id);
    }
  }

  private incomingDelegatedTask(canvas: CanvasDocument, nodeId: string): string | undefined {
    for (const parent of this.parents(canvas, nodeId)) {
      const task = parent.delegatedTasks?.[nodeId];
      if (task?.trim()) return task.trim();
    }
    return undefined;
  }

  private hasConfiguredAncestor(canvas: CanvasDocument, nodeId: string): boolean {
    const visited = new Set<string>([nodeId]);
    const queue = [nodeId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const parent of this.parents(canvas, cur)) {
        if (visited.has(parent.id)) continue;
        visited.add(parent.id);
        if (configured(parent) || Boolean(latestNodeOutput(parent))) return true;
        queue.push(parent.id);
      }
    }
    return false;
  }

  private runnable(canvas: CanvasDocument, node: CanvasNodeData): boolean {
    if (node.kind === 'blank' || node.members.length === 0) return false;
    return (
      Boolean(node.prompt.trim()) ||
      Boolean(this.incomingDelegatedTask(canvas, node.id)) ||
      this.hasConfiguredAncestor(canvas, node.id)
    );
  }

  private clearReworkHistory(nodeIds: Iterable<string>): void {
    const idSet = new Set(nodeIds);
    for (const id of idSet) this.reworkTargets.delete(id);
    for (const key of [...this.reworkCounts.keys()]) {
      const [from, to] = key.split('->');
      if (idSet.has(from) || idSet.has(to)) this.reworkCounts.delete(key);
    }
  }

  runCanvas(canvas: CanvasDocument, nodeIds?: string[]): { startedNodeIds: string[]; waitingNodeIds: string[] } {
    this.requireOpen();
    const selected = (nodeIds ? [...new Set(nodeIds)].map((id) => this.node(canvas, id)) : canvas.nodes).filter((n) =>
      this.runnable(canvas, n),
    );
    const pending = selected.filter(({ id }) => !this.runs.has(id));
    const scheduled = new Set(pending.map(({ id }) => id));
    const ready = pending.filter(({ id }) => this.ready(canvas, id, scheduled, false));
    const readyIds = new Set(ready.map(({ id }) => id));
    const waiting = pending.filter(({ id }) => !readyIds.has(id));
    this.resumeBranch(canvas, selected.map(({ id }) => id));
    this.clearReworkHistory(pending.map(({ id }) => id));
    if (!nodeIds) {
      for (const node of pending) node.councilCheckpoint = undefined;
    }
    for (const node of waiting) {
      this.pendingQueue.delete(node.id);
      node.status = 'waiting';
      node.errorMessage = node.startedAt = node.finishedAt = node.awaitingApproval = node.reworkRequest = undefined;
      node.livePreview = '';
      this.emitStatus(canvas, node);
    }
    if (waiting.length) this.store.save(canvas);
    const startedNodeIds: string[] = [];
    const queuedNodeIds: string[] = [];
    for (const node of ready) {
      const parents = this.parents(canvas, node.id);
      if (!this.canAutoStart(canvas, node, parents)) {
        this.holdHandoff(canvas, node);
        continue;
      }
      const startedNow = this.enqueueOrStart(canvas, node, parents, true);
      if (startedNow) startedNodeIds.push(node.id);
      else queuedNodeIds.push(node.id);
    }
    return {
      startedNodeIds,
      waitingNodeIds: [...waiting.map(({ id }) => id), ...queuedNodeIds],
    };
  }

  runNode(canvas: CanvasDocument, node: CanvasNodeData, options?: { fresh?: boolean }): void {
    this.requireOpen();
    if (!this.runnable(canvas, node)) throw new ApiError(400, 'Configure a member and prompt before running this node.');
    this.requireIdle(node);
    if (options?.fresh) {
      node.councilCheckpoint = undefined;
    }
    this.resumeBranch(canvas, [node.id]);
    this.clearReworkHistory([node.id]);
    const parents = this.parents(canvas, node.id);
    const hasPendingParent = parents.some(
      (parent) =>
        parent.status === 'running' ||
        parent.status === 'waiting' ||
        this.runs.has(parent.id) ||
        this.pendingQueue.has(parent.id),
    );
    if (hasPendingParent) {
      this.pendingQueue.delete(node.id);
      node.status = 'waiting';
      node.errorMessage = node.startedAt = node.finishedAt = node.awaitingApproval = node.reworkRequest = undefined;
      node.livePreview = '';
      this.store.save(canvas);
      this.emitStatus(canvas, node);
      return;
    }
    this.enqueueOrStart(canvas, node, this.parentsWithOutput(canvas, node.id));
  }

  async chat(
    canvas: CanvasDocument,
    node: CanvasNodeData,
    request: SendNodeChatRequest,
  ): Promise<{ queued: boolean; queuedMessage?: QueuedNodeMessage }> {
    this.requireOpen();
    if (node.kind === 'blank' || !node.members.length) {
      throw new ApiError(400, 'Configure a member before sending a message.');
    }
    if (request.targetMemberId && !node.members.some(({ id }) => id === request.targetMemberId)) {
      throw new ApiError(400, 'The mentioned member is not in this node.');
    }

    const activeRun = this.runs.get(node.id);
    const mode = request.mode ?? 'auto';
    if (activeRun) {
      if (mode !== 'steer') {
        const queuedMessage: QueuedNodeMessage = {
          id: randomUUID(),
          message: request.message,
          ...(request.targetMemberId ? { targetMemberId: request.targetMemberId } : {}),
          createdAt: now(),
        };
        node.queuedMessages = [...(node.queuedMessages ?? []), queuedMessage];
        this.publish(canvas);
        return { queued: true, queuedMessage };
      }

      // Immediate mid-run steer: abort active run cleanly, preserve partial output, then steer right away
      this.steering.add(node.id);
      try {
        activeRun.controller.abort();
        await activeRun.finished;
        if (activeRun.stopError) throw activeRun.stopError;
      } finally {
        this.steering.delete(node.id);
      }

      // Prune trailing empty assistant stub left behind by the aborted speaker
      const lastMsg = node.messages.at(-1);
      if (lastMsg && lastMsg.role === 'assistant' && !lastMsg.content.trim()) {
        node.messages.pop();
      }
      // If steering mid-council (to @all), inject steering note into saved checkpoint transcript so debate continues from here
      if (node.kind === 'council' && node.councilCheckpoint && !request.targetMemberId) {
        node.councilCheckpoint = {
          ...node.councilCheckpoint,
          transcript: [
            ...node.councilCheckpoint.transcript,
            `<message sender="User (Mid-run Steer)">\n${xml(request.message)}\n</message>`,
          ],
          roundAgreements: 0,
        };
      }
    }

    const history = node.messages.slice();
    this.addMessage(canvas, node, {
      id: randomUUID(), role: 'user', senderLabel: 'You', content: request.message, createdAt: now(),
    });
    this.resumeBranch(canvas, [node.id]);
    this.pendingQueue.delete(node.id);
    node.awaitingApproval = undefined;
    node.reworkRequest = undefined;
    this.start(canvas, node, this.parentsWithOutput(canvas, node.id), { request, history });
    return { queued: false };
  }

  cancelQueuedMessage(canvas: CanvasDocument, node: CanvasNodeData, queuedId: string): void {
    const list = node.queuedMessages;
    if (!list?.length) return;
    const next = list.filter((item) => item.id !== queuedId);
    node.queuedMessages = next.length > 0 ? next : undefined;
    this.publish(canvas);
  }

  async promoteQueuedMessage(canvas: CanvasDocument, node: CanvasNodeData, queuedId: string): Promise<void> {
    this.requireOpen();
    const list = node.queuedMessages ?? [];
    const target = list.find((item) => item.id === queuedId);
    if (!target) throw new ApiError(404, 'Queued message not found.');
    const rest = list.filter((item) => item.id !== queuedId);
    node.queuedMessages = rest.length > 0 ? rest : undefined;
    this.publish(canvas);
    await this.chat(canvas, node, {
      message: target.message,
      targetMemberId: target.targetMemberId,
      mode: 'steer',
    });
  }

  /** User explicitly approves a completed node to advance and launch its ready downstream children. */
  approveNode(canvas: CanvasDocument, node: CanvasNodeData): { startedNodeIds: string[] } {
    this.requireOpen();
    this.requireIdle(node);
    node.awaitingApproval = undefined;
    const startedNodeIds = this.advance(canvas, node, true);
    this.publish(canvas);
    return { startedNodeIds };
  }

  /** Approve all currently awaiting-approval nodes in one shot (ideal for 1+N+1 / N+1+N layers). */
  approveAll(canvas: CanvasDocument): { approvedNodeIds: string[]; startedNodeIds: string[] } {
    this.requireOpen();
    const toApprove = canvas.nodes.filter(
      (n) => n.status === 'done' && n.awaitingApproval && !this.runs.has(n.id),
    );
    if (toApprove.length === 0) return { approvedNodeIds: [], startedNodeIds: [] };
    for (const node of toApprove) {
      node.awaitingApproval = undefined;
    }
    const startedSet = new Set<string>();
    for (const node of toApprove) {
      for (const id of this.advance(canvas, node, true)) startedSet.add(id);
    }
    this.publish(canvas);
    return {
      approvedNodeIds: toApprove.map((n) => n.id),
      startedNodeIds: [...startedSet],
    };
  }

  /** Mark a node and its eligible downstream descendants as waiting when a targeted rework invalidates that branch. */
  private markBranchWaiting(canvas: CanvasDocument, rootIds: string[]): void {
    const visited = new Set<string>();
    const queue = [...rootIds];
    let dirty = false;
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const target = canvas.nodes.find((n) => n.id === id);
      if (!target) continue;
      const isRoot = rootIds.includes(id);
      if (!isRoot && (target.manualTrigger || this.suppressed.has(id) || !this.runnable(canvas, target))) {
        continue;
      }
      if (!this.runs.has(id)) {
        this.pendingQueue.delete(id);
        if (target.status !== 'waiting' || target.awaitingApproval || target.reworkRequest || target.errorMessage) {
          target.status = 'waiting';
          target.errorMessage = target.awaitingApproval = target.reworkRequest = undefined;
          target.livePreview = '';
          this.emitStatus(canvas, target);
          dirty = true;
        }
      }
      for (const edge of canvas.edges) {
        if (edge.source === id) queue.push(edge.target);
      }
    }
    if (dirty) this.store.save(canvas);
  }

  /** Bounce a downstream node's issue back to an upstream parent node for rework & re-discussion. */
  reworkNode(
    canvas: CanvasDocument,
    node: CanvasNodeData,
    options?: { parentNodeId?: string; reason?: string },
  ): { parentNodeId: string } {
    this.requireOpen();
    const parents = this.parents(canvas, node.id);
    if (!parents.length) throw new ApiError(400, 'This node has no upstream parent node to request rework from.');
    const targetParentId = options?.parentNodeId ?? node.reworkRequest?.targetParentId ?? parents[0].id;
    const parent = parents.find((p) => p.id === targetParentId) ?? parents[0];
    this.requireIdle(parent);
    const reason = (options?.reason ?? node.reworkRequest?.reason ?? '').trim() ||
      'Downstream node reported that the current conclusion is insufficient to proceed. Please reconsider and refine.';

    // Record explicit targeted child so parent rework does NOT needlessly re-run already-done siblings
    let targets = this.reworkTargets.get(parent.id);
    if (!targets) {
      targets = new Set<string>();
      this.reworkTargets.set(parent.id, targets);
    }
    targets.add(node.id);

    // Mark this child AND any of its downstream descendants (e.g. C in A -> {B1,B2} -> C) as waiting
    this.markBranchWaiting(canvas, [node.id]);

    const parentHasMultipleChildren = canvas.edges.filter((e) => e.source === parent.id).length >= 2;
    const reworkPrompt = [
      `[Rework requested by downstream node "${node.title || node.id}"]`,
      reason,
      parentHasMultipleChildren
        ? `Please re-evaluate your conclusion specifically for "${node.title || node.id}" and include an updated <delegate to="${node.title || node.id}">...</delegate> block with the revised instructions.`
        : `Please re-evaluate your conclusion and provide a revised, self-contained output for "${node.title || node.id}".`,
    ].join('\n\n');
    this.chat(canvas, parent, { message: reworkPrompt });
    return { parentNodeId: parent.id };
  }

  async stopNode(canvas: CanvasDocument, node: CanvasNodeData): Promise<void> {
    const run = this.runs.get(node.id);
    const wasQueued = this.pendingQueue.delete(node.id);
    this.reworkTargets.delete(node.id);
    if (!run && !wasQueued && node.status !== 'waiting') return;
    this.suppressed.add(node.id);
    if (run) {
      run.controller.abort();
      await run.finished;
      if (run.stopError) throw run.stopError;
    } else {
      node.status = 'stopped';
      node.finishedAt = now();
      this.store.save(canvas);
      this.emitStatus(canvas, node);
    }
    this.drainQueue();
  }

  async stopCanvas(canvas: CanvasDocument): Promise<void> {
    for (const node of canvas.nodes) this.suppressed.add(node.id);
    const results = await Promise.allSettled(canvas.nodes.map((node) => this.stopNode(canvas, node)));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async close(): Promise<void> {
    this.closing = true;
    const results = await Promise.allSettled(this.store.documents().map((canvas) => this.stopCanvas(canvas)));
    for (const timer of this.pulses.values()) clearTimeout(timer);
    this.pulses.clear();
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  private requireIdle(node: CanvasNodeData): void {
    if (this.runs.has(node.id)) throw new ApiError(409, 'This node is already running.');
  }

  private requireOpen(): void {
    if (this.closing) throw new ApiError(503, 'MutuCode is shutting down.');
  }

  private resumeBranch(canvas: CanvasDocument, roots: string[]): void {
    const reachable = new Set(roots);
    for (const source of reachable) {
      this.suppressed.delete(source);
      for (const edge of canvas.edges) if (edge.source === source) reachable.add(edge.target);
    }
  }

  private baseDirectory(canvas: CanvasDocument, node: CanvasNodeData): string {
    return resolve(node.cwd || canvas.workspaceDir);
  }

  private canAutoHandoff(canvas: CanvasDocument, source: CanvasNodeData, target: CanvasNodeData): boolean {
    const targetMode = target.permissionMode ?? 'workspace';
    return targetMode !== 'full' && this.baseDirectory(canvas, target) === (source.lastRunWorkspace ?? this.baseDirectory(canvas, source))
      && permissionRank[targetMode] <= permissionRank[source.lastRunPermissionMode ?? 'plan'];
  }

  private canAutoStart(canvas: CanvasDocument, node: CanvasNodeData, parents: CanvasNodeData[]): boolean {
    return parents.every((parent) => this.canAutoHandoff(canvas, parent, node));
  }

  private holdHandoff(canvas: CanvasDocument, node: CanvasNodeData): void {
    this.pendingQueue.delete(node.id);
    node.status = 'stopped';
    node.errorMessage = handoffReview;
    node.finishedAt = now();
    this.publish(canvas);
    this.emitStatus(canvas, node);
  }

  private worktree(node: CanvasNodeData) {
    return node.worktreePath && node.worktreeBranch ? { path: node.worktreePath, branch: node.worktreeBranch } : undefined;
  }

  private async cleanWorktree(node: CanvasNodeData): Promise<void> {
    const worktree = this.worktree(node);
    if (worktree) await removeWorktree(node.id, worktree);
  }

  private parents(canvas: CanvasDocument, nodeId: string): CanvasNodeData[] {
    return point(nodeId, canvas.edges).map(({ source }) => this.node(canvas, source));
  }

  private parentsWithOutput(canvas: CanvasDocument, nodeId: string): CanvasNodeData[] {
    return this.parents(canvas, nodeId).filter((p) => p.status === 'done' || Boolean(latestNodeOutput(p)));
  }

  private ready(
    canvas: CanvasDocument,
    nodeId: string,
    scheduled = new Set<string>(),
    requireApproval = false,
  ): boolean {
    return this.parents(canvas, nodeId).every((parent) => {
      if (parent.status !== 'done') return false;
      if (scheduled.has(parent.id) || this.runs.has(parent.id) || this.pendingQueue.has(parent.id)) return false;
      if (requireApproval && (parent.awaitingApproval || parent.reworkRequest)) return false;
      return true;
    });
  }

  private maxConcurrent(): number {
    const val = this.getSettings?.().maxConcurrentNodes;
    return typeof val === 'number' && val > 0 ? val : 0;
  }

  private enqueueOrStart(canvas: CanvasDocument, node: CanvasNodeData, parents: CanvasNodeData[], automatic = false): boolean {
    const cap = this.maxConcurrent();
    if (cap > 0 && this.runs.size >= cap) {
      if (!this.pendingQueue.has(node.id)) {
        this.pendingQueue.set(node.id, { canvas, cwd: this.baseDirectory(canvas, node),
          permissionMode: node.permissionMode ?? 'workspace', automatic });
      }
      if (node.status !== 'waiting' || node.awaitingApproval || node.reworkRequest || node.errorMessage) {
        node.status = 'waiting';
        node.errorMessage = node.startedAt = node.finishedAt = node.awaitingApproval = node.reworkRequest = undefined;
        node.livePreview = '';
        this.store.save(canvas);
        this.emitStatus(canvas, node);
      }
      return false;
    }
    this.pendingQueue.delete(node.id);
    this.start(canvas, node, parents);
    return true;
  }

  private drainQueue(): void {
    if (this.closing || this.pendingQueue.size === 0) return;
    const cap = this.maxConcurrent();
    for (const [nodeId, entry] of [...this.pendingQueue.entries()]) {
      if (cap > 0 && this.runs.size >= cap) break;
      this.pendingQueue.delete(nodeId);
      const current = entry.canvas.nodes.find((n) => n.id === nodeId);
      if (!current || this.suppressed.has(nodeId) || this.runs.has(nodeId)) continue;
      if (!this.runnable(entry.canvas, current)) continue;
      const parents = this.parentsWithOutput(entry.canvas, current.id);
      if (entry.cwd !== this.baseDirectory(entry.canvas, current) || entry.permissionMode !== (current.permissionMode ?? 'workspace')
        || (entry.automatic && !this.canAutoStart(entry.canvas, current, parents))) {
        this.holdHandoff(entry.canvas, current);
        continue;
      }
      this.start(entry.canvas, current, parents);
    }
  }

  private emitStatus(canvas: CanvasDocument, node: CanvasNodeData): void {
    const { id: nodeId, status, livePreview, errorMessage, startedAt, finishedAt, worktreePath, worktreeBranch } = node;
    this.emit({ type: 'node:status', canvasId: canvas.id, nodeId, status, livePreview, errorMessage,
      startedAt, finishedAt, worktreePath, worktreeBranch });
  }

  private emitMessage(canvas: CanvasDocument, node: CanvasNodeData, message: NodeMessage): void {
    this.emit({ type: 'node:message', canvasId: canvas.id, nodeId: node.id, message: { ...message } });
  }

  private addMessage(canvas: CanvasDocument, node: CanvasNodeData, message: NodeMessage): void {
    node.messages.push(message);
    this.store.save(canvas);
    this.emitMessage(canvas, node, message);
  }

  private async upstreamContext(parents: UpstreamInput[]): Promise<string> {
    if (!parents.length) return '';
    const settings = this.getSettings?.();
    const perParentMax = settings?.upstreamMaxChars ?? 12_000;
    const totalBudget = Math.max(perParentMax, Math.min(perParentMax * 3, 48_000));
    const maxChars =
      parents.length <= 3 ? perParentMax : Math.max(2_500, Math.floor(totalBudget / parents.length));
    const includeGit = settings?.injectUpstreamGitStatus ?? true;
    const delegatedBlocks: string[] = [];
    const inputs = await Promise.all(parents.map(async ({ id, title, model, lastOutput, delegatedTask, cwd, hasManagedWorktree }) => {
      const status = includeGit ? await gitStatus(cwd, hasManagedWorktree) : undefined;
      const sharedOutput = delegatedTask ? stripDelegateBlocks(lastOutput) : lastOutput;
      const trimmed = sharedOutput.length > maxChars ? `${sharedOutput.slice(0, maxChars)}\n... (truncated to ${maxChars} chars)` : sharedOutput;
      if (delegatedTask) {
        delegatedBlocks.push(
          `<delegated_task from="${xml(title)}" parent_id="${xml(id)}">\n${xml(delegatedTask)}\n</delegated_task>`,
        );
      }
      return [
        `<parent id="${xml(id)}">`,
        `<title>${xml(title)}</title>`,
        `<model>${xml(model)}</model>`,
        `<lastOutput>\n${xml(trimmed)}\n</lastOutput>`,
        ...(status === undefined ? [] : [`<git_status>\n${xml(status)}\n</git_status>`]),
        '</parent>',
      ].join('\n');
    }));
    const validTargetsLine =
      parents.length > 1
        ? `Valid upstream targets: ${parents.map((p) => `"${xml(p.title || p.id)}"`).join(', ')}. You may emit one or more <rework to="EXACT_TITLE"> blocks targeting the specific parent(s) that must revise.`
        : '';
    const reworkProtocol = [
      '<rework_protocol>',
      'If the upstream conclusion or your assigned task has critical gaps, contradictions, or missing decisions that prevent you from completing it reliably, do NOT guess. End your response with:',
      ...(validTargetsLine ? [validTargetsLine] : []),
      `<rework to="${xml(parents[0].title || parents[0].id)}">`,
      'Specific blockers and exact questions the upstream node must resolve before you can proceed.',
      '</rework>',
      '</rework_protocol>',
    ].join('\n');
    return [
      ...delegatedBlocks,
      `<upstream_context>\n${inputs.join('\n')}\n</upstream_context>`,
      reworkProtocol,
    ].join('\n\n');
  }

  private start(
    canvas: CanvasDocument, node: CanvasNodeData, parents: CanvasNodeData[],
    chat?: { request: SendNodeChatRequest; history: NodeMessage[] },
  ): void {
    const controller = new AbortController();
    const resumeCheckpoint =
      node.kind === 'council' && node.members.length > 1 && !chat?.request.targetMemberId
        ? node.councilCheckpoint
        : undefined;
    const preserveSessions = Boolean(chat || resumeCheckpoint);
    const config = {
      ...node,
      cwd: this.baseDirectory(canvas, node),
      members: node.members.map((member) => ({ ...member, sessionId: preserveSessions ? member.sessionId : undefined })),
    };
    const inputs = parents.map((parent) => ({
      id: parent.id,
      title: parent.title,
      model: parent.members.map(({ model }) => model).join(', '),
      lastOutput: latestNodeOutput(parent),
      delegatedTask: parent.delegatedTasks?.[node.id],
      cwd: (parent.useWorktree && parent.worktreePath) || this.baseDirectory(canvas, parent),
      hasManagedWorktree: Boolean(parent.worktreePath),
    }));
    node.status = 'running';
    node.startedAt = now();
    node.finishedAt = node.errorMessage = node.awaitingApproval = node.reworkRequest = undefined;
    node.livePreview = '';
    if (!chat) {
      node.lastOutput = '';
      node.delegatedTasks = undefined;
    }
    const summarySource = chat?.request.message || config.prompt;
    const summary = summarizeTaskTitle(summarySource);
    let renamed = false;
    if (summary && isDefaultCanvasName(canvas.name, canvas.workspaceDir)) {
      canvas.name = summary;
      renamed = true;
    }
    const autoTitleNodes = this.getSettings?.().autoTitleNodes ?? true;
    if (summary && autoTitleNodes && isDefaultNodeTitle(node)) {
      node.title = summary;
      renamed = true;
    }
    if (renamed) {
      this.publish(canvas);
    } else {
      this.store.save(canvas);
    }
    const run: Run = {
      controller,
      finished: Promise.resolve().then(() => this.execute(canvas, node, config, inputs, run, chat)),
    };
    this.runs.set(node.id, run);
    void run.finished.catch((error: unknown) => {
      console.error(`Failed to finalize NodeMesh node ${node.id}:`, error);
    });
    this.emitStatus(canvas, node);
  }

  private async execute(
    canvas: CanvasDocument, node: CanvasNodeData, config: CanvasNodeData & { cwd: string },
    parents: UpstreamInput[], run: Run, chat?: { request: SendNodeChatRequest; history: NodeMessage[] },
  ): Promise<void> {
    const { signal } = run.controller;
    const settings = this.getSettings?.();
    const timeoutMin = settings?.nodeTimeoutMinutes ?? 0;
    let timedOut = false;
    let parsedReworks: ParsedRework[] = [];
    const timeoutHandle =
      timeoutMin > 0
        ? setTimeout(() => {
            timedOut = true;
            run.controller.abort(new Error(`Node execution timed out after ${timeoutMin} minute(s).`));
          }, timeoutMin * 60_000)
        : undefined;
    try {
      signal.throwIfAborted();
      let cwd = config.cwd;
      if (config.useWorktree) {
        const worktree = await ensureWorktree(cwd, node.id, this.worktree(node), settings?.worktreeBranchPrefix);
        if (worktree) {
          node.worktreePath = worktree.path;
          node.worktreeBranch = worktree.branch;
          cwd = (await stat(worktree.cwd).catch(() => undefined))?.isDirectory() ? worktree.cwd : worktree.path;
          if (config.worktreePath !== worktree.path) {
            for (const member of config.members) member.sessionId = undefined;
          }
          this.store.save(canvas);
          this.emitStatus(canvas, node);
        }
      }
      signal.throwIfAborted();
      const context = await this.upstreamContext(parents);
      const customInstr = settings?.customInstructions?.trim();
      const instrBlock = customInstr ? `<custom_instructions>\n${xml(customInstr)}\n</custom_instructions>` : '';
      const children = canvas.edges
        .filter((e) => e.source === node.id)
        .map((e) => canvas.nodes.find((n) => n.id === e.target))
        .filter((n): n is CanvasNodeData => Boolean(n));
      const downstreamGuide = !chat ? buildDownstreamGuide(children) : '';
      const basePrompt =
        config.prompt.trim() ||
        (parents.some((p) => Boolean(p.delegatedTask))
          ? 'Execute the specific instructions in <delegated_task> assigned to you by your upstream node.'
          : parents.length > 0
          ? `Synthesize and continue from the upstream node output(s) to fulfill your role ("${config.title || config.id}").`
          : '');
      const prompt = [instrBlock, basePrompt, context, downstreamGuide].filter(Boolean).join('\n\n');
      const output = await this.runMembers(canvas, node, config, cwd, prompt, context, parents, signal, chat);
      signal.throwIfAborted();
      const runMode = config.permissionMode ?? 'workspace';
      const sameHandoffScope = node.lastRunPermissionMode === runMode && node.lastRunWorkspace === config.cwd;
      node.lastOutput = output;
      node.lastRunPermissionMode = runMode;
      node.lastRunWorkspace = config.cwd;
      const latestChildren = canvas.edges
        .filter((e) => e.source === node.id)
        .map((e) => canvas.nodes.find((n) => n.id === e.target))
        .filter((n): n is CanvasNodeData => Boolean(n));
      const nextDelegations = parseDelegations(output, latestChildren);
      if (nextDelegations || !chat || !sameHandoffScope) node.delegatedTasks = nextDelegations;
      const currentParents = this.parents(canvas, node.id);
      const reworks = parseReworks(output, currentParents);
      parsedReworks = reworks;
      node.reworkRequest = reworks[0] ? { ...reworks[0], createdAt: now() } : undefined;
      node.status = 'done';
    } catch (error) {
      if (error instanceof ProcessTerminationError) run.stopError = error;
      node.status = signal.aborted && !run.stopError && !timedOut ? 'stopped' : 'error';
      if (node.status === 'error') {
        node.errorMessage = timedOut
          ? `Node execution timed out after ${timeoutMin} minute(s).`
          : errorMessage(error);
      } else if (this.closing) {
        node.errorMessage = 'MutuCode server stopped or restarted while this node was running.';
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      node.finishedAt = now();
      if (!run.stopError) this.runs.delete(node.id);
      this.publish(canvas);
      this.emitStatus(canvas, node);
    }
    try {
      if (node.status === 'done' && !this.closing && !this.steering.has(node.id)) {
        // 0. If the user queued follow-up message(s) while this node was running, run the next queued message before cascading downstream
        if (node.queuedMessages?.length && config.cwd === this.baseDirectory(canvas, node)
          && (config.permissionMode ?? 'workspace') === (node.permissionMode ?? 'workspace')) {
          const [nextQueued, ...restQueued] = node.queuedMessages;
          node.queuedMessages = restQueued.length > 0 ? restQueued : undefined;
          this.publish(canvas);
          void this.chat(canvas, node, {
            message: nextQueued.message,
            targetMemberId: nextQueued.targetMemberId,
            mode: 'auto',
          });
          return;
        }

        const autoCascade = canvas.autoCascade ?? this.getSettings?.().autoCascadeDownstream ?? true;
        // 1. Handle downstream rework bounce-back (supports targeting one or multiple upstream parents)
        if (node.reworkRequest) {
          const allReworks = parsedReworks?.length ? parsedReworks : [node.reworkRequest];
          const maxRework = this.getSettings?.().maxReworkRounds ?? 2;
          if (autoCascade) {
            const actionable = allReworks.filter((rw) => {
              const edgeKey = `${rw.targetParentId}->${node.id}`;
              const used = this.reworkCounts.get(edgeKey) ?? 0;
              const parentNode = canvas.nodes.find((n) => n.id === rw.targetParentId);
              return Boolean(parentNode && !parentNode.manualTrigger && !this.runs.has(parentNode.id)
                && used < maxRework && this.canAutoHandoff(canvas, node, parentNode));
            });
            if (actionable.length > 0) {
              for (const rw of actionable) {
                const edgeKey = `${rw.targetParentId}->${node.id}`;
                this.reworkCounts.set(edgeKey, (this.reworkCounts.get(edgeKey) ?? 0) + 1);
                this.reworkNode(canvas, node, {
                  parentNodeId: rw.targetParentId,
                  reason: rw.reason,
                });
              }
              return;
            }
          }
          // In manual-approval mode or after hitting maxReworkRounds, hold and let the user review or click Rework
          return;
        }

        // 2. Normal downstream handoff (auto-advance if enabled, otherwise enter standby awaiting user approval)
        const outgoing = canvas.edges.filter(({ source }) => source === node.id);
        if (outgoing.length > 0) {
          if (autoCascade) {
            this.advance(canvas, node, false);
          } else {
            node.awaitingApproval = true;
            this.publish(canvas);
            this.emitStatus(canvas, node);
          }
        }
      }
    } finally {
      if (!this.closing) this.drainQueue();
    }
  }

  private async runMembers(
    canvas: CanvasDocument, node: CanvasNodeData, config: CanvasNodeData & { cwd: string }, cwd: string, prompt: string,
    context: string, parents: UpstreamInput[], signal: AbortSignal,
    chat?: { request: SendNodeChatRequest; history: NodeMessage[] },
  ): Promise<string> {
    const council = config.kind === 'council' && config.members.length > 1;
    const members = chat?.request.targetMemberId
      ? config.members.filter(({ id }) => id === chat.request.targetMemberId)
      : council ? config.members : config.members.slice(0, 1);
    const cp = council && !chat?.request.targetMemberId ? config.councilCheckpoint : undefined;
    const history = chat?.history.filter(({ content }) => content).map(({ senderLabel, content }) =>
      `<message sender="${xml(senderLabel)}">\n${xml(content)}\n</message>`).join('\n');
    const task = chat
      ? [context, `User follow-up:\n${chat.request.message}`].filter(Boolean).join('\n\n')
      : prompt;
    const groupTask = chat ? [prompt, `User follow-up:\n${chat.request.message}`].filter(Boolean).join('\n\n') : task;
    const startRound = cp ? Math.max(1, cp.round) : 1;
    // In debate mode, both initial runs and @all follow-up messages honor councilRounds (e.g. 4R),
    // and checkpoint resumes continue through all remaining rounds. Relay follow-up chats stay 1 sequential pass.
    const isMultiRoundDebate =
      council &&
      !chat?.request.targetMemberId &&
      (config.councilMode !== 'relay' || (cp ? !cp.wasChat : !chat));
    const rounds = isMultiRoundDebate
      ? Math.max(startRound, cp?.totalRounds ?? 0, config.councilRounds)
      : startRound;
    const foundResumeIdx = cp ? members.findIndex((m) => m.id === cp.memberId) : -1;
    const resumeMemberIdx = cp
      ? foundResumeIdx >= 0
        ? foundResumeIdx
        : Math.min(Math.max(0, cp.memberIndex), Math.max(0, members.length - 1))
      : 0;

    // Prune any empty failed/aborted assistant stub left behind by the exact interrupted member
    if (cp) {
      const idxFromEnd = node.messages.length - 1;
      for (let i = idxFromEnd; i >= Math.max(0, idxFromEnd - 2); i -= 1) {
        const msg = node.messages[i];
        if (msg && msg.role === 'assistant' && msg.memberId === cp.memberId && !msg.content.trim()) {
          node.messages.splice(i, 1);
          this.publish(canvas);
          break;
        }
      }
    }

    const transcript: string[] = cp ? [...cp.transcript] : [];
    let final: string[] = cp ? [...cp.roundFinal] : [];
    const showUpstreamAct = this.getSettings?.().showUpstreamActivity ?? true;
    const upstreamNote =
      showUpstreamAct && parents.length > 0 && context
        ? {
            title: `Upstream context: ${parents.map((p) => `${p.title} (${p.lastOutput.length} chars)`).join(', ')}`,
            detail: parents
              .map((p) => `## ${p.title}\n${p.lastOutput || '(empty)'}`)
              .join('\n\n')
              .slice(0, 4000),
          }
        : undefined;

    const earlyConsensus = this.getSettings?.().debateEarlyConsensus ?? true;

    for (let round = startRound; round <= rounds; round += 1) {
      const isResumedRound = Boolean(cp) && round === startRound;
      if (!isResumedRound) final = [];
      let roundReviewers = isResumedRound && cp ? cp.roundReviewers : 0;
      let roundAgreements = isResumedRound && cp ? cp.roundAgreements : 0;
      const firstIndex = isResumedRound ? resumeMemberIdx : 0;
      for (let index = firstIndex; index < members.length; index += 1) {
        const member = members[index];
        // Persist checkpoint right before each council speaker so error/stop/crash resumes here
        if (council && !chat?.request.targetMemberId) {
          node.councilCheckpoint = {
            round,
            totalRounds: rounds,
            memberIndex: index,
            memberId: member.id,
            memberLabel: member.label,
            transcript: [...transcript],
            roundFinal: [...final],
            roundReviewers,
            roundAgreements,
            wasChat: !isMultiRoundDebate,
          };
          this.store.save(canvas);
        }
        let memberPrompt = task;
        if (council) {
          const lastSpeaker = round === rounds && index === members.length - 1;
          const isDebateReviewer = config.councilMode !== 'relay' && isMultiRoundDebate && index > 0;
          const instruction = config.councilMode === 'relay'
            ? 'Build on the previous handoff and pass a complete, actionable result to the next member.'
            : round === 1 && index === 0 && !chat
              ? 'Propose an initial solution and explain your reasoning.'
              : index === 0 && round > 1
                ? 'Synthesize the critiques from the previous round and refine the solution.'
                : 'Review the previous contributions, critique weaknesses, and improve the solution.';
          const consensusRule =
            isDebateReviewer && earlyConsensus && round < rounds
              ? 'If you fully agree with the current proposal and have no blocking objections, end your reply with [CONSENSUS].'
              : '';
          memberPrompt = [
            groupTask,
            `Council ${config.councilMode}, round ${round}/${rounds}. You are ${member.label}. ${instruction}`,
            consensusRule,
            lastSpeaker ? 'Close with a self-contained synthesis and identify any remaining disagreements.' : '',
            history ? `<thread_context>\n${history}\n</thread_context>` : '',
            transcript.length ? `<council_discussion>\n${transcript.join('\n')}\n</council_discussion>` : '',
          ].filter(Boolean).join('\n\n');
        } else if (chat && !member.sessionId) {
          memberPrompt = [prompt, history ? `<thread_context>\n${history}\n</thread_context>` : '', `User follow-up:\n${chat.request.message}`]
            .filter(Boolean).join('\n\n');
        }
        const content = await this.speak(
          canvas, node, config, member, cwd, memberPrompt, signal,
          council ? round : undefined,
          round === startRound && index === firstIndex ? upstreamNote : undefined,
        );
        const hasConsensus = /\[CONSENSUS\]/i.test(content);
        const cleanContent = content.replace(/\s*\[CONSENSUS\]\s*/gi, '').trim();
        if (hasConsensus) {
          const lastMsg = node.messages.at(-1);
          if (lastMsg && lastMsg.role === 'assistant' && lastMsg.memberId === member.id) {
            lastMsg.content = cleanContent;
            node.livePreview = cleanContent.slice(-240);
            this.store.save(canvas);
            this.emit({ type: 'node:message', canvasId: canvas.id, nodeId: node.id, message: lastMsg });
          }
        }
        if (council && config.councilMode !== 'relay' && isMultiRoundDebate && index > 0) {
          roundReviewers += 1;
          if (hasConsensus) roundAgreements += 1;
        }
        transcript.push(`<message sender="${xml(member.label)}" round="${round}">\n${xml(cleanContent)}\n</message>`);
        final.push(council && members.length > 1 ? `## ${member.label}\n${cleanContent}` : cleanContent);

        // If user queued @all follow-up message(s) mid-council, inject them cleanly right before the next speaker
        const hasMoreSpeakers = index < members.length - 1 || round < rounds;
        if (council && hasMoreSpeakers && node.queuedMessages?.length) {
          let injected = false;
          while (node.queuedMessages.length > 0 && !node.queuedMessages[0].targetMemberId) {
            const nextQueued = node.queuedMessages.shift()!;
            this.addMessage(canvas, node, {
              id: randomUUID(),
              role: 'user',
              senderLabel: 'You',
              content: nextQueued.message,
              createdAt: now(),
            });
            transcript.push(`<message sender="User (Queued Follow-up)" round="${round}">\n${xml(nextQueued.message)}\n</message>`);
            roundAgreements = 0;
            injected = true;
          }
          if (node.queuedMessages.length === 0) node.queuedMessages = undefined;
          if (injected) this.publish(canvas);
        }
      }
      if (council && config.councilMode !== 'relay' && isMultiRoundDebate && earlyConsensus && roundReviewers > 0 && roundAgreements === roundReviewers) {
        break;
      }
    }
    if (council && !chat?.request.targetMemberId) {
      node.councilCheckpoint = undefined;
    }
    return final.join('\n\n').trim();
  }

  private async speak(
    canvas: CanvasDocument, node: CanvasNodeData, config: CanvasNodeData & { cwd: string },
    member: AgentMember, cwd: string, prompt: string,
    signal: AbortSignal, round?: number,
    upstreamNote?: { title: string; detail: string },
  ): Promise<string> {
    signal.throwIfAborted();
    const ts = now();
    const initialActivities = upstreamNote
      ? [
          {
            id: `upstream-${randomUUID()}`,
            kind: 'read' as const,
            title: upstreamNote.title,
            detail: upstreamNote.detail,
            status: 'done' as const,
            startedAt: ts,
            finishedAt: ts,
          },
        ]
      : [];
    const message: NodeMessage = {
      id: randomUUID(), role: 'assistant', senderLabel: member.label, memberId: member.id,
      provider: member.provider, model: member.model, content: '', activities: initialActivities, streaming: true, createdAt: ts, round,
    };
    this.addMessage(canvas, node, message);
    let streaming = true;
    let failed = false;
    try {
      const result = await this.driver.run({
        member: { ...member }, sessionOwner: { canvasId: canvas.id, nodeId: node.id },
        cwd, prompt, permissionMode: config.permissionMode ?? 'workspace', signal,
        onDelta: (delta) => {
          if (signal.aborted || !streaming || !delta) return;
          message.content += delta;
          node.livePreview = message.content.slice(-240);
          this.emit({ type: 'node:chunk', canvasId: canvas.id, nodeId: node.id, messageId: message.id,
            delta, livePreview: node.livePreview });
        },
        onActivity: (activity) => {
          if (signal.aborted || !streaming) return;
          const list = message.activities ?? (message.activities = []);
          const idx = list.findIndex((item) => item.id === activity.id);
          if (idx === -1) list.push(activity);
          else list[idx] = activity;
          if (!message.content.trim() && activity.kind !== 'thinking') {
            node.livePreview = activity.title.slice(0, 200);
          }
          this.emit({
            type: 'node:activity',
            canvasId: canvas.id,
            nodeId: node.id,
            messageId: message.id,
            activity,
            livePreview: node.livePreview,
          });
        },
      });
      signal.throwIfAborted();
      member.sessionId = result.sessionId ?? member.sessionId;
      const current = node.members.find(({ id, provider, model }) =>
        id === member.id && provider === member.provider && model === member.model);
      if (current && this.baseDirectory(canvas, node) === config.cwd && node.useWorktree === config.useWorktree
        && (node.permissionMode ?? 'workspace') === (config.permissionMode ?? 'workspace')) {
        current.sessionId = member.sessionId;
      }
      return (result.output ?? message.content).trim();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      streaming = false;
      message.streaming = false;
      if (message.activities?.length) {
        const end = now();
        message.activities = message.activities.map((a) =>
          a.status === 'running' ? { ...a, status: failed ? 'error' : 'done', finishedAt: end } : a,
        );
      }
      this.store.save(canvas);
      this.emitMessage(canvas, node, message);
    }
  }

  private advance(canvas: CanvasDocument, node: CanvasNodeData, _approvedByUser: boolean): string[] {
    const started: string[] = [];
    const outgoing = canvas.edges.filter(({ source }) => source === node.id);
    if (outgoing.length === 0) return started;

    // Explicit targeted rework (e.g. B2 requested rework from A): only re-run targeted/waiting children,
    // keeping already-done siblings untouched! For a normal run/re-run, advance to ALL outgoing children.
    const targeted = this.reworkTargets.get(node.id);
    this.reworkTargets.delete(node.id);

    const eligibleEdges = outgoing.filter((edge) => {
      const target = this.node(canvas, edge.target);
      if (targeted && targeted.size > 0) {
        if (!targeted.has(target.id) && target.status === 'done') return false;
      }
      return true;
    });

    // Pulse active edges for visual flow feedback
    for (const edge of eligibleEdges) {
      const prior = this.pulses.get(edge.id);
      if (prior) clearTimeout(prior);
      this.emit({ type: 'edge:active', canvasId: canvas.id, edgeId: edge.id, active: true });
      const timer = setTimeout(() => {
        this.pulses.delete(edge.id);
        this.emit({ type: 'edge:active', canvasId: canvas.id, edgeId: edge.id, active: false });
      }, 350);
      timer.unref();
      this.pulses.set(edge.id, timer);
    }

    // Phase 1: Topologically invalidate ALL stale eligible descendants BEFORE checking readiness.
    // This guarantees skip-layer/shortcut DAGs (e.g. A->B->C AND A->C) NEVER launch C with stale B
    // regardless of edge ordering, and multi-stage re-runs (1+N+1, N+1+N) stay strictly consistent.
    const directCandidates: CanvasNodeData[] = [];
    for (const edge of eligibleEdges) {
      const target = this.node(canvas, edge.target);
      if (
        this.runnable(canvas, target) &&
        !target.manualTrigger &&
        !this.suppressed.has(target.id) &&
        !this.runs.has(target.id)
      ) {
        directCandidates.push(target);
      }
    }

    const waveVisited = new Set<string>();
    const waveQueue = [...directCandidates.map((n) => n.id)];
    let invalidatedAny = false;
    while (waveQueue.length > 0) {
      const id = waveQueue.shift()!;
      if (waveVisited.has(id)) continue;
      waveVisited.add(id);
      const item = canvas.nodes.find((n) => n.id === id);
      if (!item) continue;
      if (item.manualTrigger || this.suppressed.has(id) || !this.runnable(canvas, item)) continue;
      if (!this.runs.has(id) && !this.pendingQueue.has(id)) {
        if (item.status !== 'waiting' || item.awaitingApproval || item.reworkRequest || item.errorMessage) {
          item.status = 'waiting';
          item.errorMessage = item.awaitingApproval = item.reworkRequest = undefined;
          item.livePreview = '';
          invalidatedAny = true;
        }
      }
      for (const edge of canvas.edges) {
        if (edge.source === id) waveQueue.push(edge.target);
      }
    }

    // Phase 2: Launch every direct candidate whose ALL parents are done + approved + not waiting/running.
    const startedSet = new Set<string>();
    for (const target of directCandidates) {
      if (this.runs.has(target.id) || this.pendingQueue.has(target.id)) continue;
      if (this.ready(canvas, target.id, new Set(), true)) {
        const parents = this.parents(canvas, target.id);
        if (!this.canAutoStart(canvas, target, parents)) {
          this.holdHandoff(canvas, target);
          continue;
        }
        const launchedNow = this.enqueueOrStart(canvas, target, parents, true);
        if (launchedNow) {
          started.push(target.id);
          startedSet.add(target.id);
        }
      }
    }

    // Persist & emit 'waiting' status for nodes in the wave that did not immediately start in Phase 2
    if (invalidatedAny) {
      this.store.save(canvas);
      for (const id of waveVisited) {
        if (startedSet.has(id)) continue;
        const item = canvas.nodes.find((n) => n.id === id);
        if (item && item.status === 'waiting') this.emitStatus(canvas, item);
      }
    }

    return started;
  }
}
