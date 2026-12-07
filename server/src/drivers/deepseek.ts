import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, type FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { ActivityKind, PermissionMode, ProviderModelOption, TokenUsage, ToolActivity } from '../../../shared/types';
import { assertRealPathInside, listWorkspaceFiles, resolveInside } from '../workspace';
import { recordProviderDiagnostic } from './diagnostics';
import { childEnvironment, killProcessTree, windowsPowerShell } from './process';
import { getProviderApiConfig, normalizeApiBaseUrl } from './secrets';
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

const sessions = new Map<string, { scope: string; messages: ChatMessage[] }>();
const noStreamOptionsBases = new Set<string>();
const credentialScopeKey = randomBytes(32);
const MAX_SESSIONS = 40;
const MAX_TOOL_ROUNDS = 16;
const MAX_SAVED_SESSION_TOKENS = 60_000;
const EPOCH_COMPACT_TOKENS = 85_000;
const MAX_TOOL_OUTPUT_CHARS = 24_000;

function estimateTextTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 3.5 + nonAscii * 1.3);
}

function estimateMessageTokens(m: ChatMessage): number {
  let tokens = 8;
  if (m.content) tokens += estimateTextTokens(m.content);
  if (m.reasoning_content) tokens += estimateTextTokens(m.reasoning_content);
  if (m.tool_calls) {
    for (const tc of m.tool_calls) {
      tokens += estimateTextTokens(tc.function.name) + estimateTextTokens(tc.function.arguments) + 8;
    }
  }
  return tokens;
}

function estimateHistoryTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

/**
 * Persist DeepSeek session safely:
 * - Pins system prompt at index 0 AND the initial user task turn so warm deltas never lose task/attachment context
 * - Strips reasoning_content from completed turns (prevents HTTP 400 on resume & saves memory)
 * - Trims oldest intermediate turns strictly on `user` message boundaries so tool_calls/tool pairs are never orphaned
 * - Returns false if the session still cannot fit without losing the initial task (caller should start fresh next turn)
 */
function saveSession(id: string, scope: string, messages: ChatMessage[]): boolean {
  if (sessions.size >= MAX_SESSIONS && !sessions.has(id)) {
    const oldest = sessions.keys().next().value;
    if (oldest) sessions.delete(oldest);
  }
  const cleaned: ChatMessage[] = messages.map(({ reasoning_content: _rc, ...rest }) => rest);
  const hasSystem = cleaned[0]?.role === 'system';
  const sysHead = hasSystem ? [cleaned[0]] : [];
  const rest = hasSystem ? cleaned.slice(1) : cleaned;
  // Pin the initial user task message (and its immediate reply if we only have one turn)
  const firstUserIdx = rest.findIndex((m) => m.role === 'user');
  const pinnedTask = firstUserIdx >= 0 ? [rest[firstUserIdx]] : [];
  let tail = firstUserIdx >= 0 ? rest.slice(firstUserIdx + 1) : rest;

  while (estimateHistoryTokens([...sysHead, ...pinnedTask, ...tail]) > MAX_SAVED_SESSION_TOKENS) {
    // Drop the oldest intermediate turn up to the next `user` boundary (preserving pinnedTask)
    const nextUserIdx = tail.findIndex((m, idx) => idx > 0 && m.role === 'user');
    if (nextUserIdx === -1) break;
    tail = tail.slice(nextUserIdx);
  }
  const finalMsgs = [...sysHead, ...pinnedTask, ...tail];
  if (estimateHistoryTokens(finalMsgs) > MAX_SAVED_SESSION_TOKENS * 1.25) {
    sessions.delete(id);
    return false;
  }
  sessions.set(id, { scope, messages: finalMsgs });
  return true;
}

/** One-shot epoch compaction when a long tool loop approaches ~70% of 128k context window. */
function compactHistoryEpoch(history: ChatMessage[]): void {
  const toolIndices: number[] = [];
  for (let i = 0; i < history.length; i += 1) {
    if (history[i].role === 'tool' && (history[i].content?.length ?? 0) > 800) {
      toolIndices.push(i);
    }
  }
  // Keep the 2 most recent large tool outputs intact; stub all older ones in a single epoch
  const toStub = toolIndices.slice(0, -2);
  for (const idx of toStub) {
    const text = history[idx].content ?? '';
    const head = text.slice(0, 220).trimEnd();
    const tail = text.slice(-140).trimStart();
    history[idx] = {
      ...history[idx],
      content: `${head}\n[... compacted ${text.length} chars from earlier tool round ...]\n${tail}`,
    };
  }
}

function endpointUrl(baseUrl: string, path: string): string {
  const clean = normalizeApiBaseUrl(baseUrl, 'https://api.deepseek.com');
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
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`API returned HTTP ${res.status}.`);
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
      description: 'Read a text file inside the workspace directory. Pass start_line and end_line (1-based, inclusive) for large files to save context.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace' },
          start_line: { type: 'integer', description: 'Optional 1-based start line (inclusive)' },
          end_line: { type: 'integer', description: 'Optional 1-based end line (inclusive)' },
        },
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
];

const SHELL_TOOL = {
  type: 'function',
  function: {
    name: 'run_command',
    description: 'Run a shell command with full local access, starting in the workspace directory.',
    parameters: {
      type: 'object',
      required: ['command'],
      properties: { command: { type: 'string', description: 'Command to run in workspace' } },
    },
  },
};

const PROTECTED_DIRS = new Set(['.git', '.nodemesh-worktrees']);
const IGNORED_SEARCH_DIRS = new Set([...PROTECTED_DIRS, 'node_modules', 'dist', 'build', '.next', '.venv', '__pycache__']);

function workspaceToolPath(cwd: string, input: string) {
  const safe = resolveInside(cwd, input);
  if (!safe || safe.rel.split('/').some((part) => PROTECTED_DIRS.has(part.toLowerCase()))) {
    throw new Error('Path must be inside the workspace and outside its Git metadata and managed worktrees.');
  }
  return safe;
}

const fileMutations = new Map<string, Promise<void>>();
const MAX_FILE_BYTES = 200_000;

async function withWorkspaceFile<T>(
  cwd: string, target: string, mode: 'read' | 'edit' | 'write', signal: AbortSignal,
  operation: (file: FileHandle) => Promise<T>,
): Promise<T> {
  const safe = workspaceToolPath(cwd, target);
  if (!safe.rel) throw new Error('Select a workspace file.');
  const create = mode === 'write';
  const path = await assertRealPathInside(cwd, safe.abs, create ? 'parents' : false);
  const useFile = async () => {
    signal.throwIfAborted();
    if (create) {
      const parent = await assertRealPathInside(cwd, dirname(safe.abs), 'parents');
      if (parent !== dirname(path)) throw new Error('Workspace directory changed before opening the file.');
      await mkdir(parent, { recursive: true });
    }
    const checked = await assertRealPathInside(cwd, safe.abs, create ? 'leaf' : false);
    const before = await lstat(checked, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (!create || error.code !== 'ENOENT') throw error;
    });
    if (before && (!before.isFile() || before.nlink !== 1n)) {
      throw new Error('Only regular workspace files without hard links are available.');
    }
    const flags = (mode === 'read' ? constants.O_RDONLY : constants.O_RDWR)
      | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      | (before ? 0 : constants.O_CREAT | constants.O_EXCL);
    const file = await open(checked, flags, 0o600);
    try {
      const verified = await assertRealPathInside(cwd, safe.abs);
      const [opened, named] = await Promise.all([file.stat({ bigint: true }), lstat(verified, { bigint: true })]);
      if (!opened.isFile() || !named.isFile() || opened.nlink !== 1n || named.nlink !== 1n
        || opened.dev !== named.dev || opened.ino !== named.ino
        || (before && (opened.dev !== before.dev || opened.ino !== before.ino))) {
        throw new Error('Workspace file changed while it was being opened.');
      }
      signal.throwIfAborted();
      return await operation(file);
    } finally {
      await file.close();
    }
  };
  if (mode === 'read') return useFile();
  const lock = process.platform === 'win32' ? path.toLowerCase() : path;
  const result = (fileMutations.get(lock) ?? Promise.resolve()).then(useFile);
  const settled = result.then(() => {}, () => {});
  fileMutations.set(lock, settled);
  try {
    return await result;
  } finally {
    if (fileMutations.get(lock) === settled) fileMutations.delete(lock);
  }
}

async function readToolFile(file: FileHandle) {
  const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
  const { bytesRead } = await file.read({ buffer, position: 0 });
  const binary = buffer.subarray(0, Math.min(bytesRead, 4096)).includes(0);
  return { binary, truncated: bytesRead > MAX_FILE_BYTES, content: buffer.toString('utf8', 0, Math.min(bytesRead, MAX_FILE_BYTES)) };
}

async function writeToolFile(file: FileHandle, content: string) {
  const buffer = Buffer.from(content);
  await file.writeFile(buffer);
  await file.truncate(buffer.length);
}

async function searchWorkspace(cwd: string, query: string, relDir: string, signal: AbortSignal): Promise<string> {
  const safe = workspaceToolPath(cwd, relDir || '.');
  await assertRealPathInside(cwd, safe.abs);
  const needle = query.toLowerCase();
  const hits: string[] = [];

  async function walk(absDir: string, prefix: string, depth: number): Promise<void> {
    signal.throwIfAborted();
    if (hits.length >= 40 || depth > 6) return;
    let entries;
    try {
      entries = await readdir(await assertRealPathInside(cwd, absDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (hits.length >= 40) return;
      if (PROTECTED_DIRS.has(entry.name.toLowerCase())) continue;
      if (entry.isDirectory()) {
        if (!IGNORED_SEARCH_DIRS.has(entry.name)) {
          await walk(join(absDir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name, depth + 1);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      try {
        const { binary, truncated, content } = await withWorkspaceFile(cwd, rel, 'read', signal, readToolFile);
        if (binary || truncated) continue;
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < 40; i += 1) {
          if (lines[i].toLowerCase().includes(needle)) {
            hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
          }
        }
      } catch {
        signal.throwIfAborted();
        /* ignore unreadable file */
      }
    }
  }

  await walk(safe.abs, safe.rel, 0);
  return hits.length > 0 ? hits.join('\n') : `No matches for "${query}".`;
}

async function runWorkspaceShell(cwd: string, command: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const isWin = process.platform === 'win32';
  const child = spawn(
    isWin ? windowsPowerShell() : '/bin/sh',
    isWin ? ['-NoProfile', '-Command', command] : ['-c', command],
    { cwd, env: childEnvironment(), detached: !isWin, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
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
  signal.throwIfAborted();
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return { output: 'Error: invalid JSON arguments.', kind: 'tool', title: name, isError: true };
  }

  if (name === 'list_files') {
    const dir = typeof args.dir === 'string' ? args.dir : '';
    const res = await listWorkspaceFiles(cwd, workspaceToolPath(cwd, dir).rel);
    const lines = res.entries.filter((e) => !PROTECTED_DIRS.has(e.name.toLowerCase()))
      .map((e) => `${e.isDir ? '[dir]' : '[file]'} ${e.relPath}`);
    return { output: lines.join('\n') || '(empty directory)', kind: 'search', title: `List: ${dir || '.'}` };
  }

  if (name === 'read_file') {
    const path = typeof args.path === 'string' ? args.path : '';
    const startLine = typeof args.start_line === 'number' && Number.isInteger(args.start_line) && args.start_line > 0 ? args.start_line : undefined;
    const endLine = typeof args.end_line === 'number' && Number.isInteger(args.end_line) && args.end_line > 0 ? args.end_line : undefined;
    const res = await withWorkspaceFile(cwd, path, 'read', signal, readToolFile);
    if (res.binary) {
      return { output: '(binary file)', kind: 'read', title: `Read: ${path}`, filePath: path };
    }
    let output = res.content;
    if (startLine !== undefined || endLine !== undefined) {
      const allLines = res.content.split(/\r?\n/);
      const from = Math.max(1, startLine ?? 1);
      const to = Math.min(allLines.length, endLine ?? allLines.length);
      const slice = allLines.slice(from - 1, to).map((line, idx) => `${from + idx}: ${line}`).join('\n');
      output = `Lines ${from}-${to} of ${allLines.length}:\n${slice}`;
    } else if (res.truncated) {
      output = `${res.content}\n[truncated at ${MAX_FILE_BYTES} bytes — pass start_line/end_line to inspect specific sections]`;
    }
    return {
      output,
      kind: 'read',
      title: startLine || endLine ? `Read: ${path}:${startLine ?? 1}-${endLine ?? ''}` : `Read: ${path}`,
      filePath: path,
    };
  }

  if (name === 'search_files') {
    const query = typeof args.query === 'string' ? args.query : '';
    const dir = typeof args.dir === 'string' ? args.dir : '';
    const output = await searchWorkspace(cwd, query, dir, signal);
    return { output, kind: 'search', title: `Search: ${query.slice(0, 60)}` };
  }

  if (permissionMode === 'plan' || (name === 'run_command' && permissionMode !== 'full')) {
    return {
      output: permissionMode === 'plan' ? 'Denied: node is running in read-only Plan mode.' : 'Denied: shell commands require Full mode.',
      kind: 'tool',
      title: `${name} (blocked by permission mode)`,
      isError: true,
    };
  }

  if (name === 'write_file') {
    const path = typeof args.path === 'string' ? args.path : '';
    const content = typeof args.content === 'string' ? args.content : '';
    await withWorkspaceFile(cwd, path, 'write', signal, (file) => writeToolFile(file, content));
    return { output: `Wrote ${content.length} chars to ${path}.`, kind: 'edit', title: `Write: ${path}`, filePath: path };
  }

  if (name === 'edit_file') {
    const path = typeof args.path === 'string' ? args.path : '';
    const oldText = typeof args.old_text === 'string' ? args.old_text : '';
    const newText = typeof args.new_text === 'string' ? args.new_text : '';
    await withWorkspaceFile(cwd, path, 'edit', signal, async (file) => {
      const existing = await readToolFile(file);
      if (existing.binary || existing.truncated || !oldText || !existing.content.includes(oldText)) {
        throw new Error('Expected text not found in a supported text file.');
      }
      signal.throwIfAborted();
      await writeToolFile(file, existing.content.replace(oldText, () => newText));
    });
    return { output: `Updated ${path}.`, kind: 'edit', title: `Edit: ${path}`, filePath: path };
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
 * - Exposes reads in Plan, workspace writes in Workspace, and shell commands in Full.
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

  const model = member.model || 'deepseek-reasoner';
  const credential = createHmac('sha256', credentialScopeKey).update(cfg.apiKey).digest('hex');
  const scope = JSON.stringify([
    request.sessionOwner?.canvasId, request.sessionOwner?.nodeId, member.id,
    resolve(cwd), normalizeApiBaseUrl(cfg.baseUrl, 'https://api.deepseek.com'), model, permissionMode, credential,
  ]);
  const previous = member.sessionId ? sessions.get(member.sessionId) : undefined;
  const resumed = previous?.scope === scope ? previous : undefined;
  const sessionId = (resumed && member.sessionId) || `ds-${randomUUID()}`;
  const history: ChatMessage[] = resumed
    ? [...resumed.messages]
    : [
        {
          role: 'system',
          content: [
            `You are DeepSeek running inside MutuCode on workspace: ${resolve(cwd)}.`,
            permissionMode === 'plan'
              ? 'You are in read-only Plan mode: use list_files, read_file, and search_files to inspect the codebase, then respond cleanly.'
              : permissionMode === 'workspace'
                ? 'You can read and edit workspace files. Shell commands are unavailable in Workspace mode.'
                : 'You can read and edit workspace files and run local shell commands in Full mode.',
          ].join(' '),
        },
      ];

  const effectivePrompt = resumed ? prompt : (request.coldPrompt ?? prompt);
  history.push({ role: 'user', content: effectivePrompt });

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
  const tools = [...READ_TOOLS, ...(permissionMode === 'plan' ? [] : WRITE_TOOLS),
    ...(permissionMode === 'full' ? [SHELL_TOOL] : [])];
  const startedMs = Date.now();
  let fullOutput = '';
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let sawUsage = false;

  try {
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    signal.throwIfAborted();
    if (round > 0 && estimateHistoryTokens(history) > EPOCH_COMPACT_TOKENS) {
      compactHistoryEpoch(history);
    }
    const postCompletions = (includeUsage: boolean) =>
      fetch(endpointUrl(cfg.baseUrl, '/chat/completions'), {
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
          ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
          ...reasoningBody,
        }),
        redirect: 'error',
        signal,
      });

    let includeStreamUsage = !noStreamOptionsBases.has(cfg.baseUrl);
    let res = await postCompletions(includeStreamUsage);
    if (res.status === 400 && includeStreamUsage) {
      await res.body?.cancel();
      noStreamOptionsBases.add(cfg.baseUrl);
      includeStreamUsage = false;
      res = await postCompletions(false);
    }

    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`DeepSeek API returned HTTP ${res.status}.`);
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
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              prompt_cache_hit_tokens?: number;
              prompt_cache_miss_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
            };
          };
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }
          if (chunk.usage) {
            const pTok = typeof chunk.usage.prompt_tokens === 'number' ? chunk.usage.prompt_tokens : 0;
            const cTok = typeof chunk.usage.completion_tokens === 'number' ? chunk.usage.completion_tokens : 0;
            const hitTok =
              typeof chunk.usage.prompt_cache_hit_tokens === 'number'
                ? chunk.usage.prompt_cache_hit_tokens
                : typeof chunk.usage.prompt_tokens_details?.cached_tokens === 'number'
                ? chunk.usage.prompt_tokens_details.cached_tokens
                : 0;
            if (pTok > 0 || cTok > 0) {
              sawUsage = true;
              totalInputTokens += pTok;
              totalCachedTokens += hitTok;
              totalOutputTokens += cTok;
            }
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

    const turnUsage: TokenUsage | undefined = sawUsage
      ? {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          ...(totalCachedTokens > 0 ? { cachedInputTokens: totalCachedTokens } : {}),
        }
      : undefined;

    if (orderedTools.length === 0) {
      const persisted = saveSession(sessionId, scope, history);
      recordProviderDiagnostic({
        providerId: 'deepseek',
        protocol: 'api',
        ok: true,
        durationMs: Date.now() - startedMs,
        command: `POST ${endpointUrl(cfg.baseUrl, '/chat/completions')}`,
        args: [`model=${model}`, ...(rawEffort ? [`effort=${rawEffort}`] : [])],
        stdoutTail: [`rounds=${round + 1}`, `outputChars=${fullOutput.length}`],
      });
      return {
        ...(persisted ? { sessionId } : {}),
        output: fullOutput,
        resumed: Boolean(resumed),
        ...(turnUsage ? { usage: turnUsage } : {}),
      };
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

      const toolContent =
        result.output.length > MAX_TOOL_OUTPUT_CHARS
          ? `${result.output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n[truncated: showing ${MAX_TOOL_OUTPUT_CHARS} of ${result.output.length} chars — pass start_line/end_line to read specific ranges]`
          : result.output;

      history.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.function.name,
        content: toolContent,
      });
    }

    if (contentText && !contentText.endsWith('\n')) {
      fullOutput += '\n\n';
      if (!signal.aborted) onDelta('\n\n');
    }
  }

  const persisted = saveSession(sessionId, scope, history);
  const finalUsage: TokenUsage | undefined = sawUsage
    ? {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        ...(totalCachedTokens > 0 ? { cachedInputTokens: totalCachedTokens } : {}),
      }
    : undefined;
  recordProviderDiagnostic({
    providerId: 'deepseek',
    protocol: 'api',
    ok: true,
    durationMs: Date.now() - startedMs,
    command: `POST ${endpointUrl(cfg.baseUrl, '/chat/completions')}`,
    args: [`model=${model}`, ...(rawEffort ? [`effort=${rawEffort}`] : [])],
    stdoutTail: [`maxToolRoundsReached`, `outputChars=${fullOutput.length}`],
  });
  return {
    ...(persisted ? { sessionId } : {}),
    output: fullOutput,
    resumed: Boolean(resumed),
    ...(finalUsage ? { usage: finalUsage } : {}),
  };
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
