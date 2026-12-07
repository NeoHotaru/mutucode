import { createInterface } from 'node:readline';
import { lstat, readFile } from 'node:fs/promises';
import type { ActivityKind, ActivityStatus, PermissionMode, TokenUsage, ToolActivity } from '../../../shared/types';
import { assertRealPathInside, resolveInside } from '../workspace';
import { recordProviderDiagnostic } from './diagnostics';
import { killProcessTree, spawnProvider } from './process';
import type { AgentRunRequest, AgentRunResult } from './types';

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRpc {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function extractChunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        const rec = asRecord(item);
        return asString(rec?.text) ?? '';
      })
      .join('');
  }
  const rec = asRecord(content);
  return asString(rec?.text) ?? asString(update.text) ?? '';
}

function mapAcpToolKind(rawKind: string | undefined, title: string): ActivityKind {
  const k = (rawKind ?? '').toLowerCase();
  const t = title.toLowerCase();
  if (k === 'read' || t.includes('read')) return 'read';
  if (k === 'edit' || k === 'delete' || k === 'move' || t.includes('edit') || t.includes('write')) return 'edit';
  if (k === 'search' || k === 'fetch' || t.includes('search') || t.includes('grep')) return 'search';
  if (k === 'execute' || t.includes('shell') || t.includes('bash') || t.includes('command')) return 'command';
  if (k === 'think' || t.includes('think')) return 'thinking';
  return 'tool';
}

function mapAcpStatus(rawStatus: string | undefined): ActivityStatus {
  const s = (rawStatus ?? '').toLowerCase();
  if (s === 'completed' || s === 'done' || s === 'succeeded') return 'done';
  if (s === 'failed' || s === 'error' || s === 'cancelled') return 'error';
  return 'running';
}

function pickPermissionOptionId(
  options: unknown,
  permissionMode: PermissionMode,
  allowed: boolean,
): string | undefined {
  if (!Array.isArray(options) || options.length === 0) return undefined;
  const items = options
    .map((o) => asRecord(o))
    .filter((o): o is Record<string, unknown> => Boolean(o))
    .map((o) => ({
      optionId: asString(o.optionId) ?? asString(o.id),
      kind: (asString(o.kind) ?? '').toLowerCase(),
    }))
    .filter((o): o is { optionId: string; kind: string } => Boolean(o.optionId));

  if (items.length === 0) return undefined;
  if (allowed) {
    const allow = (permissionMode === 'full' && items.find((i) => i.kind === 'allow_always'))
      || items.find((i) => i.kind === 'allow_once');
    if (allow) return allow.optionId;
  }

  for (const k of ['reject_once', 'reject_always']) {
    const hit = items.find((i) => i.kind === k);
    if (hit) return hit.optionId;
  }
  return undefined;
}

async function permitsToolCall(cwd: string, permissionMode: PermissionMode, toolCall?: Record<string, unknown>) {
  if (permissionMode === 'full') return true;
  const kind = asString(toolCall?.kind)?.toLowerCase();
  if (kind === 'think') return true;
  const writes = kind === 'edit' || kind === 'delete' || kind === 'move';
  if (kind !== 'read' && kind !== 'search' && !(writes && permissionMode === 'workspace')) return false;
  const locations = toolCall?.locations;
  if (!Array.isArray(locations) || locations.length < (kind === 'move' ? 2 : 1)) return false;
  for (const location of locations) {
    const path = asString(asRecord(location)?.path);
    const safe = path && resolveInside(cwd, path);
    if (!safe || (writes && !safe.rel) || safe.rel.split('/').some((segment) =>
      ['.git', '.nodemesh-worktrees'].includes(segment.toLowerCase()))) return false;
    const verified = await assertRealPathInside(cwd, safe.abs, writes ? 'parents' : false);
    const file = await lstat(verified).catch((error: NodeJS.ErrnoException) => {
      if (!writes || error.code !== 'ENOENT') throw error;
    });
    if (file?.isSymbolicLink() || (file?.isFile() && file.nlink > 1)) return false;
  }
  return true;
}

/**
 * Universal Agent Client Protocol (ACP) stdio runner.
 * Speaks JSON-RPC 2.0 over stdin/stdout so any ACP-compliant coding agent
 * (Antigravity `agy acp`, GitHub Copilot `copilot --acp`, Kimi `kimi acp`, Goose `goose acp`,
 * Augment `auggie --acp`, Gemini CLI, Kilo Code, etc.) runs natively in NodeMesh.
 */
export async function runAcpTurn(
  binary: string,
  acpArgs: string[],
  request: AgentRunRequest,
): Promise<AgentRunResult> {
  const { member, cwd, prompt, permissionMode = 'workspace', signal, onDelta, onActivity } = request;
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const child = spawnProvider(binary, acpArgs, cwd, member.provider);
  const startedMs = Date.now();
  const pending = new Map<number, PendingRpc>();
  let nextId = 1;
  let stderr = '';
  const stdoutLines: string[] = [];
  let exitCode: number | null | undefined;
  let agentVersion: string | undefined;
  let sessionId = member.sessionId;
  let prompting = false;
  let thinkingId: string | undefined;
  let thinkingBuffer = '';
  let closed = false;
  let fatalError: Error | undefined;
  const seenTools = new Map<string, ToolActivity>();

  const sendMessage = (payload: Record<string, unknown>) => {
    if (closed || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  };

  const rpc = (method: string, params: Record<string, unknown>, timeoutMs = 45_000): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error(`ACP process exited before calling ${method}.`));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ACP request ${method} timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      sendMessage({ id, method, params });
    });

  const flushPending = (err: Error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  const emitThinking = (chunk: string) => {
    if (!onActivity || !chunk) return;
    if (!thinkingId) {
      thinkingId = `acp-think-${Date.now().toString(36)}`;
      thinkingBuffer = '';
    }
    thinkingBuffer += chunk;
    onActivity({
      id: thinkingId,
      kind: 'thinking',
      title: 'Thinking',
      detail: thinkingBuffer.slice(0, 8_000),
      status: 'running',
      startedAt: new Date().toISOString(),
    });
  };

  const finishThinking = () => {
    if (!onActivity || !thinkingId) return;
    onActivity({
      id: thinkingId,
      kind: 'thinking',
      title: 'Thinking',
      detail: thinkingBuffer.slice(0, 8_000),
      status: 'done',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    thinkingId = undefined;
    thinkingBuffer = '';
  };

  const handleNotification = (msg: JsonRpcMessage) => {
    // Gate on prompting so ACP session/load history replay never pollutes the new turn's output or transcript.
    if (!prompting || msg.method !== 'session/update') return;
    const params = asRecord(msg.params);
    const update = asRecord(params?.update) ?? params;
    if (!update) return;
    const kind = asString(update.sessionUpdate) ?? asString(update.type) ?? '';

    if (kind === 'agent_message_chunk' || kind === 'message_chunk') {
      finishThinking();
      const text = extractChunkText(update);
      if (text) onDelta(text);
      return;
    }

    if (kind === 'agent_thought_chunk' || kind === 'thought_chunk') {
      const text = extractChunkText(update);
      emitThinking(text);
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      finishThinking();
      if (!onActivity) return;
      const callId = asString(update.toolCallId) ?? asString(update.id) ?? `acp-tool-${Date.now().toString(36)}`;
      const prev = seenTools.get(callId);
      const title = asString(update.title) ?? prev?.title ?? asString(update.kind) ?? 'Tool call';
      const rawKind = asString(update.kind);
      const locations = Array.isArray(update.locations) ? update.locations : [];
      const firstLoc = asRecord(locations[0]);
      const filePath = asString(firstLoc?.path) ?? prev?.filePath;
      const status = mapAcpStatus(asString(update.status) ?? prev?.status);
      const rawInput = update.rawInput ? JSON.stringify(update.rawInput) : undefined;
      const rawOutput = update.rawOutput ? JSON.stringify(update.rawOutput) : undefined;
      const detail = (rawOutput ?? rawInput ?? prev?.detail)?.slice(0, 2_000);
      const activity: ToolActivity = {
        id: callId,
        kind: prev?.kind ?? mapAcpToolKind(rawKind, title),
        title,
        ...(detail ? { detail } : {}),
        ...(filePath ? { filePath } : {}),
        status,
        startedAt: prev?.startedAt ?? new Date().toISOString(),
        ...(status !== 'running' ? { finishedAt: new Date().toISOString() } : {}),
      };
      seenTools.set(callId, activity);
      onActivity(activity);
    }
  };

  const handleServerRequest = async (msg: JsonRpcMessage) => {
    if (msg.id === undefined || !msg.method) return;
    if (msg.method === 'session/request_permission') {
      const params = asRecord(msg.params);
      const toolCall = asRecord(params?.toolCall);
      const allowed = prompting && !signal.aborted && sessionId !== undefined && params?.sessionId === sessionId
        && await permitsToolCall(cwd, permissionMode, toolCall).catch(() => false);
      const optionId = pickPermissionOptionId(params?.options, permissionMode, allowed && prompting && !signal.aborted);
      sendMessage({
        id: msg.id,
        result: optionId
          ? { outcome: { outcome: 'selected', optionId } }
          : { outcome: { outcome: 'cancelled' } },
      });
      return;
    }
    sendMessage({
      id: msg.id,
      error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
    });
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-8_192);
  });

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (raw) => {
    const trimmed = raw.trim();
    if (trimmed) {
      stdoutLines.push(trimmed.slice(0, 320));
      if (stdoutLines.length > 40) stdoutLines.shift();
    }
    if (!trimmed.startsWith('{')) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      return;
    }
    if (msg.id !== undefined && !msg.method) {
      const entry = pending.get(Number(msg.id));
      if (!entry) return;
      pending.delete(Number(msg.id));
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || `ACP error ${msg.error.code ?? ''}`.trim()));
      } else {
        entry.resolve(asRecord(msg.result) ?? {});
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      void handleServerRequest(msg);
      return;
    }
    if (msg.method) {
      handleNotification(msg);
    }
  });

  const exited = new Promise<void>((resolve) => {
    child.once('error', (err) => {
      closed = true;
      fatalError = err;
      flushPending(err);
      resolve();
    });
    child.once('close', (code) => {
      closed = true;
      exitCode = code;
      lines.close();
      const err = new Error(stderr.trim() || `ACP agent exited with code ${code ?? 1}.`);
      flushPending(err);
      resolve();
    });
  });

  const abort = () => {
    if (sessionId) {
      sendMessage({ method: 'session/cancel', params: { sessionId } });
    }
    void killProcessTree(child).catch(() => child.kill());
  };
  signal.addEventListener('abort', abort, { once: true });

  try {
    const init = await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'mutucode', version: '1.0.0' },
    });
    const agentInfo = asRecord(init.agentInfo);
    if (agentInfo) {
      agentVersion = [asString(agentInfo.name), asString(agentInfo.version)].filter(Boolean).join(' ');
    }
    const agentCaps = asRecord(init.agentCapabilities);
    const canLoad = Boolean(agentCaps?.loadSession);

    let activeSessionId: string | undefined;
    let didResume = false;
    if (sessionId && canLoad) {
      try {
        await rpc('session/load', { sessionId, cwd, mcpServers: [] });
        activeSessionId = sessionId;
        didResume = true;
      } catch {
        activeSessionId = undefined;
      }
    }
    if (!activeSessionId) {
      const created = await rpc('session/new', { cwd, mcpServers: [] });
      activeSessionId = asString(created.sessionId);
      if (!activeSessionId) {
        throw new Error('ACP agent did not return a sessionId from session/new.');
      }
    }
    sessionId = activeSessionId;

    if (member.model && !/^(?:default|auto)$/i.test(member.model)) {
      await rpc('session/set_model', { sessionId, modelId: member.model }, 10_000).catch(() => {});
    }
    if (permissionMode === 'plan') {
      try {
        await rpc('session/set_mode', { sessionId, modeId: 'plan' }, 10_000);
      } catch (error) {
        throw new Error('This ACP provider did not enable Plan mode. The prompt was withheld.', { cause: error });
      }
    }

    const effectivePrompt = didResume ? prompt : (request.coldPrompt ?? prompt);
    const promptCaps = asRecord(agentCaps?.promptCapabilities);
    const promptBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: effectivePrompt }];
    if (promptCaps?.image && request.attachments?.length) {
      for (const att of request.attachments) {
        if (att.kind !== 'image') continue;
        try {
          const buf = await readFile(att.path);
          if (buf.length > 12 * 1024 * 1024) continue;
          promptBlocks.push({
            type: 'image',
            data: buf.toString('base64'),
            mimeType: att.mimeType,
          });
        } catch {
          // Best-effort: fallback path is still included in <attached_files>
        }
      }
    }
    // Prompt turns can take many minutes; timeout is enforced by DagEngine's nodeTimeoutMinutes & AbortSignal.
    prompting = true;
    const promptRes = await rpc(
      'session/prompt',
      {
        sessionId,
        prompt: promptBlocks,
      },
      60 * 60 * 1000,
    );

    const rawUsage = asRecord(promptRes.usage);
    const numField = (rec: Record<string, unknown> | undefined, ...keys: string[]): number | undefined => {
      if (!rec) return undefined;
      for (const k of keys) {
        const v = rec[k];
        if (typeof v === 'number' && Number.isFinite(v)) return v;
      }
      return undefined;
    };
    const rawIn = numField(rawUsage, 'inputTokens', 'input_tokens');
    const rawOut = numField(rawUsage, 'outputTokens', 'output_tokens');
    const rawThought = numField(rawUsage, 'thoughtTokens', 'thought_tokens') ?? 0;
    const rawTotal = numField(rawUsage, 'totalTokens', 'total_tokens');
    const cachedRead = numField(
      rawUsage,
      'cachedReadTokens',
      'cached_read_tokens',
      'cacheReadTokens',
      'cache_read_tokens',
      'cachedInputTokens',
      'cached_input_tokens',
    );
    const cachedWrite = numField(
      rawUsage,
      'cachedWriteTokens',
      'cached_write_tokens',
      'cacheWriteTokens',
      'cache_write_tokens',
    ) ?? 0;
    const hasSplitCacheKey =
      numField(rawUsage, 'cachedReadTokens', 'cached_read_tokens', 'cacheReadTokens', 'cache_read_tokens') !== undefined;

    let totalInput = rawIn ?? 0;
    if (cachedRead !== undefined && cachedRead > 0) {
      if (rawTotal !== undefined && rawIn !== undefined && rawOut !== undefined) {
        const sumExclusive = rawIn + cachedRead + cachedWrite + rawOut + rawThought;
        const sumInclusive = rawIn + rawOut + rawThought;
        if (Math.abs(sumExclusive - rawTotal) <= Math.abs(sumInclusive - rawTotal)) {
          totalInput = rawIn + cachedRead + cachedWrite;
        }
      } else if (hasSplitCacheKey || (rawIn !== undefined && cachedRead > rawIn)) {
        totalInput = (rawIn ?? 0) + cachedRead + cachedWrite;
      }
    }
    const usage: TokenUsage | undefined =
      rawIn !== undefined || rawOut !== undefined || cachedRead !== undefined
        ? {
            inputTokens: totalInput,
            outputTokens: (rawOut ?? 0) + rawThought,
            ...(cachedRead !== undefined && cachedRead > 0
              ? { cachedInputTokens: Math.min(cachedRead, totalInput) }
              : {}),
          }
        : undefined;

    finishThinking();
    if (fatalError) throw fatalError;
    recordProviderDiagnostic({
      providerId: member.provider,
      protocol: 'acp',
      ok: true,
      durationMs: Date.now() - startedMs,
      cliVersion: agentVersion,
      command: binary,
      args: acpArgs,
      exitCode: 0,
      stdoutTail: stdoutLines,
      stderrTail: stderr.split('\n'),
    });
    return {
      sessionId: canLoad ? sessionId : undefined,
      resumed: didResume,
      ...(usage ? { usage } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const fullMsg = stderr.trim() && !msg.includes(stderr.trim()) ? `${msg}\n${stderr.trim()}` : msg;
    recordProviderDiagnostic({
      providerId: member.provider,
      protocol: 'acp',
      ok: false,
      durationMs: Date.now() - startedMs,
      cliVersion: agentVersion,
      command: binary,
      args: acpArgs,
      exitCode,
      error: fullMsg,
      stdoutTail: stdoutLines,
      stderrTail: stderr.split('\n'),
    });
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    throw new Error(fullMsg);
  } finally {
    prompting = false;
    signal.removeEventListener('abort', abort);
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    if (!closed) {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            void killProcessTree(child).catch(() => child.kill()).finally(resolve);
          }, 400);
          t.unref();
        }),
      ]);
    }
  }
}
