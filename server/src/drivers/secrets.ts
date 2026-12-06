import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProviderId } from '../../../shared/types';

export interface StoredProviderSecret {
  apiKey?: string;
  baseUrl?: string;
}

const DEFAULT_BASE_URLS: Partial<Record<ProviderId, string>> = {
  deepseek: 'https://api.deepseek.com',
};

const ENV_API_KEYS: Partial<Record<ProviderId, string[]>> = {
  deepseek: ['DEEPSEEK_API_KEY'],
};

function secretsPath(): string {
  return join(process.env.NODEMESH_DATA_DIR || join(homedir(), '.nodemesh'), 'provider_secrets.json');
}

function readAllSecrets(): Record<string, StoredProviderSecret> {
  const path = secretsPath();
  try {
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, StoredProviderSecret>) : {};
  } catch {
    return {};
  }
}

function writeAllSecrets(data: Record<string, StoredProviderSecret>): void {
  const path = secretsPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function maskSecretKey(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  if (clean.length <= 8) return '••••';
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

export function normalizeApiBaseUrl(raw: string | undefined, fallback: string): string {
  const candidate = (raw ?? '').trim().replace(/\/+$/, '');
  if (!candidate) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Base URL must be a valid http:// or https:// URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Base URL must start with http:// or https://.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Base URL cannot contain credentials, a query, or a fragment.');
  }
  if (parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('Remote API endpoints require HTTPS.');
  }
  return parsed.href.replace(/\/+$/, '');
}

/** Server-internal lookup (returns raw API key from file or env; NEVER serialize to clients). */
export function getProviderApiConfig(id: ProviderId): { apiKey?: string; baseUrl: string; source: 'file' | 'env' | 'none' } {
  const all = readAllSecrets();
  const entry = all[id] ?? {};
  const defaultUrl = DEFAULT_BASE_URLS[id] ?? 'https://api.deepseek.com';
  const baseUrl = entry.baseUrl?.trim() || defaultUrl;
  if (entry.apiKey?.trim()) {
    return { apiKey: entry.apiKey.trim(), baseUrl, source: 'file' };
  }
  for (const envName of ENV_API_KEYS[id] ?? []) {
    const val = process.env[envName]?.trim();
    if (val) return { apiKey: val, baseUrl: defaultUrl, source: 'env' };
  }
  return { baseUrl, source: 'none' };
}

/** Safe client-facing summary (masked key only). */
export function getProviderPublicApiInfo(id: ProviderId): {
  configured: boolean;
  apiBaseUrl: string;
  apiKeyMasked?: string;
  apiKeySource: 'file' | 'env' | 'none';
} {
  const cfg = getProviderApiConfig(id);
  let publicBaseUrl: string;
  try {
    const url = new URL(cfg.baseUrl);
    url.username = url.password = url.search = url.hash = '';
    publicBaseUrl = url.href.replace(/\/+$/, '');
  } catch {
    publicBaseUrl = DEFAULT_BASE_URLS[id] ?? 'https://api.deepseek.com';
  }
  return {
    configured: Boolean(cfg.apiKey),
    apiBaseUrl: publicBaseUrl,
    apiKeySource: cfg.source,
    ...(cfg.apiKey ? { apiKeyMasked: maskSecretKey(cfg.apiKey) } : {}),
  };
}

export function setProviderApiConfig(
  id: ProviderId,
  update: { apiKey?: string; baseUrl?: string; clearKey?: boolean },
): { configured: boolean; apiBaseUrl: string; apiKeyMasked?: string } {
  const all = readAllSecrets();
  const prev = all[id] ?? {};
  const defaultUrl = DEFAULT_BASE_URLS[id] ?? 'https://api.deepseek.com';
  const next: StoredProviderSecret = { ...prev };

  if (update.clearKey) {
    delete next.apiKey;
  } else if (update.apiKey !== undefined) {
    const trimmed = update.apiKey.trim();
    if (trimmed) next.apiKey = trimmed;
  }

  if (update.baseUrl !== undefined) {
    const baseUrl = normalizeApiBaseUrl(update.baseUrl, defaultUrl);
    if (baseUrl !== (prev.baseUrl || defaultUrl) && !update.clearKey && !update.apiKey?.trim()
      && (prev.apiKey || (baseUrl !== defaultUrl && getProviderApiConfig(id).source === 'env'))) {
      throw new Error('Enter the API key for the new endpoint before changing the Base URL.');
    }
    next.baseUrl = baseUrl;
  }

  all[id] = next;
  writeAllSecrets(all);
  return getProviderPublicApiInfo(id);
}
