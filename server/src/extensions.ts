import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { DetectedMcpServer, DetectedSkill, ExtensionsResponse, ProviderId } from '../../shared/types';

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sanitizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return raw.split('?')[0] ?? raw;
  }
}

function parseJsonMcpMap(
  map: unknown,
  provider: ProviderId,
  scope: 'global' | 'workspace',
  sourcePath: string,
): DetectedMcpServer[] {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  const out: DetectedMcpServer[] = [];
  for (const [name, rawCfg] of Object.entries(map as Record<string, unknown>)) {
    if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) continue;
    const cfg = rawCfg as Record<string, unknown>;
    const enabled = cfg.disabled !== true && cfg.enabled !== false;
    const cmd = typeof cfg.command === 'string' ? cfg.command : Array.isArray(cfg.command) ? String(cfg.command[0] ?? '') : '';
    const url = typeof cfg.url === 'string' ? cfg.url : typeof cfg.serverUrl === 'string' ? cfg.serverUrl : '';
    const typeField = typeof cfg.type === 'string' ? cfg.type.toLowerCase() : '';
    const transport: DetectedMcpServer['transport'] = url
      ? typeField === 'sse'
        ? 'sse'
        : 'http'
      : cmd
      ? 'stdio'
      : 'unknown';
    const detail = url ? sanitizeUrl(url) : cmd ? basename(cmd) : typeField || 'configured';
    out.push({
      id: `${provider}:${scope}:${name}`,
      name,
      provider,
      scope,
      transport,
      detail,
      enabled,
      sourcePath,
    });
  }
  return out;
}

/** Parse [mcp_servers.<name>] blocks from ~/.codex/config.toml without exposing env secrets. */
function parseCodexTomlMcp(filePath: string): DetectedMcpServer[] {
  if (!existsSync(filePath)) return [];
  let text = '';
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const blocks = new Map<string, { url?: string; command?: string; enabled: boolean }>();
  let current: string | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      const sec = secMatch[1].trim();
      const mcpMatch = sec.match(/^mcp_servers\.([^\.\s]+|"[^"]+"|'[^']+')$/);
      if (mcpMatch) {
        current = mcpMatch[1].replace(/^["']|["']$/g, '');
        if (!blocks.has(current)) blocks.set(current, { enabled: true });
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const entry = blocks.get(current)!;
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim().replace(/^["']|["']$/g, '');
    if (key === 'url') entry.url = val;
    else if (key === 'command') entry.command = val;
    else if (key === 'enabled') entry.enabled = val !== 'false';
  }

  return [...blocks.entries()].map(([name, info]) => ({
    id: `codex:global:${name}`,
    name,
    provider: 'codex',
    scope: 'global',
    transport: info.url ? 'http' : info.command ? 'stdio' : 'unknown',
    detail: info.url ? sanitizeUrl(info.url) : info.command ? basename(info.command) : 'configured',
    enabled: info.enabled,
    sourcePath: filePath,
  }));
}

function parseSkillMd(filePath: string): { name: string; description: string } {
  const fallbackName = basename(dirname(filePath));
  try {
    const text = readFileSync(filePath, 'utf8').slice(0, 4000);
    const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fmMatch) {
      const fm = fmMatch[1];
      const nameMatch = fm.match(/^name:\s*["']?(.+?)["']?\s*$/m);
      const descMatch = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
      return {
        name: nameMatch?.[1]?.trim() || fallbackName,
        description: (descMatch?.[1]?.trim() || '').slice(0, 200),
      };
    }
    const h1 = text.match(/^#\s+(.+)$/m);
    return { name: h1?.[1]?.trim() || fallbackName, description: '' };
  } catch {
    return { name: fallbackName, description: '' };
  }
}

function scanSkillsDir(
  rootDir: string,
  provider: ProviderId,
  scope: 'global' | 'workspace',
  depth = 0,
): DetectedSkill[] {
  if (!existsSync(rootDir) || depth > 3) return [];
  const results: DetectedSkill[] = [];
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    if (d.name === 'node_modules' || d.name === '.git') continue;
    const full = join(rootDir, d.name);
    const skillMd = join(full, 'SKILL.md');
    if (existsSync(skillMd)) {
      const meta = parseSkillMd(skillMd);
      const isSystem = rootDir.includes(`${'.system'}`) || d.name === '.system';
      results.push({
        id: `${provider}:${scope}:${skillMd}`,
        name: meta.name,
        description: meta.description,
        provider,
        scope: isSystem ? 'system' : scope,
        sourcePath: skillMd,
      });
    } else if (depth < 2) {
      results.push(...scanSkillsDir(full, provider, scope, depth + 1));
    }
  }
  return results;
}

/** Read-only discovery of local CLI MCP servers & Skills (strictly sanitized, zero secrets). */
export function discoverExtensions(workspaceDir?: string): ExtensionsResponse {
  const home = homedir();
  const ws = workspaceDir ? resolve(workspaceDir) : null;
  const mcpServers: DetectedMcpServer[] = [];
  const skills: DetectedSkill[] = [];

  // 1. Claude Code
  const claudeJsonPath = join(home, '.claude.json');
  const claudeJson = readJsonSafe(claudeJsonPath);
  if (claudeJson) {
    mcpServers.push(...parseJsonMcpMap(claudeJson.mcpServers, 'claude', 'global', claudeJsonPath));
    if (ws && claudeJson.projects && typeof claudeJson.projects === 'object') {
      for (const [projPath, projRaw] of Object.entries(claudeJson.projects as Record<string, unknown>)) {
        if (projPath.toLowerCase() === ws.toLowerCase() && projRaw && typeof projRaw === 'object') {
          mcpServers.push(
            ...parseJsonMcpMap((projRaw as Record<string, unknown>).mcpServers, 'claude', 'workspace', claudeJsonPath),
          );
        }
      }
    }
  }
  const claudeSettingsPath = join(home, '.claude', 'settings.json');
  const claudeSettings = readJsonSafe(claudeSettingsPath);
  if (claudeSettings) {
    mcpServers.push(...parseJsonMcpMap(claudeSettings.mcpServers, 'claude', 'global', claudeSettingsPath));
  }
  if (ws) {
    const wsMcpPath = join(ws, '.mcp.json');
    const wsMcp = readJsonSafe(wsMcpPath);
    if (wsMcp) mcpServers.push(...parseJsonMcpMap(wsMcp.mcpServers, 'claude', 'workspace', wsMcpPath));
    skills.push(...scanSkillsDir(join(ws, '.claude', 'skills'), 'claude', 'workspace'));
  }
  skills.push(...scanSkillsDir(join(home, '.claude', 'skills'), 'claude', 'global'));

  // 2. OpenAI Codex
  mcpServers.push(...parseCodexTomlMcp(join(home, '.codex', 'config.toml')));
  skills.push(...scanSkillsDir(join(home, '.codex', 'skills'), 'codex', 'global'));
  if (ws) skills.push(...scanSkillsDir(join(ws, '.codex', 'skills'), 'codex', 'workspace'));

  // 3. Cursor Agent
  const cursorMcpPath = join(home, '.cursor', 'mcp.json');
  const cursorMcp = readJsonSafe(cursorMcpPath);
  if (cursorMcp) mcpServers.push(...parseJsonMcpMap(cursorMcp.mcpServers, 'cursor', 'global', cursorMcpPath));
  skills.push(...scanSkillsDir(join(home, '.cursor', 'skills'), 'cursor', 'global'));
  if (ws) {
    const wsCursorMcpPath = join(ws, '.cursor', 'mcp.json');
    const wsCursorMcp = readJsonSafe(wsCursorMcpPath);
    if (wsCursorMcp) mcpServers.push(...parseJsonMcpMap(wsCursorMcp.mcpServers, 'cursor', 'workspace', wsCursorMcpPath));
    skills.push(...scanSkillsDir(join(ws, '.cursor', 'skills'), 'cursor', 'workspace'));
  }

  // 4. OpenCode
  const opencodePath = join(home, '.config', 'opencode', 'opencode.json');
  const opencodeJson = readJsonSafe(opencodePath);
  if (opencodeJson) {
    mcpServers.push(...parseJsonMcpMap(opencodeJson.mcp, 'opencode', 'global', opencodePath));
  }
  skills.push(...scanSkillsDir(join(home, '.config', 'opencode', 'skills'), 'opencode', 'global'));

  // 5. Antigravity CLI (`~/.gemini/antigravity-cli/`) & Gemini CLI (`~/.gemini/`)
  const agySettingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const agySettings = readJsonSafe(agySettingsPath);
  if (agySettings) {
    mcpServers.push(...parseJsonMcpMap(agySettings.mcpServers, 'antigravity', 'global', agySettingsPath));
  }
  skills.push(...scanSkillsDir(join(home, '.gemini', 'antigravity-cli', 'skills'), 'antigravity', 'global'));
  if (ws) {
    skills.push(...scanSkillsDir(join(ws, '.agent', 'skills'), 'antigravity', 'workspace'));
  }

  const geminiSettingsPath = join(home, '.gemini', 'settings.json');
  const geminiSettings = readJsonSafe(geminiSettingsPath);
  if (geminiSettings) {
    mcpServers.push(...parseJsonMcpMap(geminiSettings.mcpServers, 'gemini', 'global', geminiSettingsPath));
  }
  skills.push(...scanSkillsDir(join(home, '.gemini', 'skills'), 'gemini', 'global'));

  // Deduplicate by id
  const uniqueMcp = [...new Map(mcpServers.map((m) => [m.id, m])).values()];
  const uniqueSkills = [...new Map(skills.map((s) => [s.id, s])).values()].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  );
  return { mcpServers: uniqueMcp, skills: uniqueSkills };
}
