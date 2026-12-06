import { useCallback, useEffect, useState } from 'react';
import { Loader2, Plug, RefreshCw, Sparkles } from 'lucide-react';
import type { ExtensionsResponse, ProviderId } from '../../../../shared/types';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { PROVIDER_META, PROVIDER_ORDER, ProviderIcon } from '../ProviderIcon';
import { Button } from '../ui/button';
import { SettingGroup, SettingSection } from '../ui/section';

export function ExtensionsPane({ workspaceDir }: { workspaceDir?: string }) {
  const { t } = useI18n();
  const [data, setData] = useState<ExtensionsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<'all' | ProviderId>('all');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.extensions(workspaceDir);
      setData(r);
    } catch {
      setData({ mcpServers: [], skills: [] });
    } finally {
      setLoading(false);
    }
  }, [workspaceDir]);

  useEffect(() => {
    void load();
  }, [load]);

  const mcpList = (data?.mcpServers ?? []).filter((m) => filter === 'all' || m.provider === filter);
  const skillList = (data?.skills ?? []).filter((s) => filter === 'all' || s.provider === filter);

  const scopeLabel = (scope: 'global' | 'workspace' | 'system') =>
    scope === 'workspace' ? t('scopeWorkspace') : scope === 'system' ? t('scopeSystem') : t('scopeGlobal');

  return (
    <div className="space-y-6">
      {/* Native inheritance explanation + filter bar */}
      <div className="space-y-3">
        <p className="text-[12px] leading-relaxed text-[var(--muted-foreground)]">
          {t('extensionsNativeNote')}
        </p>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-md bg-[var(--foreground)]/[0.045] p-0.5 shadow-[inset_0_0_0_1px_var(--border)]">
            <button
              type="button"
              onClick={() => setFilter('all')}
              className={cn(
                'h-6 rounded px-2.5 text-[11.5px] font-medium transition-colors',
                filter === 'all'
                  ? 'bg-[var(--card)] text-[var(--foreground)] shadow-xs'
                  : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
              )}
            >
              {t('extensionsAll')}
            </button>
            {PROVIDER_ORDER.filter(
              (id) =>
                ['antigravity', 'claude', 'codex', 'cursor', 'opencode'].includes(id) ||
                (data?.mcpServers.some((m) => m.provider === id) ?? false) ||
                (data?.skills.some((s) => s.provider === id) ?? false),
            ).map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => setFilter(id)}
                className={cn(
                  'inline-flex h-6 items-center gap-1.5 rounded px-2 text-[11.5px] font-medium transition-colors',
                  filter === id
                    ? 'bg-[var(--card)] text-[var(--foreground)] shadow-xs'
                    : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
                )}
              >
                <ProviderIcon provider={id} size={12} tile={false} />
                <span>{PROVIDER_META[id].name}</span>
              </button>
            ))}
          </div>

          <Button variant="subtle" size="xs" disabled={loading} onClick={() => void load()}>
            {loading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
            <span>{t('refresh')}</span>
          </Button>
        </div>
      </div>

      {/* MCP Servers */}
      <SettingSection title={`${t('settingsSubMcpServers')} (${mcpList.length})`}>
        {loading && !data ? (
          <div className="py-6 text-center text-[12px] text-[var(--muted-foreground)]">{t('loading')}</div>
        ) : mcpList.length === 0 ? (
          <div className="rounded-xl bg-[var(--card)] px-4 py-6 text-center text-[12px] text-[var(--muted-foreground)] shadow-[var(--shadow-card)]">
            {t('extensionsNoMcp')}
          </div>
        ) : (
          <SettingGroup>
            {mcpList.map((m) => (
              <div key={m.id} className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="flex min-w-0 items-center gap-3">
                  <ProviderIcon provider={m.provider} size={16} tile={false} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Plug size={11} className="shrink-0 text-[var(--muted-foreground)]" />
                      <span className="truncate text-[13px] font-medium text-[var(--foreground)]">{m.name}</span>
                      <span
                        className={cn(
                          'h-1.5 w-1.5 shrink-0 rounded-full',
                          m.enabled ? 'bg-[var(--success)]' : 'bg-[var(--muted-foreground)]/40',
                        )}
                      />
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--muted-foreground)]" title={m.sourcePath}>
                      {m.detail}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="rounded bg-[var(--foreground)]/[0.05] px-1.5 py-0.5 font-mono text-[10.5px] uppercase text-[var(--muted-foreground)]">
                    {m.transport}
                  </span>
                  <span className="rounded bg-[var(--foreground)]/[0.05] px-1.5 py-0.5 text-[10.5px] text-[var(--muted-foreground)]">
                    {scopeLabel(m.scope)}
                  </span>
                </div>
              </div>
            ))}
          </SettingGroup>
        )}
      </SettingSection>

      {/* Skills */}
      <SettingSection title={`${t('settingsSubSkills')} (${skillList.length})`}>
        {loading && !data ? (
          <div className="py-6 text-center text-[12px] text-[var(--muted-foreground)]">{t('loading')}</div>
        ) : skillList.length === 0 ? (
          <div className="rounded-xl bg-[var(--card)] px-4 py-6 text-center text-[12px] text-[var(--muted-foreground)] shadow-[var(--shadow-card)]">
            {t('extensionsNoSkills')}
          </div>
        ) : (
          <SettingGroup>
            {skillList.map((s) => (
              <div key={s.id} className="flex items-start justify-between gap-4 px-4 py-3">
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 shrink-0">
                    <ProviderIcon provider={s.provider} size={15} tile={false} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <Sparkles size={11} className="shrink-0 text-[var(--muted-foreground)]" />
                      <span className="truncate text-[13px] font-medium text-[var(--foreground)]">{s.name}</span>
                    </div>
                    {s.description && (
                      <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-relaxed text-[var(--muted-foreground)]">
                        {s.description}
                      </div>
                    )}
                    <div className="mt-1 truncate font-mono text-[10.5px] text-[var(--muted-foreground)]/75">
                      {s.sourcePath}
                    </div>
                  </div>
                </div>

                <span className="shrink-0 rounded bg-[var(--foreground)]/[0.05] px-1.5 py-0.5 text-[10.5px] text-[var(--muted-foreground)]">
                  {scopeLabel(s.scope)}
                </span>
              </div>
            ))}
          </SettingGroup>
        )}
      </SettingSection>
    </div>
  );
}
