import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { DetectedProvider, ProviderId, ProviderModelOption, ProviderSupportTier } from '../../../shared/types';
import { runAcpTurn } from './acp';
import { probeOpenAiModels, runDeepSeekTurn } from './deepseek';
import { recordProviderDiagnostic } from './diagnostics';
import { AgentOutput } from './output';
import { findBinary, killProcessTree, spawnProvider } from './process';
import { getProviderApiConfig, getProviderPublicApiInfo } from './secrets';
import { detectProviderAuth } from './setup';
import type { AgentDriver, AgentRunRequest, AgentRunResult } from './types';

export type { AgentDriver, AgentRunRequest, AgentRunResult } from './types';

interface ProviderSpec {
  id: ProviderId;
  displayName: string;
  command: string;
  aliases?: string[];
  protocol: 'stream-json' | 'acp' | 'jsonl' | 'api';
  acpArgs?: string[];
  installHint: string;
  authHint?: string;
  defaultEffort: string;
  efforts: string[];
  models: [string, string][];
}

const catalog: ReadonlyArray<ProviderSpec> = [
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    command: 'agy',
    protocol: 'acp',
    acpArgs: ['acp'],
    installHint:
      process.platform === 'win32'
        ? 'irm https://antigravity.google/cli/install.ps1 | iex'
        : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    authHint: 'agy acp --login',
    defaultEffort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    models: [
      ['gemini-4-neon', 'Gemini 4 Neon'],
      ['gemini-4-pro', 'Gemini 4 Pro'],
      ['gemini-4-flash', 'Gemini 4 Flash'],
      ['gemini-3.1-pro', 'Gemini 3.1 Pro'],
      ['gemini-3-flash', 'Gemini 3 Flash'],
    ],
  },
  {
    id: 'codex',
    displayName: 'Codex',
    command: 'codex',
    protocol: 'jsonl',
    installHint: 'npm i -g @openai/codex',
    authHint: 'codex login',
    defaultEffort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    models: [
      ['gpt-6.2-sol', 'GPT-6.2 Sol'],
      ['gpt-6.2-astra', 'GPT-6.2 Astra'],
      ['gpt-6.1-terra', 'GPT-6.1 Terra'],
      ['gpt-6.1-sol', 'GPT-6.1 Sol'],
      ['gpt-6-astra', 'GPT-6 Astra'],
      ['gpt-6-luna', 'GPT-6 Luna'],
      ['gpt-5.4', 'GPT-5.4'],
      ['gpt-5.3-codex', 'GPT-5.3 Codex'],
      ['o3', 'o3'],
    ],
  },
  {
    id: 'claude',
    displayName: 'Claude Code',
    command: 'claude',
    protocol: 'stream-json',
    installHint: 'npm i -g @anthropic-ai/claude-code',
    authHint: 'claude',
    defaultEffort: 'high',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultrathink'],
    models: [
      ['claude-opus-5-5', 'Claude Opus 5.5'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
      ['claude-fable-5-2', 'Claude Fable 5.2'],
      ['claude-haiku-5-5', 'Claude Haiku 5.5'],
      ['claude-opus-4-8', 'Claude Opus 4.8'],
      ['claude-sonnet-4-8', 'Claude Sonnet 4.8'],
      ['claude-opus-4-6', 'Claude Opus 4.6'],
      ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
      ['claude-haiku-4-5', 'Claude Haiku 4.5'],
    ],
  },
  {
    id: 'cursor',
    displayName: 'Cursor Agent',
    command: 'cursor-agent',
    aliases: ['agent'],
    protocol: 'stream-json',
    installHint:
      process.platform === 'win32'
        ? 'irm https://cursor.com/install.ps1 | iex'
        : 'curl https://cursor.com/install -fsS | bash',
    authHint: 'cursor-agent login',
    defaultEffort: 'medium',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    models: [
      ['composer-2.5', 'Composer 2.5'],
      ['grok-4.7-medium', 'Grok 4.7 Medium'],
      ['grok-4.7-high', 'Grok 4.7 High'],
      ['grok-4.7-xhigh', 'Grok 4.7 Extra High'],
      ['grok-4.7-low', 'Grok 4.7 Low'],
      ['cursor-grok-4.6-medium', 'Grok 4.6 Medium'],
      ['cursor-grok-4.5-medium', 'Grok 4.5 Medium'],
    ],
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    command: 'opencode',
    protocol: 'jsonl',
    installHint: 'npm i -g opencode-ai',
    authHint: 'opencode auth login',
    defaultEffort: 'high',
    efforts: ['low', 'medium', 'high', 'max'],
    models: [
      ['deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro'],
      ['deepseek/deepseek-flash', 'DeepSeek V4.1 Flash'],
      ['google/gemini-4-neon', 'Gemini 4 Neon'],
      ['google/gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
      ['google/gemini-4-carbon', 'Gemini 4 Carbon'],
      ['volcengine/ark-code-latest', 'Ark Code Latest'],
      ['opencode/big-pickle', 'Big Pickle'],
    ],
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    command: 'deepseek-api',
    protocol: 'api',
    installHint: 'Configure DeepSeek API key in Settings → Providers (no CLI install needed)',
    authHint: 'API Key',
    defaultEffort: 'high',
    efforts: ['none', 'low', 'high', 'max'],
    models: [
      ['deepseek-reasoner', 'DeepSeek Reasoner'],
      ['deepseek-chat', 'DeepSeek Chat'],
    ],
  },
  {
    id: 'devin',
    displayName: 'Devin',
    command: 'devin',
    protocol: 'acp',
    acpArgs: ['acp'],
    installHint:
      process.platform === 'win32'
        ? 'irm https://static.devin.ai/cli/setup.ps1 | iex'
        : 'curl -fsSL https://cli.devin.ai/install.sh | bash',
    authHint: 'devin auth login',
    defaultEffort: '',
    efforts: [],
    models: [
      ['default', 'Devin Default'],
      ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
      ['gpt-5.3-codex', 'GPT-5.3 Codex'],
    ],
  },
  {
    id: 'kiro',
    displayName: 'Kiro',
    command: 'kiro-cli',
    aliases: ['kiro'],
    protocol: 'acp',
    acpArgs: ['acp'],
    installHint:
      process.platform === 'win32'
        ? "irm 'https://cli.kiro.dev/install.ps1' | iex"
        : 'curl -fsSL https://cli.kiro.dev/install | bash',
    authHint: 'kiro-cli login',
    defaultEffort: '',
    efforts: [],
    models: [
      ['auto', 'Kiro Auto'],
      ['claude-sonnet-4.5', 'Claude Sonnet 4.5'],
      ['claude-opus-4.5', 'Claude Opus 4.5'],
    ],
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    command: 'gemini',
    protocol: 'stream-json',
    acpArgs: ['--experimental-acp'],
    installHint: 'npm i -g @google/gemini-cli',
    authHint: 'gemini',
    defaultEffort: '',
    efforts: [],
    models: [
      ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
      ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
      ['gemini-3-pro-preview', 'Gemini 3 Pro Preview'],
      ['gemini-3-flash-preview', 'Gemini 3 Flash Preview'],
    ],
  },
  {
    id: 'copilot',
    displayName: 'GitHub Copilot',
    command: 'copilot',
    protocol: 'acp',
    acpArgs: ['--acp', '--stdio'],
    installHint: 'npm i -g @github/copilot',
    authHint: 'copilot /login',
    defaultEffort: '',
    efforts: [],
    models: [
      ['claude-sonnet-4.5', 'Claude Sonnet 4.5'],
      ['gpt-5', 'GPT-5'],
      ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
    ],
  },
  {
    id: 'kimi',
    displayName: 'Kimi Code',
    command: 'kimi',
    protocol: 'acp',
    acpArgs: ['acp'],
    installHint: 'uv tool install kimi-cli',
    authHint: 'kimi login',
    defaultEffort: '',
    efforts: [],
    models: [
      ['kimi-k2.5', 'Kimi K2.5'],
      ['kimi-k2-thinking', 'Kimi K2 Thinking'],
      ['kimi-for-coding', 'Kimi for Coding'],
    ],
  },
  {
    id: 'qwen',
    displayName: 'Qwen Code',
    command: 'qwen',
    protocol: 'stream-json',
    acpArgs: ['--experimental-acp'],
    installHint: 'npm i -g @qwen-code/qwen-code',
    authHint: 'qwen',
    defaultEffort: '',
    efforts: [],
    models: [
      ['qwen3-coder-plus', 'Qwen3 Coder Plus'],
      ['qwen3-coder-480b', 'Qwen3 Coder 480B'],
      ['qwen3-max', 'Qwen3 Max'],
    ],
  },
  {
    id: 'amp',
    displayName: 'Amp',
    command: 'amp',
    protocol: 'stream-json',
    installHint: 'npm i -g @sourcegraph/amp',
    authHint: 'amp login',
    defaultEffort: '',
    efforts: [],
    models: [
      ['smart', 'Amp Smart'],
      ['rush', 'Amp Rush'],
      ['deep', 'Amp Deep'],
    ],
  },
  {
    id: 'goose',
    displayName: 'Goose',
    command: 'goose',
    protocol: 'acp',
    acpArgs: ['acp'],
    installHint: 'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
    authHint: 'goose configure',
    defaultEffort: '',
    efforts: [],
    models: [
      ['default', 'Goose Configured Model'],
      ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
      ['gpt-5', 'GPT-5'],
    ],
  },
  {
    id: 'droid',
    displayName: 'Factory Droid',
    command: 'droid',
    protocol: 'stream-json',
    installHint:
      process.platform === 'win32'
        ? 'irm https://app.factory.ai/cli/windows | iex'
        : 'curl -fsSL https://app.factory.ai/cli | sh',
    authHint: 'droid',
    defaultEffort: '',
    efforts: [],
    models: [
      ['claude-opus-4-6', 'Claude Opus 4.6'],
      ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
      ['gpt-5.3-codex', 'GPT-5.3 Codex'],
    ],
  },
  {
    id: 'auggie',
    displayName: 'Augment',
    command: 'auggie',
    protocol: 'acp',
    acpArgs: ['--acp'],
    installHint: 'npm i -g @augmentcode/auggie',
    authHint: 'auggie login',
    defaultEffort: '',
    efforts: [],
    models: [
      ['default', 'Augment Default'],
      ['claude-sonnet-4.5', 'Claude Sonnet 4.5'],
    ],
  },
  {
    id: 'kilo',
    displayName: 'Kilo Code',
    command: 'kilo',
    aliases: ['kilocode'],
    protocol: 'acp',
    acpArgs: ['acp'],
    installHint: 'npm i -g @kilocode/cli',
    authHint: 'kilo auth login',
    defaultEffort: '',
    efforts: [],
    models: [
      ['kilo/auto', 'Kilo Auto'],
      ['anthropic/claude-sonnet-4.5', 'Claude Sonnet 4.5'],
      ['deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro'],
    ],
  },
];

function findProviderBinary(spec: ProviderSpec): string | undefined {
  const candidates = [spec.command, ...(spec.aliases ?? [])];
  for (const cmd of candidates) {
    const found = findBinary(cmd);
    if (found) return found;
  }
  return undefined;
}

export function resolveProviderBinary(id: ProviderId): string | undefined {
  const spec = catalog.find((item) => item.id === id);
  return spec ? findProviderBinary(spec) : undefined;
}

async function probeCommandOutput(id: ProviderId, path: string, args: string[], timeoutMs = 12_000): Promise<string | undefined> {
  const child = spawnProvider(path, args, process.cwd(), id);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      output = (output + chunk).slice(0, 128_000);
    });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      void killProcessTree(child).catch(() => child.kill()).finally(() => resolve(undefined));
    }, timeoutMs);
    timer.unref();
    child.once('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? output : undefined);
    });
  });
}

async function probeVersion(id: ProviderId, path: string): Promise<string | undefined> {
  const out = await probeCommandOutput(id, path, ['--version'], 10_000);
  return out?.trim().split(/\r?\n/)[0];
}

function prettifyModelId(id: string): string {
  const clean = id.includes('/') ? id.split('/').slice(1).join('/') : id;
  return clean
    .replace(/[-_]+/g, ' ')
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function mergeModels(dynamicList: ProviderModelOption[], fallback: [string, string][]): ProviderModelOption[] {
  const seen = new Set<string>();
  const out: ProviderModelOption[] = [];
  for (const m of dynamicList) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  for (const [id, label] of fallback) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

const CURSOR_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const CURSOR_EFFORT_RE = /^(.+?)-(low|medium|high|xhigh|max)(-fast)?$/i;

function stripEffortFromLabel(label: string): string {
  return label
    .replace(/\(\s*(?:Extra\s+High|XHigh|Low|Medium|High|Max)\s*\)/gi, '')
    .replace(/\b(?:Extra\s+High|XHigh|Low|Medium|High|Max)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Cursor CLI exposes reasoning levels as separate model IDs (e.g. grok-4.7-low / medium / high / xhigh).
 * Fold multi-level families into a single clean model with per-model `efforts` + `effortModelIds`,
 * and mark single-variant models (like composer-2.5) with `efforts: []` so no fake effort picker is shown.
 */
export function foldCursorModels(raw: ProviderModelOption[]): ProviderModelOption[] {
  type Group = {
    baseId: string;
    baseLabel: string;
    variants: Array<{ effort: string; item: ProviderModelOption }>;
  };
  const order: Array<{ kind: 'single'; item: ProviderModelOption } | { kind: 'group'; key: string }> = [];
  const groups = new Map<string, Group>();

  for (const item of raw) {
    const match = item.id.match(CURSOR_EFFORT_RE);
    if (!match) {
      order.push({ kind: 'single', item: { ...item, efforts: [] } });
      continue;
    }
    const [, prefix, rawEffort, fastSuffix] = match;
    const effort = rawEffort.toLowerCase();
    const baseId = `${prefix}${fastSuffix ?? ''}`;
    let group = groups.get(baseId);
    if (!group) {
      group = {
        baseId,
        baseLabel: stripEffortFromLabel(item.label) || prettifyModelId(baseId),
        variants: [],
      };
      groups.set(baseId, group);
      order.push({ kind: 'group', key: baseId });
    }
    if (!group.variants.some((v) => v.effort === effort)) {
      group.variants.push({ effort, item });
    }
  }

  const folded: ProviderModelOption[] = [];
  for (const entry of order) {
    if (entry.kind === 'single') {
      folded.push(entry.item);
      continue;
    }
    const group = groups.get(entry.key)!;
    if (group.variants.length <= 1) {
      const only = group.variants[0].item;
      folded.push({
        id: only.id,
        label: stripEffortFromLabel(only.label) || only.label,
        efforts: [],
      });
      continue;
    }
    const sorted = [...group.variants].sort(
      (a, b) => CURSOR_EFFORT_ORDER.indexOf(a.effort) - CURSOR_EFFORT_ORDER.indexOf(b.effort),
    );
    const efforts = sorted.map((v) => v.effort);
    const effortModelIds: Record<string, string> = {};
    for (const v of sorted) effortModelIds[v.effort] = v.item.id;
    const defaultEffort = efforts.includes('medium')
      ? 'medium'
      : efforts.includes('high')
      ? 'high'
      : efforts[0];
    folded.push({
      id: group.baseId,
      label: group.baseLabel,
      efforts,
      defaultEffort,
      effortModelIds,
    });
  }
  return folded;
}

export function resolveCursorModelId(model: string, effort?: string): string {
  if (!model) return model;
  const cursorProv = providersCache?.data.find((p) => p.id === 'cursor');
  const matched = cursorProv?.models.find(
    (m) => m.id === model || (m.effortModelIds && Object.values(m.effortModelIds).includes(model)),
  );
  if (matched?.effortModelIds) {
    if (effort && matched.effortModelIds[effort]) return matched.effortModelIds[effort];
    if (matched.defaultEffort && matched.effortModelIds[matched.defaultEffort]) {
      return matched.effortModelIds[matched.defaultEffort];
    }
  }
  // Deterministic fallback when cache isn't warm (e.g. unit tests or folded ID passed directly)
  if (effort && CURSOR_EFFORT_ORDER.includes(effort.toLowerCase()) && !CURSOR_EFFORT_RE.test(model)) {
    if (/^grok-/i.test(model)) {
      if (model.endsWith('-fast')) {
        return `${model.slice(0, -5)}-${effort.toLowerCase()}-fast`;
      }
      return `${model}-${effort.toLowerCase()}`;
    }
  }
  return model;
}

export function resolveAntigravityModelId(model: string, effort?: string): { model: string; passEffortFlag: boolean } {
  if (!model) return { model, passEffortFlag: true };
  const agyProv = providersCache?.data.find((p) => p.id === 'antigravity');
  const matched = agyProv?.models.find(
    (m) => m.id === model || (m.effortModelIds && Object.values(m.effortModelIds).includes(model)),
  );
  if (matched?.effortModelIds) {
    if (effort && matched.effortModelIds[effort]) {
      return { model: matched.effortModelIds[effort], passEffortFlag: false };
    }
    if (matched.defaultEffort && matched.effortModelIds[matched.defaultEffort]) {
      return { model: matched.effortModelIds[matched.defaultEffort], passEffortFlag: false };
    }
  }
  return { model, passEffortFlag: true };
}

async function discoverDynamicModels(id: ProviderId, binaryPath: string): Promise<ProviderModelOption[]> {
  try {
    if (id === 'antigravity') {
      const out = await probeCommandOutput(id, binaryPath, ['models'], 10_000);
      if (!out) return [];
      const parsed: ProviderModelOption[] = [];
      for (const rawLine of out.split(/\r?\n/)) {
        const clean = rawLine.replace(/\u001b\[[0-9;]*m/g, '').trim();
        if (!clean || /^(?:fetching|available|model|error|please)/i.test(clean)) continue;
        // `agy models` outputs tab-separated: `gemini-4-neon-high\tGemini 4 Neon (High)`
        const tabIdx = clean.indexOf('\t');
        if (tabIdx > 0) {
          const mid = clean.slice(0, tabIdx).trim();
          const label = clean.slice(tabIdx + 1).trim();
          if (mid && /^[a-zA-Z0-9._:/-]+$/.test(mid)) {
            parsed.push({ id: mid, label: label || prettifyModelId(mid) });
            continue;
          }
        }
        const dashMatch = clean.match(/^([a-zA-Z0-9._:/-]+)\s+[-–—]\s+(.+?)(?:\s+\((?:default|current)\))?$/);
        if (dashMatch) {
          parsed.push({ id: dashMatch[1].trim(), label: dashMatch[2].trim() });
          continue;
        }
        const colMatch = clean.match(/^[*•-]?\s*([a-zA-Z0-9._:/-]+)(?:\s{2,}(.+))?$/);
        if (colMatch && /[0-9.-]/.test(colMatch[1])) {
          const mid = colMatch[1].trim();
          parsed.push({ id: mid, label: colMatch[2]?.trim() || prettifyModelId(mid) });
        }
      }
      return parsed;
    }

    if (id === 'opencode' || id === 'kilo') {
      const out = await probeCommandOutput(id, binaryPath, ['models'], 25_000);
      if (!out) return [];
      const parsed: ProviderModelOption[] = [];
      for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || !line.includes('/') || /\s/.test(line)) continue;
        const [ns] = line.split('/');
        parsed.push({ id: line, label: `${prettifyModelId(line)} (${ns})` });
      }
      return parsed;
    }

    if (id === 'cursor') {
      const out = await probeCommandOutput(id, binaryPath, ['models'], 10_000);
      if (!out) return [];
      const parsed: ProviderModelOption[] = [];
      for (const rawLine of out.split(/\r?\n/)) {
        const clean = rawLine.replace(/\u200b/g, '').trim();
        const match = clean.match(/^([a-zA-Z0-9._-]+)\s+-\s+(.+?)(?:\s+\((?:default|current)\))?$/);
        if (match) {
          parsed.push({ id: match[1].trim(), label: match[2].trim() });
        }
      }
      return parsed;
    }

    if (id === 'codex') {
      return readCodexModelsSync();
    }
  } catch {
    return [];
  }
  return [];
}

const VERIFIED_PROVIDERS = new Set<ProviderId>([
  'antigravity',
  'claude',
  'codex',
  'cursor',
  'opencode',
  'deepseek',
]);

function supportTierFor(id: ProviderId): ProviderSupportTier {
  return VERIFIED_PROVIDERS.has(id) ? 'verified' : 'experimental';
}

const PROVIDER_CACHE_VERSION = 13;
const PROVIDER_CACHE_PATH = join(
  process.env.NODEMESH_DATA_DIR || join(homedir(), '.nodemesh'),
  'providers_cache.json',
);

let providersCache: { at: number; data: DetectedProvider[] } | null = null;
let refreshInFlight: Promise<DetectedProvider[]> | null = null;

function readDiskProviderCache(): DetectedProvider[] | null {
  try {
    if (!existsSync(PROVIDER_CACHE_PATH)) return null;
    const raw = JSON.parse(readFileSync(PROVIDER_CACHE_PATH, 'utf8')) as {
      version?: number;
      providers?: DetectedProvider[];
    };
    if (raw.version !== PROVIDER_CACHE_VERSION) return null;
    if (!Array.isArray(raw.providers) || raw.providers.length === 0) return null;
    return raw.providers;
  } catch {
    return null;
  }
}

function writeDiskProviderCache(providers: DetectedProvider[]): void {
  try {
    mkdirSync(dirname(PROVIDER_CACHE_PATH), { recursive: true });
    writeFileSync(
      PROVIDER_CACHE_PATH,
      JSON.stringify({ version: PROVIDER_CACHE_VERSION, updatedAt: new Date().toISOString(), providers }, null, 2),
      'utf8',
    );
  } catch {
    /* ignore cache write errors */
  }
}

export function clearProviderCache(): void {
  providersCache = null;
  try {
    if (existsSync(PROVIDER_CACHE_PATH)) rmSync(PROVIDER_CACHE_PATH, { force: true });
  } catch {
    /* ignore */
  }
}

function finalizeProviderModels(
  id: ProviderId,
  dynamicModels: ProviderModelOption[],
  fallback: [string, string][],
): ProviderModelOption[] {
  if (id === 'antigravity' && dynamicModels.length > 0) {
    return foldCursorModels(dynamicModels);
  }
  const merged = mergeModels(dynamicModels, fallback);
  return id === 'cursor' ? foldCursorModels(merged) : merged;
}

function buildFastInitialProviders(): DetectedProvider[] {
  return catalog.map((spec) => {
    const { id, displayName, command, protocol, installHint, authHint, models, efforts, defaultEffort } = spec;
    if (protocol === 'api') {
      const apiInfo = getProviderPublicApiInfo(id);
      const merged = finalizeProviderModels(id, [], models);
      return {
        id,
        displayName,
        command,
        available: apiInfo.configured,
        authStatus: apiInfo.configured ? 'authenticated' : 'unauthenticated',
        authAccount: apiInfo.configured ? apiInfo.apiKeyMasked : undefined,
        protocol,
        supportTier: supportTierFor(id),
        apiBaseUrl: apiInfo.apiBaseUrl,
        apiKeySource: apiInfo.apiKeySource,
        ...(apiInfo.apiKeyMasked ? { apiKeyMasked: apiInfo.apiKeyMasked } : {}),
        installHint,
        authHint,
        defaultModel: merged[0]?.id ?? models[0][0],
        models: merged,
        efforts,
        defaultEffort,
      };
    }
    const binaryPath = findProviderBinary(spec);
    const codexDynamic = id === 'codex' && binaryPath ? readCodexModelsSync() : [];
    const merged = finalizeProviderModels(id, codexDynamic, models);
    const auth = detectProviderAuth(id, Boolean(binaryPath), codexDynamic.length);
    return {
      id,
      displayName,
      command,
      available: Boolean(binaryPath),
      authStatus: auth.authStatus,
      ...(auth.authAccount ? { authAccount: auth.authAccount } : {}),
      binaryPath,
      protocol,
      supportTier: supportTierFor(id),
      installHint,
      authHint,
      defaultModel: merged[0]?.id ?? models[0][0],
      models: merged,
      efforts,
      defaultEffort,
    };
  });
}

function readCodexModelsSync(): ProviderModelOption[] {
  try {
    const cachePath = join(homedir(), '.codex', 'models_cache.json');
    if (!existsSync(cachePath)) return [];
    const data = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      models?: Array<{
        slug?: string;
        display_name?: string;
        visibility?: string;
        default_reasoning_level?: string;
        supported_reasoning_levels?: Array<{ effort?: string }>;
      }>;
    };
    if (!Array.isArray(data.models)) return [];
    return data.models
      .filter((m) => typeof m.slug === 'string' && m.visibility !== 'hide')
      .map((m) => {
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((lvl) => (typeof lvl?.effort === 'string' ? lvl.effort : ''))
              .filter(Boolean)
          : undefined;
        return {
          id: m.slug!,
          label: m.display_name || prettifyModelId(m.slug!),
          ...(efforts ? { efforts } : {}),
          ...(typeof m.default_reasoning_level === 'string' ? { defaultEffort: m.default_reasoning_level } : {}),
        };
      });
  } catch {
    return [];
  }
}

async function runFullProviderProbe(onPartial?: (providers: DetectedProvider[]) => void): Promise<DetectedProvider[]> {
  const current = providersCache?.data && providersCache.data.length === catalog.length
    ? [...providersCache.data]
    : buildFastInitialProviders();

  await Promise.all(
    catalog.map(async (spec, idx) => {
      const { id, displayName, command, protocol, installHint, authHint, models, efforts, defaultEffort } = spec;
      if (protocol === 'api') {
        const apiCfg = getProviderApiConfig(id);
        const apiInfo = getProviderPublicApiInfo(id);
        const dynamicModels = apiCfg.apiKey
          ? await probeOpenAiModels(apiCfg.baseUrl, apiCfg.apiKey).catch(() => [])
          : [];
        const merged = finalizeProviderModels(id, dynamicModels, models);
        current[idx] = {
          id,
          displayName,
          command,
          available: apiInfo.configured,
          authStatus: apiInfo.configured ? 'authenticated' : 'unauthenticated',
          authAccount: apiInfo.configured ? apiInfo.apiKeyMasked : undefined,
          protocol,
          apiBaseUrl: apiInfo.apiBaseUrl,
          apiKeySource: apiInfo.apiKeySource,
          ...(apiInfo.apiKeyMasked ? { apiKeyMasked: apiInfo.apiKeyMasked } : {}),
          installHint,
          authHint,
          defaultModel: merged[0]?.id ?? models[0][0],
          models: merged,
          efforts,
          defaultEffort,
        };
        providersCache = { at: Date.now(), data: [...current] };
        writeDiskProviderCache(current);
        onPartial?.([...current]);
        return;
      }
      const binaryPath = findProviderBinary(spec);
      const [version, dynamicModels] = binaryPath
        ? await Promise.all([
            probeVersion(id, binaryPath).catch(() => undefined),
            discoverDynamicModels(id, binaryPath).catch(() => []),
          ])
        : [undefined, []];
      const merged = finalizeProviderModels(id, dynamicModels, models);
      const auth = detectProviderAuth(id, Boolean(binaryPath), dynamicModels.length);
      current[idx] = {
        id,
        displayName,
        command,
        available: Boolean(binaryPath),
        authStatus: auth.authStatus,
        ...(auth.authAccount ? { authAccount: auth.authAccount } : {}),
        binaryPath,
        version,
        protocol,
        supportTier: supportTierFor(id),
        installHint,
        authHint,
        defaultModel: merged[0]?.id ?? models[0][0],
        models: merged,
        efforts,
        defaultEffort,
      };
      providersCache = { at: Date.now(), data: [...current] };
      writeDiskProviderCache(current);
      onPartial?.([...current]);
    }),
  );

  providersCache = { at: Date.now(), data: current };
  writeDiskProviderCache(current);
  return current;
}

/**
 * Stale-while-revalidate provider discovery:
 * - Returns in <5ms from memory/disk cache (or instant PATH + Codex cache scan on first boot).
 * - Refreshes slow CLIs (like `opencode models`) asynchronously in the background and notifies via `onUpdate`.
 */
export async function detectProviders(
  forceRefresh = false,
  onUpdate?: (providers: DetectedProvider[]) => void,
): Promise<DetectedProvider[]> {
  if (!providersCache) {
    const disk = readDiskProviderCache();
    if (disk) {
      providersCache = { at: 0, data: disk };
    }
  }

  const isFresh = providersCache && providersCache.at > 0 && Date.now() - providersCache.at < 5 * 60_000;

  if (!forceRefresh && isFresh && providersCache) {
    return providersCache.data;
  }

  const triggerBg = () => {
    if (!refreshInFlight) {
      refreshInFlight = runFullProviderProbe(onUpdate).finally(() => {
        refreshInFlight = null;
      });
    }
    return refreshInFlight;
  };

  if (forceRefresh) {
    return triggerBg();
  }

  // Return instant snapshot (<5ms) and refresh slow CLIs silently in the background
  const instant = providersCache?.data ?? buildFastInitialProviders();
  providersCache = { at: providersCache?.at ?? 0, data: instant };
  void triggerBg();
  return instant;
}

export function getProviderCatalog(): ReadonlyArray<ProviderSpec> {
  return catalog;
}

export function providerCommand({
  member,
  cwd,
  prompt,
  permissionMode = 'workspace',
  attachments,
  attachmentDirs: extraAttachmentDirs,
}: Pick<AgentRunRequest, 'member' | 'cwd' | 'prompt' | 'permissionMode' | 'attachments' | 'attachmentDirs'>): {
  args: string[];
  stdin?: string;
} {
  const { provider, model, effort, sessionId } = member;
  const modelArgs = model ? ['--model', model] : [];
  // Filter to files still present on disk so a deleted attachment never crashes a CLI invocation
  const existingAttachments = (attachments ?? []).filter((a) => existsSync(a.path));
  const imageAttachmentPaths = existingAttachments.filter((a) => a.kind === 'image').map((a) => a.path);
  const nonTextAttachmentPaths = existingAttachments.filter((a) => a.kind !== 'text').map((a) => a.path);
  const attachmentDirs = [
    ...new Set([
      ...existingAttachments.map((a) => dirname(a.path)),
      ...(extraAttachmentDirs ?? []).filter((d) => existsSync(d)),
    ]),
  ];
  switch (provider) {
    case 'antigravity': {
      return {
        args: ['acp', ...(permissionMode === 'full' ? ['--dangerously-skip-permissions'] : [])],
      };
    }
    case 'claude': {
      const cliEffort = effort === 'ultrathink' ? 'max' : effort;
      const effortArgs = cliEffort ? ['--effort', cliEffort] : [];
      const permMode =
        permissionMode === 'plan'
          ? 'plan'
          : permissionMode === 'full'
          ? 'bypassPermissions'
          : 'auto';
      const addDirArgs = attachmentDirs.flatMap((dir) => ['--add-dir', dir]);
      return {
        args: ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
          '--permission-mode', permMode, ...modelArgs, ...effortArgs, ...addDirArgs,
          ...(sessionId ? ['--resume', sessionId] : [])],
        stdin: prompt,
      };
    }
    case 'codex': {
      const safeEffort = effort && /^[A-Za-z0-9_-]{1,40}$/.test(effort) ? effort : undefined;
      const effortArgs = safeEffort ? ['-c', `model_reasoning_effort="${safeEffort}"`] : [];
      const imageArgs = imageAttachmentPaths.flatMap((imgPath) => ['-i', imgPath]);
      const permArgs =
        permissionMode === 'full'
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : permissionMode === 'plan'
          ? sessionId
            ? ['-c', 'sandbox_mode="read-only"']
            : ['--sandbox', 'read-only']
          : sessionId
          ? ['-c', 'sandbox_mode="workspace-write"']
          : ['--sandbox', 'workspace-write'];
      return {
        args: ['exec', ...(sessionId ? ['resume'] : ['-C', cwd]), '--json', '--skip-git-repo-check',
          ...permArgs, ...modelArgs, ...effortArgs, ...imageArgs, '--', ...(sessionId ? [sessionId] : []), '-'],
        stdin: prompt,
      };
    }
    case 'opencode': {
      const effectiveModel = model && effort && !model.includes('#') ? `${model}#${effort}` : model;
      const ocModelArgs = effectiveModel ? ['--model', effectiveModel] : [];
      // Text attachments are already inlined in <attached_files>; pass only images/binaries via --file to avoid double-billing
      const fileArgs = nonTextAttachmentPaths.flatMap((p) => ['--file', p]);
      const permArgs =
        permissionMode === 'plan'
          ? ['--agent', 'plan']
          : permissionMode === 'full'
          ? ['--auto']
          : [];
      const args = [
        'run',
        '--standalone',
        '--format',
        'json',
        ...permArgs,
        ...ocModelArgs,
        ...fileArgs,
        ...(sessionId ? ['--session', sessionId] : []),
      ];
      // Longer graph handoffs can exceed the Windows command-line limit.
      return prompt.length > 8_192 ? { args, stdin: prompt } : { args: [...args, '--', prompt] };
    }
    case 'cursor': {
      const permArgs =
        permissionMode === 'plan'
          ? ['--trust', '--mode', 'plan']
          : permissionMode === 'full'
          ? ['--trust', '--force']
          : ['--trust'];
      const resolvedModel = model ? resolveCursorModelId(model, effort) : '';
      const cursorModelArgs = resolvedModel ? ['--model', resolvedModel] : [];
      return {
        args: ['--print', ...permArgs, '--workspace', cwd, '--output-format', 'stream-json', '--stream-partial-output',
          ...cursorModelArgs, ...(sessionId ? ['--resume', sessionId] : [])],
        stdin: prompt,
      };
    }
    case 'gemini': {
      const permArgs =
        permissionMode === 'plan'
          ? ['--approval-mode', 'plan']
          : permissionMode === 'full'
          ? ['--yolo']
          : ['--approval-mode', 'auto_edit'];
      const includeDirArgs = attachmentDirs.slice(0, 5).flatMap((dir) => ['--include-directories', dir]);
      return {
        args: [
          '-p',
          '',
          '--output-format',
          'stream-json',
          ...permArgs,
          ...includeDirArgs,
          ...(model ? ['-m', model] : []),
          ...(sessionId ? ['--resume', sessionId] : []),
        ],
        stdin: prompt,
      };
    }
    case 'qwen': {
      const permArgs =
        permissionMode === 'plan'
          ? ['--approval-mode', 'plan']
          : permissionMode === 'full'
          ? ['--yolo']
          : ['--approval-mode', 'auto-edit'];
      const includeDirArgs = attachmentDirs.slice(0, 5).flatMap((dir) => ['--include-directories', dir]);
      return {
        args: [
          '--output-format',
          'stream-json',
          ...permArgs,
          ...includeDirArgs,
          ...(model ? ['-m', model] : []),
          ...(sessionId ? ['--resume', sessionId] : []),
        ],
        stdin: prompt,
      };
    }
    case 'amp': {
      const permArgs = permissionMode === 'full' ? ['--dangerously-allow-all'] : [];
      const modeArgs = model && /^(?:smart|rush|deep)$/i.test(model) ? ['--mode', model.toLowerCase()] : [];
      return {
        args: ['-x', '--stream-json', ...permArgs, ...modeArgs],
        stdin: prompt,
      };
    }
    case 'droid': {
      const permArgs =
        permissionMode === 'plan'
          ? []
          : permissionMode === 'full'
          ? ['--auto', 'high']
          : ['--auto', 'medium'];
      return {
        args: [
          'exec',
          '--output-format',
          'stream-json',
          ...permArgs,
          ...(model ? ['-m', model] : []),
          ...(sessionId ? ['-s', sessionId] : []),
        ],
        stdin: prompt,
      };
    }
    case 'deepseek':
      return { args: [] };
    case 'devin':
    case 'kiro':
    case 'copilot':
    case 'kimi':
    case 'goose':
    case 'auggie':
    case 'kilo': {
      const spec = catalog.find((item) => item.id === provider);
      return { args: [...(spec?.acpArgs ?? ['acp'])] };
    }
  }
}

export class ProcessTerminationError extends Error {}

const GENERATED_IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|avif)$/i;

/** Scan ~/.codex/generated_images/<sessionId> for images created during this Codex run. */
function findNewCodexGeneratedImages(sessionId: string | undefined, sinceMs: number): string[] {
  const root = join(homedir(), '.codex', 'generated_images');
  if (!existsSync(root)) return [];
  const candidateDirs: string[] = [];
  if (sessionId) {
    const exact = join(root, sessionId);
    if (existsSync(exact)) candidateDirs.push(exact);
  } else {
    try {
      for (const d of readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const full = join(root, d.name);
        if (statSync(full).mtimeMs >= sinceMs - 2000) candidateDirs.push(full);
      }
    } catch {
      /* ignore */
    }
  }
  const found: Array<{ path: string; mtime: number }> = [];
  for (const dir of candidateDirs) {
    try {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile() || !GENERATED_IMAGE_EXT.test(f.name)) continue;
        const full = join(dir, f.name);
        const mtime = statSync(full).mtimeMs;
        if (mtime >= sinceMs - 1500) found.push({ path: full, mtime });
      }
    } catch {
      /* ignore */
    }
  }
  return found.sort((a, b) => a.mtime - b.mtime).map((x) => x.path);
}

export type ProviderResumeMode = 'cli' | 'acp-load' | 'memory' | 'none';

export function getProviderResumeMode(id: ProviderId): ProviderResumeMode {
  if (id === 'amp') return 'none';
  const spec = catalog.find((item) => item.id === id);
  if (!spec) return 'none';
  if (spec.protocol === 'acp') return 'acp-load';
  if (spec.protocol === 'api') return 'memory';
  return 'cli';
}

export class CliAgentDriver implements AgentDriver {
  private async runCliOnce(
    provider: ProviderSpec,
    binary: string,
    request: AgentRunRequest,
    onEmitted: () => void,
  ): Promise<AgentRunResult> {
    const { member, cwd, signal, onDelta, onActivity } = request;
    const runStartMs = Date.now();
    const { args, stdin } = providerCommand(request);
    const child = spawnProvider(binary, args, cwd, member.provider);
    const rawStdoutTail: string[] = [];
    const cliVersion = providersCache?.data.find((p) => p.id === member.provider)?.version;
    const output = new AgentOutput(
      member.provider,
      (delta) => {
        if (!signal.aborted) {
          onEmitted();
          onDelta(delta);
        }
      },
      (activity) => {
        if (!signal.aborted) {
          onEmitted();
          onActivity?.(activity);
        }
      },
    );
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (line.trim()) {
        rawStdoutTail.push(line.slice(0, 320));
        if (rawStdoutTail.length > 40) rawStdoutTail.shift();
      }
      output.line(line);
    });
    child.stderr.setEncoding('utf8');
    let stderr = '';
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8_192); });
    child.stdin.on('error', () => {
      // A process can exit before reading stdin. Its exit and stderr carry the actual error.
    });

    let termination: Promise<void> | undefined;
    let rejectTermination!: (error: ProcessTerminationError) => void;
    const terminationFailure = new Promise<never>((_, reject) => { rejectTermination = reject; });
    const abort = () => {
      termination = killProcessTree(child).catch((error: unknown) => {
        rejectTermination(new ProcessTerminationError(`Could not stop the ${member.provider} process tree.`, { cause: error }));
      });
    };
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });

    try {
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      else child.stdin.end(stdin, 'utf8');
      const code = await Promise.race([closed, terminationFailure]);
      await termination;
      signal.throwIfAborted();
      if (output.error || code !== 0) {
        const errMsg = output.error || stderr.trim() || `${member.provider} exited with code ${code}.`;
        recordProviderDiagnostic({
          providerId: member.provider,
          protocol: provider.protocol,
          ok: false,
          durationMs: Date.now() - runStartMs,
          cliVersion,
          command: binary,
          args,
          exitCode: code,
          error: errMsg,
          stdoutTail: rawStdoutTail,
          stderrTail: stderr.split('\n'),
        });
        throw new Error(errMsg);
      }
      recordProviderDiagnostic({
        providerId: member.provider,
        protocol: provider.protocol,
        ok: true,
        durationMs: Date.now() - runStartMs,
        cliVersion,
        command: binary,
        args,
        exitCode: code,
        stdoutTail: rawStdoutTail,
        stderrTail: stderr.split('\n'),
      });
      let finalOutput = output.finalOutput;
      if (member.provider === 'codex') {
        const imgs = findNewCodexGeneratedImages(output.sessionId ?? member.sessionId, runStartMs);
        for (const imgPath of imgs) {
          const encoded = encodeURIComponent(imgPath);
          if (finalOutput && (finalOutput.includes(encoded) || finalOutput.includes(imgPath))) continue;
          const ts = new Date().toISOString();
          onActivity?.({
            id: `codex-img-${basename(imgPath)}`,
            kind: 'tool',
            title: `Image: ${basename(imgPath)}`,
            filePath: imgPath,
            detail: imgPath,
            status: 'done',
            startedAt: ts,
            finishedAt: ts,
          });
          const mdImg = `\n\n![${basename(imgPath)}](/api/media?path=${encoded})`;
          if (!signal.aborted) onDelta(mdImg);
          finalOutput = (finalOutput ?? '') + mdImg;
        }
      }
      const resumed = Boolean(member.sessionId && (!output.sessionId || output.sessionId === member.sessionId));
      let turnUsage = output.usage;
      let cumulativeUsage: AgentRunResult['cumulativeUsage'];
      if (member.provider === 'codex' && output.usage) {
        cumulativeUsage = { ...output.usage };
        const prev = resumed ? member.lastCumulativeUsage : undefined;
        if (prev && output.usage.inputTokens >= prev.inputTokens && output.usage.outputTokens >= prev.outputTokens) {
          const deltaIn = output.usage.inputTokens - prev.inputTokens;
          const deltaOut = output.usage.outputTokens - prev.outputTokens;
          const deltaCached = Math.max(0, (output.usage.cachedInputTokens ?? 0) - (prev.cachedInputTokens ?? 0));
          turnUsage = {
            inputTokens: deltaIn,
            outputTokens: deltaOut,
            ...(deltaCached > 0 ? { cachedInputTokens: Math.min(deltaCached, deltaIn) } : {}),
            ...(output.usage.costUsd !== undefined
              ? { costUsd: Math.max(0, Number((output.usage.costUsd - (prev.costUsd ?? 0)).toFixed(6))) }
              : {}),
          };
        }
      }
      return {
        sessionId: output.sessionId,
        output: finalOutput,
        resumed,
        ...(turnUsage ? { usage: turnUsage } : {}),
        ...(cumulativeUsage ? { cumulativeUsage } : {}),
      };
    } finally {
      signal.removeEventListener('abort', abort);
      lines.close();
    }
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const { member, signal } = request;
    signal.throwIfAborted();
    const provider = catalog.find((item) => item.id === member.provider);
    if (!provider) throw new Error(`Unknown provider: ${member.provider}.`);

    if (provider.protocol === 'api') {
      return runDeepSeekTurn(request);
    }

    const binary = findProviderBinary(provider);
    if (!binary) throw new Error(`The ${member.provider} CLI is not installed or not on PATH.`);

    if (provider.protocol === 'acp') {
      if (member.provider === 'antigravity') {
        const resolved = member.model ? resolveAntigravityModelId(member.model, member.effort) : { model: '' };
        const acpArgs = [
          ...(provider.acpArgs ?? ['acp']),
          ...(request.permissionMode === 'full' ? ['--dangerously-skip-permissions'] : []),
        ];
        return runAcpTurn(binary, acpArgs, {
          ...request,
          member: { ...member, model: resolved.model || member.model },
        });
      }
      return runAcpTurn(binary, provider.acpArgs ?? ['acp'], request);
    }

    const resumeMode = getProviderResumeMode(member.provider);
    if (resumeMode === 'none') {
      const res = await this.runCliOnce(
        provider,
        binary,
        {
          ...request,
          member: { ...member, sessionId: undefined },
          prompt: request.coldPrompt ?? request.prompt,
        },
        () => {},
      );
      return { ...res, sessionId: undefined, resumed: false };
    }

    let emittedAny = false;
    try {
      return await this.runCliOnce(provider, binary, request, () => {
        emittedAny = true;
      });
    } catch (err) {
      // Stale CLI session ID: retry once cleanly without --resume ONLY when the error looks like a stale/missing session
      // and no text or tool activity was emitted yet (avoid duplicating edits or retrying rate limits / auth errors).
      const errText = err instanceof Error ? err.message : String(err);
      const looksLikeStaleSession =
        /(?:session|conversation|thread|resume).*(?:not\s+found|invalid|expired|unknown|missing|does\s+not\s+exist|cannot\s+resume|no\s+such|unrecognized)|(?:not\s+found|invalid|unknown|no\s+such).*(?:session|conversation|thread)/i.test(
          errText,
        );
      if (
        member.sessionId &&
        !emittedAny &&
        !signal.aborted &&
        request.coldPrompt &&
        looksLikeStaleSession &&
        !(err instanceof ProcessTerminationError)
      ) {
        const retryRes = await this.runCliOnce(
          provider,
          binary,
          {
            ...request,
            member: { ...member, sessionId: undefined },
            prompt: request.coldPrompt,
          },
          () => {},
        );
        return { ...retryRes, resumed: false };
      }
      throw err;
    }
  }
}
