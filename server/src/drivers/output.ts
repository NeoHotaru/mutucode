import type { ActivityKind, ActivityStatus, ProviderId, TokenUsage, ToolActivity } from '../../../shared/types';

type JsonRecord = Record<string, unknown>;

const record = (value: unknown): JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function extractUsage(event: JsonRecord): TokenUsage | undefined {
  const part = record(event.part);
  const src =
    Object.keys(record(event.usage)).length > 0
      ? record(event.usage)
      : Object.keys(record(event.stats)).length > 0
      ? record(event.stats)
      : Object.keys(record(part.tokens)).length > 0
      ? record(part.tokens)
      : Object.keys(record(part.usage)).length > 0
      ? record(part.usage)
      : null;
  if (!src) return undefined;

  const cacheObj = record(src.cache);
  const detailsObj = record(src.prompt_tokens_details);
  const isAnthropicShape =
    num(src.cache_read_input_tokens) !== undefined || num(src.cache_creation_input_tokens) !== undefined;
  const rawInput =
    num(src.input_tokens) ??
    num(src.prompt_tokens) ??
    num(src.input) ??
    num(src.inputTokens);
  const cacheRead =
    num(src.cache_read_input_tokens) ??
    num(src.cached_input_tokens) ??
    num(src.prompt_cache_hit_tokens) ??
    num(src.cached) ??
    num(cacheObj.read) ??
    num(detailsObj.cached_tokens);
  const cacheCreate = num(src.cache_creation_input_tokens) ?? num(cacheObj.write);
  const outputTokens =
    num(src.output_tokens) ??
    num(src.completion_tokens) ??
    num(src.output) ??
    num(src.outputTokens);
  const costUsd =
    num(event.total_cost_usd) ??
    num(event.cost_usd) ??
    num(part.cost) ??
    num(src.cost_usd);

  if (rawInput === undefined && outputTokens === undefined && cacheRead === undefined) return undefined;
  const isSplitCacheShape =
    isAnthropicShape ||
    (cacheRead !== undefined && rawInput !== undefined && cacheRead > rawInput);
  const inputTokens = isSplitCacheShape
    ? (rawInput ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0)
    : (rawInput ?? 0);
  if (inputTokens <= 0 && (outputTokens ?? 0) <= 0) return undefined;

  return {
    inputTokens,
    outputTokens: outputTokens ?? 0,
    ...(cacheRead !== undefined && cacheRead > 0 ? { cachedInputTokens: cacheRead } : {}),
    ...(costUsd !== undefined && costUsd >= 0 ? { costUsd } : {}),
  };
}

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.map((value: unknown) => {
    const block = record(value);
    return block.type === 'text' ? str(block.text) : '';
  });
}

function errorText(value: unknown): string {
  const error = record(value);
  return str(value) || str(error.message) || str(record(error.data).message);
}

function clip(value: string, max = 1400): string {
  const clean = value.trim();
  return clean.length > max ? `${clean.slice(0, max)}\n…` : clean;
}

function thinkingTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*#+\s*/, '').replace(/\*\*/g, '').trim())
    .find(Boolean);
  if (!firstLine) return 'Thinking';
  return firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine;
}

function shortenPath(p: string): string {
  const norm = p.replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  return parts.length <= 3 ? norm : parts.slice(-3).join('/');
}

function classifyToolName(rawName: string): ActivityKind {
  const name = rawName.toLowerCase();
  if (name.includes('bash') || name.includes('shell') || name.includes('exec') || name.includes('terminal') || name.includes('run')) {
    return 'command';
  }
  if (name.includes('edit') || name.includes('write') || name.includes('patch') || name.includes('replace') || name.includes('delete') || name.includes('mkdir')) {
    return 'edit';
  }
  if (name.includes('read') || name.includes('view') || name.includes('cat') || name.includes('open')) {
    return 'read';
  }
  if (name.includes('grep') || name.includes('glob') || name.includes('search') || name.includes('find') || name.includes('ls') || name.includes('list')) {
    return 'search';
  }
  return 'tool';
}

function extractToolInfo(rawName: string, input: JsonRecord): { kind: ActivityKind; title: string; filePath?: string; detail?: string } {
  const kind = classifyToolName(rawName);
  const filePath =
    str(input.file_path) ||
    str(input.path) ||
    str(input.target_file) ||
    str(input.filename) ||
    undefined;
  const cmd = str(input.command) || str(input.cmd);
  const query = str(input.pattern) || str(input.query) || str(input.glob);

  let title = rawName;
  if (kind === 'command' && cmd) {
    title = cmd.length > 90 ? `${cmd.slice(0, 90)}…` : cmd;
  } else if (filePath) {
    title = `${rawName}: ${shortenPath(filePath)}`;
  } else if (query) {
    title = `${rawName}: ${query.slice(0, 80)}`;
  }

  const detail = cmd || filePath || query || (Object.keys(input).length ? clip(JSON.stringify(input), 500) : undefined);
  return { kind, title, filePath, detail };
}

function stringifyToolResult(content: unknown): string {
  if (typeof content === 'string') return clip(content);
  if (Array.isArray(content)) {
    return clip(
      content
        .map((c) => {
          const r = record(c);
          return str(r.text) || str(r.content) || '';
        })
        .filter(Boolean)
        .join('\n'),
    );
  }
  return '';
}

export class AgentOutput {
  sessionId?: string;
  error?: string;
  finalOutput?: string;
  usage?: TokenUsage;
  private emitted = false;
  private plainText = false;
  private readonly partialBlocks = new Map<number, string>();
  private readonly claudeThinkingBlocks = new Map<number, { id: string; text: string }>();
  private claudeNeedsBreak = false;
  private readonly activities = new Map<string, ToolActivity>();
  private seq = 0;
  private cursorPartial = '';
  private cursorPendingRepeat = '';
  private cursorThinkingId = '';
  private cursorThinkingText = '';
  private codexMessage = '';

  constructor(
    private readonly provider: ProviderId,
    private readonly onDelta: (delta: string) => void,
    private readonly onActivity?: (activity: ToolActivity) => void,
  ) {}

  private upsertActivity(
    id: string,
    kind: ActivityKind,
    title: string,
    status: ActivityStatus,
    extra?: { detail?: string; filePath?: string },
  ): void {
    if (!this.onActivity) return;
    const now = new Date().toISOString();
    const prev = this.activities.get(id);
    const next: ToolActivity = {
      id,
      kind,
      title: title || prev?.title || kind,
      detail: extra?.detail !== undefined ? extra.detail : prev?.detail,
      filePath: extra?.filePath ?? prev?.filePath,
      status,
      startedAt: prev?.startedAt ?? now,
      finishedAt: status === 'running' ? undefined : prev?.finishedAt ?? now,
    };
    this.activities.set(id, next);
    this.onActivity(next);
  }

  line(line: string): void {
    if (!line.trim() && !this.plainText) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      this.emitPlain(line);
      return;
    }
    const event = record(value);
    const type = str(event.type);
    if (!type) {
      this.emitPlain(line);
      return;
    }
    if (this.cursorPendingRepeat) {
      if (type === 'retry') {
        this.cursorPartial = '';
      } else {
        this.cursorPartial += this.cursorPendingRepeat;
        this.emit(this.cursorPendingRepeat);
      }
      this.cursorPendingRepeat = '';
    }
    const sessionId =
      str(event.session_id) ||
      str(event.sessionID) ||
      str(event.sessionId) ||
      str(event.conversation_id) ||
      str(event.conversationId) ||
      (type === 'thread.started' ? str(event.thread_id) : '');
    if (sessionId) this.sessionId = sessionId;

    if (type === 'error' || type === 'turn.failed' || (type === 'result' && event.is_error)) {
      this.error =
        errorText(event.error) ||
        errorText(event.part) ||
        str(event.message) ||
        str(event.result) ||
        (Array.isArray(event.errors) ? event.errors.map(errorText).filter(Boolean).join('\n') : '') ||
        'The provider reported an error.';
      return;
    }

    switch (this.provider) {
      case 'claude':
      case 'antigravity':
      case 'amp':
      case 'droid':
        this.claude(event);
        this.geminiStyle(event);
        break;
      case 'codex':
        this.codex(event);
        break;
      case 'opencode':
      case 'kilo':
        this.opencode(event);
        break;
      case 'cursor':
        this.cursor(event);
        break;
      case 'gemini':
      case 'qwen':
        this.geminiStyle(event);
        this.claude(event);
        break;
      default:
        this.geminiStyle(event);
        this.claude(event);
        break;
    }
    if (type === 'result' || type === 'turn.completed' || type === 'step_finish') {
      const parsedUsage = extractUsage(event);
      if (parsedUsage) {
        if (type === 'step_finish' && this.usage) {
          this.usage = {
            inputTokens: this.usage.inputTokens + parsedUsage.inputTokens,
            outputTokens: this.usage.outputTokens + parsedUsage.outputTokens,
            ...((this.usage.cachedInputTokens ?? 0) + (parsedUsage.cachedInputTokens ?? 0) > 0
              ? { cachedInputTokens: (this.usage.cachedInputTokens ?? 0) + (parsedUsage.cachedInputTokens ?? 0) }
              : {}),
            ...(this.usage.costUsd !== undefined || parsedUsage.costUsd !== undefined
              ? { costUsd: (this.usage.costUsd ?? 0) + (parsedUsage.costUsd ?? 0) }
              : {}),
          };
        } else {
          this.usage = parsedUsage;
        }
      }
    }
    if (type === 'result') {
      const result = str(event.result);
      if (result) this.finalOutput = result;
      if (!this.emitted) this.emit(result);
    }
  }

  private emitPlain(line: string): void {
    this.emit((this.plainText ? '\n' : '') + line);
    this.plainText = true;
  }

  private emit(delta: string): void {
    if (!delta) return;
    this.emitted = true;
    this.onDelta(delta);
  }

  private claude(event: JsonRecord): void {
    const emitClaude = (chunk: string) => {
      if (!chunk) return;
      if (this.claudeNeedsBreak) {
        this.claudeNeedsBreak = false;
        this.emit('\n\n');
      }
      this.emit(chunk);
    };

    if (event.type === 'stream_event') {
      const stream = record(event.event);
      const index = Number(stream.index ?? 0);
      const block = record(stream.content_block);
      const delta = record(stream.delta);
      const text =
        stream.type === 'content_block_start' && block.type === 'text'
          ? str(block.text)
          : stream.type === 'content_block_delta' && delta.type === 'text_delta'
          ? str(delta.text)
          : '';
      if (stream.type === 'message_start') {
        this.partialBlocks.clear();
        this.claudeThinkingBlocks.clear();
        if (this.emitted) this.claudeNeedsBreak = true;
      }
      if (stream.type === 'content_block_start' && block.type === 'tool_use') {
        const id = str(block.id) || `claude-tool-${++this.seq}`;
        const name = str(block.name) || 'Tool';
        this.upsertActivity(id, classifyToolName(name), name, 'running');
      }
      if (stream.type === 'content_block_start' && block.type === 'thinking') {
        const initial = str(block.thinking);
        const entry = { id: `claude-think-${++this.seq}`, text: initial };
        this.claudeThinkingBlocks.set(index, entry);
        if (initial.trim()) {
          this.upsertActivity(entry.id, 'thinking', thinkingTitle(entry.text), 'running', {
            detail: clip(entry.text, 4000),
          });
        }
      }
      if (stream.type === 'content_block_delta' && delta.type === 'thinking_delta') {
        const chunk = str(delta.thinking);
        if (chunk) {
          let entry = this.claudeThinkingBlocks.get(index);
          if (!entry) {
            entry = { id: `claude-think-${++this.seq}`, text: '' };
            this.claudeThinkingBlocks.set(index, entry);
          }
          entry.text += chunk;
          this.upsertActivity(entry.id, 'thinking', thinkingTitle(entry.text), 'running', {
            detail: clip(entry.text, 4000),
          });
        }
      }
      if (stream.type === 'content_block_stop') {
        const entry = this.claudeThinkingBlocks.get(index);
        if (entry && entry.text.trim()) {
          this.upsertActivity(entry.id, 'thinking', thinkingTitle(entry.text), 'done', {
            detail: clip(entry.text, 4000),
          });
        }
      }
      if (text) {
        this.partialBlocks.set(index, (this.partialBlocks.get(index) ?? '') + text);
        emitClaude(text);
      }
    }

    if (event.type === 'assistant') {
      const content = record(event.message).content;
      if (Array.isArray(content)) {
        for (const item of content) {
          const block = record(item);
          if (block.type === 'tool_use') {
            const id = str(block.id) || `claude-tool-${++this.seq}`;
            const name = str(block.name) || 'Tool';
            const info = extractToolInfo(name, record(block.input));
            this.upsertActivity(id, info.kind, info.title, 'running', {
              detail: info.detail,
              filePath: info.filePath,
            });
          } else if (block.type === 'thinking') {
            const thought = str(block.thinking);
            if (thought.trim()) {
              let existingId: string | undefined;
              for (const entry of this.claudeThinkingBlocks.values()) {
                if (entry.text && (thought.startsWith(entry.text) || entry.text.startsWith(thought))) {
                  existingId = entry.id;
                  entry.text = thought;
                  break;
                }
              }
              this.upsertActivity(
                existingId ?? `claude-think-${++this.seq}`,
                'thinking',
                thinkingTitle(thought),
                'done',
                { detail: clip(thought, 4000) },
              );
            }
          }
        }
      }

      textBlocks(content).forEach((text, index) => {
        if (!text) return;
        let matchedKey: number | undefined;
        const direct = this.partialBlocks.get(index);
        if (direct && text.startsWith(direct)) {
          matchedKey = index;
        } else {
          for (const [k, v] of this.partialBlocks.entries()) {
            if (v && text.startsWith(v)) {
              matchedKey = k;
              break;
            }
          }
        }
        if (matchedKey !== undefined) {
          const previous = this.partialBlocks.get(matchedKey) ?? '';
          this.partialBlocks.set(matchedKey, text);
          emitClaude(text.slice(previous.length));
        } else {
          this.partialBlocks.set(index, text);
          emitClaude(text);
        }
      });
    }

    // Claude emits tool_result blocks inside user events
    if (event.type === 'user') {
      const content = record(event.message).content;
      if (Array.isArray(content)) {
        for (const item of content) {
          const block = record(item);
          if (block.type === 'tool_result') {
            const id = str(block.tool_use_id);
            if (!id) continue;
            const prev = this.activities.get(id);
            const isErr = block.is_error === true;
            const out = stringifyToolResult(block.content);
            this.upsertActivity(id, prev?.kind ?? 'tool', prev?.title ?? 'Tool', isErr ? 'error' : 'done', {
              detail: out ? (prev?.detail && prev.detail !== out ? `${prev.detail}\n\n${out}` : out) : prev?.detail,
              filePath: prev?.filePath,
            });
          }
        }
      }
    }
  }

  private codex(event: JsonRecord): void {
    const item = record(event.item);
    const itemType = str(item.type);
    const id = str(item.id) || `codex-${++this.seq}`;
    const isStart = event.type === 'item.started';
    const isComplete = event.type === 'item.completed';
    const isUpdate = event.type === 'item.updated';

    if (itemType === 'agent_message') {
      if (isComplete) {
        const text = str(item.text);
        if (text && this.codexMessage) this.emit('\n\n');
        this.emit(text);
        this.codexMessage = text || this.codexMessage;
        if (text) this.finalOutput = text;
      }
      return;
    }

    if (!isStart && !isUpdate && !isComplete) return;

    if (itemType === 'command_execution') {
      const cmd = str(item.command) || 'Shell command';
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
      const status: ActivityStatus =
        item.status === 'failed' || (exitCode !== undefined && exitCode !== 0)
          ? 'error'
          : isComplete || item.status === 'completed'
          ? 'done'
          : 'running';
      const out = str(item.aggregated_output);
      const detail = out ? clip(out, 1400) : cmd;
      this.upsertActivity(id, 'command', cmd.length > 90 ? `${cmd.slice(0, 90)}…` : cmd, status, { detail });
      return;
    }

    if (itemType === 'file_change') {
      const status: ActivityStatus =
        item.status === 'failed' ? 'error' : isComplete || item.status === 'completed' ? 'done' : 'running';
      const changes = Array.isArray(item.changes) ? item.changes : [];
      if (changes.length > 0) {
        changes.forEach((raw, idx) => {
          const ch = record(raw);
          const p = str(ch.path);
          const kindVerb = str(ch.kind) || 'edit';
          if (p) {
            this.upsertActivity(`${id}-${idx}`, 'edit', `${kindVerb}: ${shortenPath(p)}`, status, {
              filePath: p,
              detail: p,
            });
          }
        });
      } else {
        this.upsertActivity(id, 'edit', 'File change', status);
      }
      return;
    }

    if (itemType === 'reasoning') {
      const text = str(item.text);
      if (text.trim()) {
        this.upsertActivity(id, 'thinking', thinkingTitle(text), isComplete ? 'done' : 'running', {
          detail: clip(text, 4000),
        });
      }
      return;
    }

    if (itemType === 'web_search') {
      const q = str(item.query) || 'Web search';
      this.upsertActivity(id, 'search', `Search: ${q.slice(0, 80)}`, isComplete ? 'done' : 'running', { detail: q });
      return;
    }

    if (itemType === 'mcp_tool_call') {
      const serverName = str(item.server) || str(item.mcp_server);
      const toolName = str(item.tool) || str(item.name) || 'MCP tool';
      const title = serverName ? `MCP: ${serverName}.${toolName}` : `MCP: ${toolName}`;
      const status: ActivityStatus = item.status === 'failed' ? 'error' : isComplete ? 'done' : 'running';
      const detail = stringifyToolResult(item.result) || stringifyToolResult(item.arguments);
      this.upsertActivity(id, 'tool', title, status, { detail: detail ? clip(detail, 1400) : undefined });
      return;
    }

    if (
      itemType === 'image_generation' ||
      itemType === 'image_generation_call' ||
      (itemType.toLowerCase() === 'extension' && str(item.kind).includes('image_gen'))
    ) {
      const savedPath = str(item.savedPath) || str(item.saved_path) || str(item.path);
      const status: ActivityStatus =
        item.status === 'failed' || item.failure ? 'error' : isComplete || item.status === 'completed' ? 'done' : 'running';
      const revised = str(item.revisedPrompt) || str(item.revised_prompt) || str(item.prompt);
      this.upsertActivity(id, 'tool', savedPath ? `Image: ${shortenPath(savedPath)}` : 'Image generation', status, {
        filePath: savedPath || undefined,
        detail: revised ? clip(revised, 1000) : savedPath || undefined,
      });
      if (isComplete && savedPath) {
        const mdImg = `\n\n![Generated Image](/api/media?path=${encodeURIComponent(savedPath)})`;
        this.emit(mdImg);
        this.finalOutput = (this.finalOutput ?? '') + mdImg;
      }
    }
  }

  private opencode(event: JsonRecord): void {
    const type = str(event.type);
    const part = record(event.part);
    if (type === 'text') {
      this.emit(str(part.text) || str(event.text));
      return;
    }
    if (type === 'tool_use' || part.type === 'tool') {
      const id = str(part.callID) || str(part.id) || `oc-tool-${++this.seq}`;
      const toolName = str(part.tool) || str(event.tool) || 'Tool';
      const state = record(part.state);
      const rawStatus = str(state.status);
      const status: ActivityStatus =
        rawStatus === 'error' ? 'error' : rawStatus === 'completed' ? 'done' : 'running';
      const info = extractToolInfo(toolName, record(state.input));
      const output = str(state.output) || str(state.error);
      const title = str(state.title) || info.title;
      this.upsertActivity(id, info.kind, title, status, {
        filePath: info.filePath,
        detail: output ? clip(output, 1400) : info.detail,
      });
      return;
    }
    if (type === 'reasoning' || part.type === 'reasoning') {
      const text = str(part.text) || str(event.text);
      if (text.trim()) {
        this.upsertActivity(str(part.id) || `oc-think-${++this.seq}`, 'thinking', thinkingTitle(text), 'done', {
          detail: clip(text, 4000),
        });
      }
    }
  }

  private cursor(event: JsonRecord): void {
    const type = str(event.type);

    if (type === 'tool_call') {
      const id = str(event.call_id) || `cursor-tool-${++this.seq}`;
      const subtype = str(event.subtype);
      const tc = record(event.tool_call);
      const key = Object.keys(tc)[0] ?? 'toolCall';
      const payload = record(tc[key]);
      const args = record(payload.args);
      const result = record(payload.result);
      const cleanName = key.replace(/ToolCall$/i, '') || 'Tool';
      const info = extractToolInfo(cleanName, args);
      const isErr = Boolean(result.error || result.rejected);
      const status: ActivityStatus =
        subtype === 'completed' ? (isErr ? 'error' : 'done') : 'running';
      const outStr =
        str(result.error) ||
        str(record(result.success).stdout) ||
        str(record(result.success).content) ||
        '';
      this.upsertActivity(id, info.kind, info.title, status, {
        filePath: info.filePath,
        detail: outStr ? clip(outStr, 1400) : info.detail,
      });
      return;
    }

    if (type === 'thinking') {
      const subtype = str(event.subtype);
      const text = str(event.text);
      if (subtype === 'delta' || (!subtype && text)) {
        if (text) {
          if (!this.cursorThinkingId) {
            this.cursorThinkingId = `cursor-think-${++this.seq}`;
            this.cursorThinkingText = '';
          }
          this.cursorThinkingText += text;
          this.upsertActivity(
            this.cursorThinkingId,
            'thinking',
            thinkingTitle(this.cursorThinkingText),
            'running',
            { detail: clip(this.cursorThinkingText, 4000) },
          );
        }
      } else if (subtype === 'completed') {
        const finalText = text.trim() ? text : this.cursorThinkingText;
        if (finalText.trim()) {
          const id = this.cursorThinkingId || `cursor-think-${++this.seq}`;
          this.upsertActivity(id, 'thinking', thinkingTitle(finalText), 'done', {
            detail: clip(finalText, 4000),
          });
        }
        this.cursorThinkingId = '';
        this.cursorThinkingText = '';
      }
      return;
    }

    if (type !== 'assistant') return;
    const text = textBlocks(record(event.message).content).join('');
    const delta = str(event.delta);
    // Cursor tags streamed tokens with a timestamp and its completed model-call snapshots with an ID.
    const timedDelta = typeof event.timestamp_ms === 'number' && !event.model_call_id;
    if (delta || event.is_partial === true || event.partial === true || timedDelta) {
      const chunk = delta || text;
      // A retry can flush its accumulated text with the same metadata as a timed token.
      if (timedDelta && !delta && chunk && chunk === this.cursorPartial) {
        this.cursorPendingRepeat = chunk;
        return;
      }
      this.cursorPartial += chunk;
      this.emit(chunk);
    } else {
      if (text.startsWith(this.cursorPartial)) this.emit(text.slice(this.cursorPartial.length));
      this.cursorPartial = '';
    }
  }

  /** Handles Gemini CLI / Qwen Code / Antigravity / Droid message + tool_use + tool_result stream-json shapes. */
  private geminiStyle(event: JsonRecord): void {
    const type = str(event.type);
    if (type === 'message' && str(event.role) === 'assistant') {
      const content =
        typeof event.content === 'string'
          ? event.content
          : str(event.text) || textBlocks(event.content).join('');
      if (content) this.emit(content);
      return;
    }
    if (type === 'thought' || type === 'thinking') {
      const text = str(event.text) || str(event.content) || str(event.delta);
      if (text.trim()) {
        const id = str(event.id) || `think-${++this.seq}`;
        this.upsertActivity(id, 'thinking', thinkingTitle(text), 'done', { detail: clip(text, 4000) });
      }
      return;
    }
    if (type === 'tool_use' || type === 'tool_call') {
      const name = str(event.tool_name) || str(event.name) || 'tool';
      const id = str(event.tool_id) || str(event.id) || `tool-${++this.seq}`;
      const input = record(event.parameters ?? event.input ?? event.args);
      const info = extractToolInfo(name, input);
      this.upsertActivity(id, info.kind, info.title, 'running', {
        filePath: info.filePath,
        detail: info.detail,
      });
      return;
    }
    if (type === 'tool_result') {
      const id = str(event.tool_id) || str(event.tool_use_id) || str(event.id);
      if (!id) return;
      const prev = this.activities.get(id);
      const isErr = event.is_error === true || str(event.status).toLowerCase() === 'error';
      const detail = stringifyToolResult(event.output ?? event.content ?? event.result);
      this.upsertActivity(id, prev?.kind ?? 'tool', prev?.title ?? 'Tool result', isErr ? 'error' : 'done', {
        ...(detail ? { detail } : {}),
      });
    }
  }
}
