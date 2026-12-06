import { useState } from 'react';
import { ChevronUp, FolderOpen, Monitor, Moon, RefreshCw, Settings, Sun } from 'lucide-react';
import type { CanvasDocument, DetectedProvider } from '../../../shared/types';
import type { WsStatus } from '../api';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { useTheme } from '../theme';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { PROVIDER_META, PROVIDER_ORDER, ProviderIcon } from './ProviderIcon';

interface Props {
  activeCanvas: CanvasDocument | null;
  providers: DetectedProvider[] | null;
  providersLoading: boolean;
  wsStatus: WsStatus;
  onOpenWorkspacePicker: () => void;
  onOpenSettings: () => void;
  onRefreshProviders: () => void;
}

export function StatusBar({
  activeCanvas,
  providers,
  providersLoading,
  wsStatus,
  onOpenWorkspacePicker,
  onOpenSettings,
  onRefreshProviders,
}: Props) {
  const { t } = useI18n();
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const [cliOpen, setCliOpen] = useState(false);

  const rawRows = PROVIDER_ORDER.map((id) => ({
    id,
    p: providers?.find((x) => x.id === id) ?? null,
  }));
  const providerRows = [...rawRows.filter((r) => r.p?.available), ...rawRows.filter((r) => !r.p?.available)];
  const availableCount = providerRows.filter((r) => r.p?.available).length;
  const runningCount = activeCanvas ? activeCanvas.nodes.filter((n) => n.status === 'running').length : 0;

  return (
    <footer className="flex h-[26px] shrink-0 items-center justify-between border-t border-[var(--border)] bg-[var(--sidebar)] px-2.5 text-[11px] text-[var(--muted-foreground)] select-none">
      {/* Left: Connection, Local CLIs, Workspace Path */}
      <div className="flex min-w-0 items-center gap-1">
        <Popover open={cliOpen} onOpenChange={setCliOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={cn(
                'inline-flex h-5 items-center gap-1.5 rounded px-1.5 transition-colors',
                cliOpen
                  ? 'bg-[var(--accent)] text-[var(--foreground)]'
                  : 'hover:bg-[var(--secondary)] hover:text-[var(--foreground)]',
              )}
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  wsStatus === 'open'
                    ? 'bg-[var(--success)]'
                    : wsStatus === 'connecting'
                    ? 'bg-[var(--warning)] animate-pulse'
                    : 'bg-[var(--destructive)]',
                )}
              />
              <span>
                {providers === null
                  ? t('detecting')
                  : t('cliSummary', { ok: availableCount, total: providerRows.length })}
              </span>
              <ChevronUp
                size={11}
                className={cn('opacity-60 transition-transform', cliOpen && 'rotate-180')}
              />
            </button>
          </PopoverTrigger>

          <PopoverContent side="top" align="start" sideOffset={6} className="w-[244px] rounded-lg p-1.5">
            <div className="mb-1 flex items-center justify-between px-1.5 py-0.5">
              <span className="text-[11px] font-medium text-[var(--muted-foreground)]">{t('localClis')}</span>
              <button
                type="button"
                onClick={onRefreshProviders}
                title={t('refresh')}
                className="grid h-5 w-5 place-items-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
              >
                <RefreshCw size={11} className={cn(providersLoading && 'animate-spin')} />
              </button>
            </div>
            <div className="max-h-[320px] space-y-0.5 overflow-y-auto">
              {providerRows.map(({ id, p }) => {
                const ok = !!p?.available;
                return (
                  <div
                    key={id}
                    title={p?.binaryPath ?? p?.command ?? PROVIDER_META[id].command}
                    className={cn('flex items-center gap-2 rounded-md px-1.5 py-1', !ok && 'opacity-45')}
                  >
                    <ProviderIcon provider={id} size={15} tile={false} dim={!ok} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12px] font-medium text-[var(--foreground)]">
                        {p?.displayName ?? PROVIDER_META[id].name}
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--muted-foreground)]">
                        {providers === null ? t('detecting') : ok ? p?.version ?? p?.command : t('notInstalled')}
                      </div>
                    </div>
                    <span
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        ok ? 'bg-[var(--success)]' : 'bg-[var(--muted-foreground)]/40',
                      )}
                    />
                  </div>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>

        {activeCanvas && (
          <>
            <span className="h-3 w-px bg-[var(--border)]" />
            <button
              type="button"
              onClick={onOpenWorkspacePicker}
              title={`${activeCanvas.workspaceDir} · ${t('pickerPathHint')}`}
              className="inline-flex h-5 max-w-[340px] items-center gap-1.5 rounded px-1.5 font-mono transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
            >
              <FolderOpen size={11} className="shrink-0" />
              <span className="truncate">{activeCanvas.workspaceDir}</span>
            </button>
          </>
        )}
      </div>

      {/* Right: Live Count, Theme, Settings */}
      <div className="flex shrink-0 items-center gap-2 tabular-nums">
        {activeCanvas && activeCanvas.nodes.length > 0 && (
          <>
            <span className="hidden items-center gap-1.5 sm:inline-flex">
              <span>{t('nodesCount', { n: activeCanvas.nodes.length })}</span>
              {runningCount > 0 && (
                <span className="inline-flex items-center gap-1 text-[var(--success)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)] animate-pulse" />
                  {t('runningCount', { n: runningCount })}
                </span>
              )}
            </span>
            <span className="hidden h-3 w-px bg-[var(--border)] sm:inline-block" />
          </>
        )}

        <div className="inline-flex items-center gap-0.5" role="group" aria-label="Theme">
          <button
            type="button"
            onClick={() => setThemeMode('dark')}
            title={t('themeDark')}
            className={cn(
              'grid h-5 w-5 place-items-center rounded transition-colors',
              themeMode === 'dark'
                ? 'bg-[var(--accent)] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
            )}
          >
            <Moon size={11} />
          </button>
          <button
            type="button"
            onClick={() => setThemeMode('light')}
            title={t('themeLight')}
            className={cn(
              'grid h-5 w-5 place-items-center rounded transition-colors',
              themeMode === 'light'
                ? 'bg-[var(--accent)] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
            )}
          >
            <Sun size={11} />
          </button>
          <button
            type="button"
            onClick={() => setThemeMode('system')}
            title={t('themeSystem')}
            className={cn(
              'grid h-5 w-5 place-items-center rounded transition-colors',
              themeMode === 'system'
                ? 'bg-[var(--accent)] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
            )}
          >
            <Monitor size={11} />
          </button>
        </div>

        <span className="h-3 w-px bg-[var(--border)]" />

        <button
          type="button"
          onClick={onOpenSettings}
          title={`${t('settings')} (Ctrl+,)`}
          className="grid h-5 w-5 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
        >
          <Settings size={11} />
        </button>
      </div>
    </footer>
  );
}
