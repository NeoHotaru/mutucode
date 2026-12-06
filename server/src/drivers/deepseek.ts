import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { ActivityKind, PermissionMode, ProviderModelOption, ToolActivity } from '../../../shared/types';
import { listWorkspaceFiles, readWorkspaceFile, resolveInside } from '../workspace';
import { recordProviderDiagnostic } from './diagnostics';
import { killProcessTree } from './process';
import { getProviderApiConfig } from './secrets';
import type { AgentRunRequest, AgentRunResult } from './types';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

const sessions = new Map<string, ChatMessage[]>();
const MAX_SESSIONS = 40;
const MAX_TOOL_ROUNDS = 16;

function saveSession(id: string, messages: ChatMessage[]): void {
  if (sessions.size >= MAX_SESSIONS && !sessions.has(id)) {
    const oldest = sessions.keys().next().value;
    if (oldest) sessions.delete(oldest);
  }
  sessions.set(id, messages.slice(-60));
}

function endpointUrl(baseUrl: string, path: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  return clean.endsWith('/v1') ? `${clean}${path}` : `${clean}/v1${path}`;
}

export const DEEPSEEK_EFFORTS = ['none', 'low', 'high', 'max'] as const;
export const DEEPSEEK_REASONER_EFFORTS = ['low', 'high', 'max'] as const;

function deepseekModelOption(id: string): ProviderModelOption {
  if (id === 'deepseek-reasoner') {
    return {
      id,
      label: 'DeepSeek Reasoner',
      efforts: [...DEEPSEEK_REASONER_EFFORTS],
      defaultEffort: 'high',
    };
  }
  if (id === 'deepseek-chat') {
    return {
      id,
      label: 'DeepSeek Chat',
      efforts: [...DEEPSEEK_EFFORTS],
      defaultEffort: 'none',
    };
  }
  return {
    id,
    label: id,
    efforts: [...DEEPSEEK_EFFORTS],
    defaultEffort: 'high',
  };
}

export async function probeOpenAiModels(baseUrl: string, apiKey: string): Promise<ProviderModelOption[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  timer.unref();
  try {
    const res = await fetch(endpointUrl(baseUrl, '/models'), {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`API returned ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    }
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    const list = Array.isArray(json.data) ? json.data : [];
    const seen = new Set<string>();
    const out: ProviderModelOption[] = [];
    for (const item of list) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(deepseekModelOption(id));
    }
    return out;
  } finally {
    clearTimeout(timer);
  }
}

const READ_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and folders inside the workspace directory.',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string', description: 'Relative directory path inside workspace (default ".")' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file inside the workspace directory.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string', description: 'Relative file path inside workspace' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search for a text substring across workspace files (up to 40 matches).',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Case-insensitive text to search for' },
          dir: { type: 'string', description: 'Optional relative subdirectory' },
        },
      },
    },
  },
];

const WRITE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a text file inside the workspace directory.',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace' },
          content: { type: 'string', description: 'Full file content' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact text block in an existing workspace file.',
      parameters: {
        type: 'object',
        required: ['path', 'old_text', 'new_text'],
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace' },
          old_text: { type: 'string', description: 'Exact text to find' },
          new_text: { type: 'string', description: 'Replacement text' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command inside the workspace directory and return stdout/stderr.',
      parameters: {
        type: 'object',
        required: ['command'],
        properties: { command: { type: 'string', description: 'Command to run in workspace' } },
      },
    },
  },
];

const IGNORED_SEARCH_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.venv', '__pycache__']);

async function searchWorkspace(cwd: string, query: string, relDir = ''): Promise<string> {
  const safe = resolveInside(cwd, relDir || '.');
  if (!safe) return 'Error: directory escapes workspace.';
  const needle = query.toLowerCase();
  const hits: string[] = [];

  async function walk(absDir: string, prefix: string, depth: number): Promise<void> {
    if (hits.length >= 40 || depth > 6) return;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (hits.length >= 40) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!IGNORED_SEARCH_DIRS.has(entry.name)) {
          await walk(join(absDir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name, depth + 1);
        }
        continue;
      }
      const full = join(absDir, entry.name);
      try {
        const info = await stat(full);
        if (info.size > 200_000) continue;
        const text = await readFile(full, 'utf8');
        if (text.includes('\0')) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < 40; i += 1) {
          if (lines[i].toLowerCase().includes(needle)) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
          }
        }
      } catch {
        /* ignore unreadable file */
      }
    }
  }

  await walk(safe.abs, safe.rel, 0);
  return hits.length > 0 ? hits.join('\n') : `No matches for "${query}".`;
}

async function runWorkspaceShell(cwd: string, command: string, signal: AbortSignal): Promise<string> {
  const isWin = process.platform === 'win32';
  const child = spawn(
    isWin ? 'powershell.exe' : 'sh',
    isWin ? ['-NoProfile', '-Command', command] : ['-c', command],
    { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  const append = (chunk: string) => {
    out = (out + chunk).slice(-16_000);
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);

  return new Promise<string>((resolveOut) => {
    const abort = () => void killProcessTree(child).catch(() => child.kill());
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
      append('\n(Command timed out after 60s)');
      abort();
    }, 60_000);
    timer.unref();
    child.once('error', (err) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolveOut(`Error: ${err.message}`);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolveOut(`Exit code: ${code ?? 0}\n${out.trim()}`);
    });
  });
}

async function executeTool(
  name: string,
  rawArgs: string,
  cwd: string,
  permissionMode: PermissionMode,
  signal: AbortSignal,
): Promise<{ output: string; kind: ActivityKind; title: string; filePath?: string; isError?: boolean }> {
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return { output: 'Error: invalid JSON arguments.', kind: 'tool', title: name, isError: true };
  }

  if (name === 'list_files') {
    const dir = typeof args.dir === 'string' ? args.dir : '';
    const res = await listWorkspaceFiles(cwd, dir);
    const lines = res.entries.map((e) => `${e.isDir ? '[dir]' : '[file]'} ${e.relPath}`);
    return { output: lines.join('\n') || '(empty directory)', kind: 'search', title: `List: ${dir || '.'}` };
  }

  if (name === 'read_file') {
    const path = typeof args.path === 'string' ? args.path : '';
    const res = await readWorkspaceFile(cwd, path);
    return {
      output: res.binary ? '(binary file)' : res.content,
      kind: 'read',
      title: `Read: ${path}`,
      filePath: path,
    };
  }

  if (name === 'search_files') {
    const query = typeof args.query === 'string' ? args.query : '';
    const dir = typeof args.dir === 'string' ? args.dir : '';
    const output = await searchWorkspace(cwd, query, dir);
    return { output, kind: 'search', title: `Search: ${query.slice(0, 60)}` };
  }

  if (permissionMode === 'plan') {
    return {
      output: 'Denied: node is running in read-only Plan mode.',
      kind: 'tool',
      title: `${name} (blocked in plan mode)`,
      isError: true,
    };
  }

  if (name === 'write_file') {
    const path = typeof args.path === 'string' ? args.path : '';
    const content = typeof args.content === 'string' ? args.content : '';
    const safe = resolveInside(cwd, path);
    if (!safe || !safe.rel) {
      return { output: 'Error: path escapes workspace.', kind: 'edit', title: `Write: ${path}`, isError: true };
    }
    await mkdir(dirname(safe.abs), { recursive: true });
    await writeFile(safe.abs, content, 'utf8');
    return { output: `Wrote ${content.length} chars to ${safe.rel}.`, kind: 'edit', title: `Write: ${safe.rel}`, filePath: safe.rel };
  }

  if (name === 'edit_file') {
    const path = typeof args.path === 'string' ? args.path : '';
    const oldText = typeof args.old_text === 'string' ? args.old_text : '';
    const newText = typeof args.new_text === 'string' ? args.new_text : '';
    const safe = resolveInside(cwd, path);
    if (!safe || !safe.rel) {
      return { output: 'Error: path escapes workspace.', kind: 'edit', title: `Edit: ${path}`, isError: true };
    }
    const existing = await readFile(safe.abs, 'utf8');
    if (!existing.includes(oldText)) {
      return { output: 'Error: old_text not found in file.', kind: 'edit', title: `Edit: ${safe.rel}`, filePath: safe.rel, isError: true };
    }
    await writeFile(safe.abs, existing.replace(oldText, newText), 'utf8');
    return { output: `Updated ${safe.rel}.`, kind: 'edit', title: `Edit: ${safe.rel}`, filePath: safe.rel };
  }

  if (name === 'run_command') {
    const command = typeof args.command === 'string' ? args.command : '';
    if (!command.trim()) return { output: 'Error: empty command.', kind: 'command', title: 'Command', isError: true };
    const output = await runWorkspaceShell(cwd, command, signal);
    return { output, kind: 'command', title: command.slice(0, 80) };
  }

  return { output: `Unknown tool: ${name}`, kind: 'tool', title: name, isError: true };
}

/**
 * Native DeepSeek (OpenAI-compatible SSE) Agentic Runner:
 * - Streams `reasoning_content` (thinking) & `content` deltas in real time.
 * - Executes local workspace tools respecting NodeMesh's permissionMode (plan vs workspace/full).
 * - Maintains per-session conversation history for interactive follow-ups and council debates.
 */
export async function runDeepSeekTurn(
  request: AgentRunRequest,
  overrideConfig?: { apiKey: string; baseUrl: string },
): Promise<AgentRunResult> {
  const { member, cwd, prompt, permissionMode = 'workspace', signal, onDelta, onActivity } = request;
  signal.throwIfAborted();

  const cfg = overrideConfig ?? getProviderApiConfig('deepseek');
  if (!cfg.apiKey) {
    throw new Error('DeepSeek API Key is not configured. Add it in Settings → Providers → DeepSeek.');
  }

  const sessionId = member.sessionId || `ds-${randomUUID()}`;
  const history: ChatMessage[] = sessions.get(sessionId)
    ? [...sessions.get(sessionId)!]
    : [
        {
          role: 'system',
          content: [
            `You are DeepSeek running inside MutuCode on workspace: ${resolve(cwd)}.`,
            permissionMode === 'plan'
              ? 'You are in read-only Plan mode: use list_files, read_file, and search_files to inspect the codebase, then respond cleanly.'
              : 'You can inspect, edit, and test files inside the workspace using your tools.',
          ].join(' '),
        },
      ];

  history.push({ role: 'user', content: prompt });

  const model = member.model || 'deepseek-reasoner';
  const rawEffort = (member.effort ?? '').trim().toLowerCase();
  const reasoningBody: Record<string, unknown> = {};
  if (rawEffort === 'none') {
    reasoningBody.thinking = { type: 'disabled' };
  } else if (rawEffort) {
    const mappedEffort =
      rawEffort === 'low' || rawEffort === 'minimal'
        ? 'low'
        : rawEffort === 'max' || rawEffort === 'ultra' || rawEffort === 'ultrathink'
        ? 'max'
        : 'high';
    reasoningBody.thinking = { type: 'enabled' };
    reasoningBody.reasoning_effort = mappedEffort;
  }
  const tools = permissionMode === 'plan' ? READ_TOOLS : [...READ_TOOLS, ...WRITE_TOOLS];
  const startedMs = Date.now();
  let fullOutput = '';

  try {
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    signal.throwIfAborted();
    const res = await fetch(endpointUrl(cfg.baseUrl, '/chat/completions'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: history,
        tools,
        stream: true,
        ...reasoningBody,
      }),
      signal,
    });

    if (!res.ok || !res.body) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`DeepSeek API error (${res.status}): ${errBody.slice(0, 400) || res.statusText}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let contentText = '';
    let reasoningText = '';
    const thinkId = `ds-think-${round}-${Date.now().toString(36)}`;
    let thinkStarted = false;
    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();

    const finishThink = () => {
      if (!thinkStarted || !onActivity) return;
      thinkStarted = false;
      onActivity({
        id: thinkId,
        kind: 'thinking',
        title: 'Thinking',
        detail: reasoningText.slice(0, 8_000),
        status: 'done',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      });
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const rawLine = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!rawLine.startsWith('data:')) continue;
          const payload = rawLine.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let chunk: {
            choices?: Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }
          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;

          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            reasoningText += delta.reasoning_content;
            thinkStarted = true;
            onActivity?.({
              id: thinkId,
              kind: 'thinking',
              title: 'Thinking',
              detail: reasoningText.slice(0, 8_000),
              status: 'running',
              startedAt: new Date().toISOString(),
            });
          }

          if (typeof delta.content === 'string' && delta.content) {
            finishThink();
            contentText += delta.content;
            fullOutput += delta.content;
            if (!signal.aborted) onDelta(delta.content);
          }

          if (Array.isArray(delta.tool_calls)) {
            finishThink();
            for (const tc of delta.tool_calls) {
              const i = typeof tc.index === 'number' ? tc.index : 0;
              const prev = toolCalls.get(i) ?? { id: tc.id || `call_${round}_${i}`, name: '', arguments: '' };
              if (tc.id) prev.id = tc.id;
              if (tc.function?.name) prev.name += tc.function.name;
              if (tc.function?.arguments) prev.arguments += tc.function.arguments;
              toolCalls.set(i, prev);
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    finishThink();

    const orderedTools = [...toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => ({
        id: tc.id,
        type: 'function' as const,
        function: { name: tc.name, arguments: tc.arguments },
      }));

    history.push({
      role: 'assistant',
      content: contentText || null,
      ...(reasoningText ? { reasoning_content: reasoningText } : {}),
      ...(orderedTools.length > 0 ? { tool_calls: orderedTools } : {}),
    });

    if (orderedTools.length === 0) {
      saveSession(sessionId, history);
      recordProviderDiagnostic({
        providerId: 'deepseek',
        protocol: 'api',
        ok: true,
        durationMs: Date.now() - startedMs,
        command: `POST ${endpointUrl(cfg.baseUrl, '/chat/completions')}`,
        args: [`model=${model}`, ...(rawEffort ? [`effort=${rawEffort}`] : [])],
        stdoutTail: [`rounds=${round + 1}`, `outputChars=${fullOutput.length}`],
      });
      return { sessionId, output: fullOutput };
    }

    // Execute requested tools sequentially and append tool responses for next turn
    for (const tc of orderedTools) {
      signal.throwIfAborted();
      const startedAt = new Date().toISOString();
      const pendingAct: ToolActivity = {
        id: tc.id,
        kind: 'tool',
        title: tc.function.name,
        detail: tc.function.arguments.slice(0, 500),
        status: 'running',
        startedAt,
      };
      onActivity?.(pendingAct);

      let result: Awaited<ReturnType<typeof executeTool>>;
      try {
        result = await executeTool(tc.function.name, tc.function.arguments, cwd, permissionMode, signal);
      } catch (err) {
        result = {
          output: `Error: ${err instanceof Error ? err.message : String(err)}`,
          kind: 'tool',
          title: tc.function.name,
          isError: true,
        };
      }

      onActivity?.({
        id: tc.id,
        kind: result.kind,
        title: result.title,
        ...(result.filePath ? { filePath: result.filePath } : {}),
        detail: result.output.slice(0, 1_500),
        status: result.isError ? 'error' : 'done',
        startedAt,
        finishedAt: new Date().toISOString(),
      });

      history.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.function.name,
        content: result.output.slice(0, 24_000),
      });
    }

    if (contentText && !contentText.endsWith('\n')) {
      fullOutput += '\n\n';
      if (!signal.aborted) onDelta('\n\n');
    }
  }

  saveSession(sessionId, history);
  recordProviderDiagnostic({
    providerId: 'deepseek',
    protocol: 'api',
    ok: true,
    durationMs: Date.now() - startedMs,
    command: `POST ${endpointUrl(cfg.baseUrl, '/chat/completions')}`,
    args: [`model=${model}`, ...(rawEffort ? [`effort=${rawEffort}`] : [])],
    stdoutTail: [`maxToolRoundsReached`, `outputChars=${fullOutput.length}`],
  });
  return { sessionId, output: fullOutput };
  } catch (err) {
    recordProviderDiagnostic({
      providerId: 'deepseek',
      protocol: 'api',
      ok: false,
      durationMs: Date.now() - startedMs,
      command: `POST ${endpointUrl(cfg.baseUrl, '/chat/completions')}`,
      args: [`model=${model}`, ...(rawEffort ? [`effort=${rawEffort}`] : [])],
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
