import { arch, platform, release } from 'node:os';
import type { ProviderDiagnosticSnapshot, ProviderId } from '../../../shared/types';

const MAX_TAIL_LINES = 25;
const MAX_LINE_LEN = 320;
const latestByProvider = new Map<ProviderId, ProviderDiagnosticSnapshot>();

/** Scrub tokens, API keys, and auth headers so diagnostic reports are safe to share in bug reports. */
export function scrubSecrets(raw: string): string {
  return raw
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, 'sk-***REDACTED***')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,})\b/g, (m) => `${m.slice(0, 4)}***REDACTED***`)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, 'github_pat_***REDACTED***')
    .replace(/\b(AIza[0-9A-Za-z_-]{16,})\b/g, 'AIza***REDACTED***')
    .replace(/\b(xox[baprs]-[0-9A-Za-z-]{10,})\b/g, 'xox***REDACTED***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***REDACTED***')
    .replace(/((?:\b[\w-]*(?:api[_-]?key|token|secret|password|authorization)|\bcode)["']?\s*[=:]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'&,;}{]+)/gi, '$1***REDACTED***');
}

function clipLines(lines: string[]): string[] {
  return lines
    .map((l) => scrubSecrets(l).replace(/\r/g, '').trimEnd())
    .filter(Boolean)
    .slice(-MAX_TAIL_LINES)
    .map((l) => (l.length > MAX_LINE_LEN ? `${l.slice(0, MAX_LINE_LEN)}…` : l));
}

export function recordProviderDiagnostic(
  input: Omit<ProviderDiagnosticSnapshot, 'os' | 'timestamp' | 'stdoutTail' | 'stderrTail'> & {
    stdoutTail?: string[];
    stderrTail?: string[];
  },
): ProviderDiagnosticSnapshot {
  const snapshot: ProviderDiagnosticSnapshot = {
    ...input,
    timestamp: new Date().toISOString(),
    os: `${platform()}/${arch()} (${release()})`,
    args: input.args?.map((a) => (a.length > 160 ? `<arg:${a.length} chars>` : scrubSecrets(a))),
    error: input.error ? scrubSecrets(input.error).slice(0, 1200) : undefined,
    stdoutTail: clipLines(input.stdoutTail ?? []),
    stderrTail: clipLines(input.stderrTail ?? []),
  };
  latestByProvider.set(input.providerId, snapshot);
  return snapshot;
}

export function getProviderDiagnostic(providerId: ProviderId): ProviderDiagnosticSnapshot | null {
  return latestByProvider.get(providerId) ?? null;
}

export function formatDiagnosticMarkdown(snap: ProviderDiagnosticSnapshot): string {
  const lines: string[] = [
    `### MutuCode Provider Diagnostic Report`,
    `- **Provider**: \`${snap.providerId}\` (\`${snap.protocol}\`)`,
    `- **Result**: ${snap.ok ? 'OK' : 'FAILED'} (${snap.durationMs}ms)${snap.exitCode !== undefined ? ` · exit=${snap.exitCode}` : ''}`,
    `- **OS**: \`${snap.os}\``,
    ...(snap.cliVersion ? [`- **CLI Version**: \`${snap.cliVersion}\``] : []),
    ...(snap.command ? [`- **Command**: \`${snap.command} ${(snap.args ?? []).join(' ')}\``] : []),
    `- **Timestamp**: ${snap.timestamp}`,
  ];
  if (snap.error) {
    lines.push('', '**Error**', '```text', snap.error, '```');
  }
  if (snap.stderrTail.length > 0) {
    lines.push('', '**Stderr (tail, secrets redacted)**', '```text', ...snap.stderrTail, '```');
  }
  if (snap.stdoutTail.length > 0) {
    lines.push('', '**Stdout / Wire Trace (tail, secrets redacted)**', '```text', ...snap.stdoutTail, '```');
  }
  return lines.join('\n');
}
