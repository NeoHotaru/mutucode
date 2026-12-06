import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ClipboardCopy,
  Download,
  ExternalLink,
  FlaskConical,
  Loader2,
  LogIn,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type { DetectedProvider, ProviderId, ProviderJobStatus } from '../../../../shared/types';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { cn } from '../../lib/cn';
import { PROVIDER_META, PROVIDER_ORDER, ProviderIcon } from '../ProviderIcon';
import { useToast } from '../Toast';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';

interface Props {
  providers: DetectedProvider[] | null;
  refreshing: boolean;
  onRefresh: () => void;
  onProvidersUpdated: (providers: DetectedProvider[]) => void;
}

function formatShortVersion(raw?: string): string | null {
  if (!raw) return null;
  const m = raw.match(/\d+\.\d+(?:\.\d+)?/);
  return m ? `v${m[0]}` : null;
}

export function ProvidersPane({ providers, refreshing, onRefresh, onProvidersUpdated }: Props) {
  const { t } = useI18n();
  const toast = useToast();

  const [addedIds, setAddedIds] = useState<ProviderId[]>([]);
  const [selectedId, setSelectedId] = useState<ProviderId>('antigravity');
  const [addOpen, setAddOpen] = useState(false);
  const [jobs, setJobs] = useState<Record<string, ProviderJobStatus>>({});
  const [authCode, setAuthCode] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [savingApi, setSavingApi] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const [smokeRunning, setSmokeRunning] = useState(false);
  const [smokeResult, setSmokeResult] = useState<Record<string, { ok: boolean; text: string; markdown: string }>>({});
  const prevJobStatusRef = useRef<Record<string, ProviderJobStatus['status']>>({});

  const providerMap = useMemo(() => new Map((providers ?? []).map((p) => [p.id, p])), [providers]);

  // Visible left-rail list: all installed providers + any provider user added via "+ Add provider"
  const visibleIds = useMemo(() => {
    const installed = PROVIDER_ORDER.filter((id) => providerMap.get(id)?.available);
    const extras = addedIds.filter((id) => !installed.includes(id));
    const list = [...installed, ...extras];
    return list.length > 0 ? list : (['antigravity', 'claude', 'codex', 'cursor', 'opencode'] as ProviderId[]);
  }, [providerMap, addedIds]);

  const unaddedIds = useMemo(
    () => PROVIDER_ORDER.filter((id) => !visibleIds.includes(id)),
    [visibleIds],
  );

  // Ensure selectedId is valid
  useEffect(() => {
    if (!visibleIds.includes(selectedId)) {
      setSelectedId(visibleIds[0] ?? 'antigravity');
    }
  }, [visibleIds, selectedId]);

  const hasRunningJob = useMemo(
    () => Object.values(jobs).some((j) => j.status === 'running'),
    [jobs],
  );

  // Load current job status on mount & poll while any install/login is running
  useEffect(() => {
    let active = true;
    const syncJobs = async () => {
      try {
        const r = await api.providerJobs();
        if (!active) return;
        const map: Record<string, ProviderJobStatus> = {};
        for (const j of r.jobs) {
          map[j.providerId] = j;
          const prev = prevJobStatusRef.current[j.providerId];
          if (prev === 'running' && j.status === 'done') {
            const name = providerMap.get(j.providerId)?.displayName ?? PROVIDER_META[j.providerId].name;
            toast.push('success', t('providerSetupDoneToast', { name }));
            const refreshed = await api.providers(true).catch(() => null);
            if (active && refreshed) onProvidersUpdated(refreshed.providers);
          }
          prevJobStatusRef.current[j.providerId] = j.status;
        }
        setJobs(map);
      } catch {
        /* ignore transient poll error */
      }
    };
    void syncJobs();
    if (!hasRunningJob) return () => { active = false; };
    const timer = setInterval(() => void syncJobs(), 1200);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [hasRunningJob, providerMap, toast, t, onProvidersUpdated]);

  // Auto-sync if backend added new providers since initial page load (e.g. after HMR / server restart)
  useEffect(() => {
    if (!providers || providers.length < PROVIDER_ORDER.length) {
      void api.providers(false).then((r) => onProvidersUpdated(r.providers)).catch(() => {});
    }
  }, [providers, onProvidersUpdated]);

  const selected: DetectedProvider = providerMap.get(selectedId) ?? {
    id: selectedId,
    displayName: PROVIDER_META[selectedId].name,
    command: PROVIDER_META[selectedId].command,
    protocol: selectedId === 'deepseek' ? 'api' : undefined,
    apiBaseUrl: selectedId === 'deepseek' ? 'https://api.deepseek.com' : undefined,
    available: false,
    defaultModel: '',
    models: [],
  };
  const isApiProvider = selected.protocol === 'api' || selected.id === 'deepseek';

  useEffect(() => {
    setApiKeyDraft('');
    setBaseUrlDraft(selected.apiBaseUrl ?? 'https://api.deepseek.com');
    setApiError(null);
  }, [selectedId, selected.apiBaseUrl]);

  const handleSaveApiConfig = async () => {
    if (savingApi) return;
    setSavingApi(true);
    setApiError(null);
    try {
      const r = await api.saveProviderApiConfig(selectedId, {
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        baseUrl: baseUrlDraft.trim() || undefined,
        test: true,
      });
      onProvidersUpdated(r.providers);
      setApiKeyDraft('');
      if (r.testResult?.ok) {
        toast.push('success', t('providerApiSavedOk', { n: r.testResult.modelCount ?? selected.models.length }));
      } else if (r.testResult?.error) {
        setApiError(r.testResult.error);
      } else {
        toast.push('success', t('saved'));
      }
    } catch (err) {
      setApiError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingApi(false);
    }
  };

  const handleClearApiKey = async () => {
    if (savingApi) return;
    setSavingApi(true);
    setApiError(null);
    try {
      const r = await api.saveProviderApiConfig(selectedId, { clearKey: true });
      onProvidersUpdated(r.providers);
      setApiKeyDraft('');
      toast.push('info', t('saved'));
    } catch (err) {
      setApiError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingApi(false);
    }
  };
  const selectedJob = jobs[selectedId];
  const isInstalling = selectedJob?.status === 'running' && (selectedJob.action === 'install' || selectedJob.action === 'update');
  const isLoggingIn = selectedJob?.status === 'running' && selectedJob.action === 'login';

  const handleInstall = async (update = false) => {
    try {
      const r = await api.installProvider(selectedId, update);
      prevJobStatusRef.current[selectedId] = r.job.status;
      setJobs((prev) => ({ ...prev, [selectedId]: r.job }));
    } catch (err) {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : String(err));
    }
  };

  const handleLogin = async () => {
    try {
      setAuthCode('');
      const r = await api.loginProvider(selectedId);
      prevJobStatusRef.current[selectedId] = r.job.status;
      setJobs((prev) => ({ ...prev, [selectedId]: r.job }));
      if (r.job.authUrl) {
        window.open(r.job.authUrl, '_blank', 'noopener,noreferrer');
      }
      if (r.job.status === 'done') {
        const refreshed = await api.providers(true).catch(() => null);
        if (refreshed) onProvidersUpdated(refreshed.providers);
        toast.push('success', t('providerSetupDoneToast', { name: selected.displayName }));
      }
    } catch (err) {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmitCode = async () => {
    const clean = authCode.trim();
    if (!clean || submittingCode) return;
    setSubmittingCode(true);
    try {
      const r = await api.submitProviderLoginInput(selectedId, clean);
      setAuthCode('');
      prevJobStatusRef.current[selectedId] = r.job.status;
      setJobs((prev) => ({ ...prev, [selectedId]: r.job }));
      if (r.job.status === 'done') {
        const refreshed = await api.providers(true).catch(() => null);
        if (refreshed) onProvidersUpdated(refreshed.providers);
        toast.push('success', t('providerSetupDoneToast', { name: selected.displayName }));
      }
    } catch (err) {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingCode(false);
    }
  };

  const handleCancelJob = async () => {
    try {
      await api.cancelProviderJob(selectedId);
      setAuthCode('');
      const r = await api.providerJobs();
      const map: Record<string, ProviderJobStatus> = {};
      for (const j of r.jobs) map[j.providerId] = j;
      setJobs(map);
    } catch {
      /* ignore */
    }
  };

  const handleSmokeTest = async (id: ProviderId) => {
    setSmokeRunning(true);
    try {
      const res = await api.smokeTestProvider(id);
      const text = res.ok
        ? `${res.output || 'OK'}${res.diagnostic ? ` · ${(res.diagnostic.durationMs / 1000).toFixed(1)}s` : ''}`
        : res.error || 'Failed';
      setSmokeResult((prev) => ({ ...prev, [id]: { ok: res.ok, text, markdown: res.markdown } }));
      if (res.ok) toast.push('success', `${selected.displayName}: OK`);
      else toast.push('error', `${selected.displayName}`, text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSmokeResult((prev) => ({ ...prev, [id]: { ok: false, text: msg, markdown: '' } }));
      toast.push('error', t('requestFailed'), msg);
    } finally {
      setSmokeRunning(false);
    }
  };

  const handleCopyDiagnostic = async (id: ProviderId) => {
    try {
      const cached = smokeResult[id]?.markdown;
      const md = cached || (await api.providerDiagnostics(id)).markdown;
      if (!md) {
        toast.push('info', t('noDiagnosticYet'));
        return;
      }
      await navigator.clipboard.writeText(md);
      toast.push('success', t('diagnosticCopiedToast'));
    } catch (err) {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : String(err));
    }
  };

  const statusText = (p: DetectedProvider | undefined, job: ProviderJobStatus | undefined, idForStatus?: ProviderId) => {
    if (job?.status === 'running') {
      return job.action === 'login'
        ? t('providerSigningInBtn')
        : job.action === 'update'
        ? t('providerUpdatingBtn')
        : t('providerInstallingBtn');
    }
    if (!p?.available) return p?.protocol === 'api' || (p?.id ?? idForStatus) === 'deepseek' ? t('providerApiNotSet') : t('notInstalled');
    if (p.authStatus === 'authenticated') {
      return p.authAccount ? `${t('providerAuthSignedIn')} · ${p.authAccount}` : t('providerAuthSignedIn');
    }
    if (p.authStatus === 'unauthenticated') return t('providerAuthNeeded');
    return t('providerAuthUnknown');
  };

  const statusDotCls = (p: DetectedProvider | undefined, job: ProviderJobStatus | undefined) => {
    if (job?.status === 'running') return 'bg-[var(--ring-accent)] animate-pulse';
    if (!p?.available) return 'bg-[var(--muted-foreground)]/35';
    if (p.authStatus === 'unauthenticated') return 'bg-[var(--warning)]';
    return 'bg-[var(--success)]';
  };

  return (
    <div className="space-y-4">
      {/* Top Action Strip */}
      <div className="flex items-center justify-between gap-2">
        <div className="text-[13px] font-medium text-[var(--foreground)]">
          {t('settingsSecProviders')}
          <span className="ml-2 font-mono text-[11px] font-normal text-[var(--muted-foreground)]">
            {visibleIds.filter((id) => providerMap.get(id)?.available).length}/{PROVIDER_ORDER.length}
          </span>
        </div>
        <Button variant="subtle" size="xs" disabled={refreshing} onClick={onRefresh}>
          {refreshing ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
          <span>{t('refresh')}</span>
        </Button>
      </div>

      {/* Master-Detail 2-Column Layout (T3 Code inspired) */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[224px_1fr]">
        {/* Left Rail: Active / Added Providers + Add Provider */}
        <div className="flex flex-col gap-1">
          {visibleIds.map((id) => {
            const p = providerMap.get(id);
            const job = jobs[id];
            const active = selectedId === id;
            const ok = Boolean(p?.available);
            return (
              <button
                key={id}
                type="button"
                onClick={() => setSelectedId(id)}
                className={cn(
                  'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                  active
                    ? 'bg-[var(--card)] shadow-[inset_0_0_0_1px_var(--border-strong)]'
                    : 'hover:bg-[var(--foreground)]/[0.04]',
                )}
              >
                <div className="mt-0.5 shrink-0">
                  <ProviderIcon provider={id} size={17} tile={false} dim={!ok} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-medium text-[var(--foreground)]">
                      {p?.displayName ?? PROVIDER_META[id].name}
                    </span>
                    {ok && formatShortVersion(p?.version) && (
                      <span className="shrink-0 font-mono text-[10px] text-[var(--muted-foreground)]">
                        {formatShortVersion(p?.version)}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--muted-foreground)]">
                    <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', statusDotCls(p, job))} />
                    <span className="truncate">{statusText(p, job, id)}</span>
                  </div>
                </div>
              </button>
            );
          })}

          {unaddedIds.length > 0 && (
            <Popover open={addOpen} onOpenChange={setAddOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="mt-1 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-[12px] font-medium text-[var(--muted-foreground)] transition-colors hover:bg-[var(--foreground)]/[0.045] hover:text-[var(--foreground)]"
                >
                  <Plus size={13} />
                  <span>{t('providerAddBtn')}</span>
                  <span className="ml-auto font-mono text-[10.5px] opacity-65">+{unaddedIds.length}</span>
                </button>
              </PopoverTrigger>
              <PopoverContent side="bottom" align="start" sideOffset={6} className="w-[240px] p-1.5">
                <div className="max-h-[280px] space-y-0.5 overflow-y-auto">
                  {unaddedIds.map((id) => {
                    const p = providerMap.get(id);
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          setAddedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
                          setSelectedId(id);
                          setAddOpen(false);
                        }}
                        className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--secondary)]"
                      >
                        <ProviderIcon provider={id} size={15} tile={false} />
                        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--foreground)]">
                          {p?.displayName ?? PROVIDER_META[id].name}
                        </span>
                        {(p?.protocol === 'acp' || p?.protocol === 'api') && (
                          <span className="rounded bg-[var(--foreground)]/[0.06] px-1 py-0.5 font-mono text-[9px] uppercase text-[var(--muted-foreground)]">
                            {p.protocol}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </PopoverContent>
            </Popover>
          )}
        </div>

        {/* Right Detail Panel */}
        <div className="min-w-0 overflow-hidden rounded-xl bg-[var(--card)] p-5 shadow-[var(--shadow-card)] ring-1 ring-[var(--border)]">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <ProviderIcon provider={selected.id} size={22} tile={false} dim={!selected.available} />
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[14.5px] font-semibold text-[var(--foreground)]">{selected.displayName}</h3>
                  {(selected.protocol === 'acp' || selected.protocol === 'api') && (
                    <span className="rounded bg-[var(--foreground)]/[0.06] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--muted-foreground)]">
                      {selected.protocol}
                    </span>
                  )}
                  {selected.supportTier === 'experimental' && (
                    <span
                      title={t('providerTierExperimentalTip')}
                      className="rounded bg-[var(--warning)]/12 px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning)]"
                    >
                      {t('providerTierExperimental')}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-[var(--muted-foreground)]">
                  <span className={cn('h-1.5 w-1.5 rounded-full', statusDotCls(selected, selectedJob))} />
                  <span>{statusText(selected, selectedJob)}</span>
                </div>
              </div>
            </div>
            {selected.available && selected.version && (
              <span className="font-mono text-[11px] text-[var(--muted-foreground)]">{selected.version}</span>
            )}
          </div>

          <div className="my-4 h-px bg-[var(--border)]" />

          {isApiProvider ? (
            <div className="space-y-3.5 py-1">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12.5px] font-medium text-[var(--foreground)]">
                    {t('providerApiKeyHeading')}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {selected.apiKeySource === 'env' && (
                      <span className="rounded bg-[var(--foreground)]/[0.06] px-1.5 py-0.5 text-[10.5px] text-[var(--muted-foreground)]">
                        {t('providerApiEnvBadge')}
                      </span>
                    )}
                    {selected.apiKeyMasked && (
                      <span className="rounded bg-[var(--success)]/12 px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--success)]">
                        {selected.apiKeyMasked}
                      </span>
                    )}
                  </div>
                </div>
                <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--muted-foreground)]">
                  {t('providerApiKeyDesc')}
                </p>
              </div>

              <div className="space-y-2.5">
                <input
                  type="password"
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleSaveApiConfig();
                    }
                  }}
                  placeholder={t('providerApiKeyPlaceholder')}
                  spellCheck={false}
                  autoComplete="off"
                  className="h-8 w-full rounded-md bg-[var(--background)] px-2.5 font-mono text-[12px] text-[var(--foreground)] placeholder:font-sans placeholder:text-[var(--muted-foreground)] shadow-[inset_0_0_0_1px_var(--border-strong)] outline-none focus:shadow-[inset_0_0_0_1.5px_var(--ring-accent)]"
                />

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--muted-foreground)]">
                    {t('providerApiBaseUrl')}
                  </label>
                  <input
                    type="url"
                    value={baseUrlDraft}
                    onChange={(e) => setBaseUrlDraft(e.target.value)}
                    placeholder="https://api.deepseek.com"
                    spellCheck={false}
                    className="h-8 w-full rounded-md bg-[var(--background)] px-2.5 font-mono text-[12px] text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] shadow-[inset_0_0_0_1px_var(--border)] outline-none focus:shadow-[inset_0_0_0_1.5px_var(--ring-accent)]"
                  />
                </div>
              </div>

              {apiError && (
                <div className="rounded-md bg-[var(--destructive)]/10 px-2.5 py-1.5 text-[11.5px] text-[var(--destructive)]">
                  {apiError}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <div className="flex items-center gap-1.5">
                  {selected.apiKeySource === 'file' && (
                    <Button variant="ghost" size="sm" disabled={savingApi} onClick={() => void handleClearApiKey()}>
                      <span>{t('providerApiClearKey')}</span>
                    </Button>
                  )}
                  <Button
                    variant="subtle"
                    size="sm"
                    disabled={savingApi || refreshing}
                    onClick={onRefresh}
                    title={t('providerApiHarnessHint')}
                  >
                    <RefreshCw size={11.5} className={cn(refreshing && 'animate-spin')} />
                    <span>{t('providerApiDetectEnvBtn')}</span>
                  </Button>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={savingApi || (!apiKeyDraft.trim() && !selected.available)}
                  onClick={() => void handleSaveApiConfig()}
                >
                  {savingApi && <Loader2 size={12} className="animate-spin" />}
                  <span>{t('providerApiSaveAndTest')}</span>
                </Button>
              </div>
            </div>
          ) : (
            <>
              {/* Runtime Setup Row (1-Click Install / Update) */}
              <div className="flex flex-wrap items-center justify-between gap-3 py-1.5">
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium text-[var(--foreground)]">{t('providerRuntimeHeading')}</div>
              <div className="mt-0.5 text-[11.5px] text-[var(--muted-foreground)]">
                {selected.available
                  ? selected.binaryPath || t('providerRuntimeReadyDesc')
                  : t('providerRuntimeInstallDesc', { name: selected.displayName })}
              </div>
            </div>
            <div className="shrink-0">
              {selected.available ? (
                <Button
                  variant="subtle"
                  size="sm"
                  disabled={isInstalling || isLoggingIn}
                  onClick={() => void handleInstall(true)}
                >
                  {isInstalling ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                  <span>{isInstalling ? t('providerUpdatingBtn') : t('providerUpdateBtn')}</span>
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={isInstalling}
                  onClick={() => void handleInstall(false)}
                >
                  {isInstalling ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                  <span>
                    {isInstalling
                      ? t('providerInstallingBtn')
                      : t('providerInstallBtn', { name: selected.displayName })}
                  </span>
                </Button>
              )}
            </div>
          </div>

          {/* Account Sign-In Row (1-Click Browser OAuth) */}
          {selected.available && (
            <>
              <div className="my-3 h-px bg-[var(--border)]/70" />
              <div className="flex flex-wrap items-center justify-between gap-3 py-1.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--foreground)]">
                    <span>{t('providerAccountHeading')}</span>
                    {selected.authStatus === 'authenticated' && (
                      <CheckCircle2 size={13} className="text-[var(--success)]" />
                    )}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--muted-foreground)]">
                    {selected.authStatus === 'authenticated'
                      ? t('providerAccountSignedInDesc')
                      : t('providerAccountNeededDesc')}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {isLoggingIn && (
                    <Button variant="ghost" size="sm" onClick={() => void handleCancelJob()}>
                      <span>{t('providerCancelJobBtn')}</span>
                    </Button>
                  )}
                  <Button
                    variant={selected.authStatus === 'unauthenticated' ? 'primary' : 'subtle'}
                    size="sm"
                    disabled={isInstalling || isLoggingIn}
                    onClick={() => void handleLogin()}
                  >
                    {isLoggingIn ? <Loader2 size={12} className="animate-spin" /> : <LogIn size={12} />}
                    <span>
                      {isLoggingIn
                        ? t('providerSigningInBtn')
                        : selected.authStatus === 'authenticated'
                        ? t('providerSwitchAccountBtn')
                        : t('providerSignInBtn')}
                    </span>
                  </Button>
                </div>
              </div>

              {isLoggingIn && (
                <div className="mt-2.5 space-y-2 rounded-lg bg-[var(--foreground)]/[0.035] p-3 ring-1 ring-[var(--border)]">
                  {selectedJob?.deviceCode && (
                    <div className="flex items-center justify-between gap-2 rounded-md bg-[var(--background)] px-2.5 py-1.5 text-[11.5px] shadow-[inset_0_0_0_1px_var(--border)]">
                      <span className="font-mono text-[13px] font-semibold tracking-wider text-[var(--foreground)]">
                        {selectedJob.deviceCode}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(selectedJob.deviceCode!);
                          toast.push('success', t('deliverablesCopied'));
                        }}
                        className="text-[11px] font-medium text-[var(--ring-accent)] hover:underline"
                      >
                        Copy
                      </button>
                    </div>
                  )}

                  {selectedJob?.authUrl && (
                    <div className="flex min-w-0 items-center justify-between gap-2 text-[11.5px]">
                      <span className="min-w-0 flex-1 truncate font-mono text-[var(--muted-foreground)]">
                        {selectedJob.authUrl}
                      </span>
                      <a
                        href={selectedJob.authUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--ring-accent)] hover:underline"
                      >
                        <ExternalLink size={11.5} />
                        <span>{t('providerOpenAuthUrl')}</span>
                      </a>
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    <input
                      value={authCode}
                      autoFocus={Boolean(selectedJob?.needsInput)}
                      disabled={submittingCode}
                      onChange={(e) => setAuthCode(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleSubmitCode();
                        }
                      }}
                      placeholder={t('providerAuthCodePlaceholder')}
                      spellCheck={false}
                      className="h-8 min-w-0 flex-1 rounded-md bg-[var(--background)] px-2.5 font-mono text-[12px] text-[var(--foreground)] placeholder:font-sans placeholder:text-[var(--muted-foreground)] shadow-[inset_0_0_0_1px_var(--border-strong)] outline-none focus:shadow-[inset_0_0_0_1.5px_var(--ring-accent)]"
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!authCode.trim() || submittingCode}
                      onClick={() => void handleSubmitCode()}
                    >
                      {submittingCode && <Loader2 size={12} className="animate-spin" />}
                      <span>{t('providerSubmitCodeBtn')}</span>
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}

          {/* Live Setup / Login Log Output (only while running or on error) */}
          {selectedJob && (selectedJob.status === 'running' || selectedJob.status === 'error') && (selectedJob.error || selectedJob.log) && (
            <div className="mt-3 rounded-lg bg-[var(--background)] p-2.5 shadow-[inset_0_0_0_1px_var(--border)]">
              {selectedJob.error && (
                <div className="mb-1.5 text-[11.5px] font-medium text-[var(--destructive)]">{selectedJob.error}</div>
              )}
              {selectedJob.log && (
                <pre className="max-h-[120px] overflow-y-auto whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-[var(--muted-foreground)]">
                  {selectedJob.log.trim()}
                </pre>
              )}
            </div>
          )}
            </>
          )}

          {/* Detected Models Grid */}
          {selected.models.length > 0 && (
            <>
              <div className="my-4 h-px bg-[var(--border)]" />
              <div>
                <div className="mb-2 flex items-center justify-between text-[11.5px] font-medium text-[var(--muted-foreground)]">
                  <span>{t('providerModelsHeading')}</span>
                  <span className="font-mono text-[10.5px] tabular-nums">{selected.models.length}</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {selected.models.map((m) => (
                    <span
                      key={m.id}
                      title={m.id}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[var(--background)] px-2 py-1 text-[11.5px] text-[var(--foreground)] shadow-[inset_0_0_0_1px_var(--border)]"
                    >
                      <span>{m.label}</span>
                      {m.efforts && m.efforts.length > 0 && (
                        <span className="font-mono text-[10px] text-[var(--muted-foreground)]">
                          {m.efforts.join('/')}
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* One-click Smoke Test & Sanitized Diagnostic Report */}
          {selected.available && (
            <>
              <div className="my-4 h-px bg-[var(--border)]" />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1 text-[11.5px]">
                  {smokeResult[selected.id] ? (
                    <span
                      className={cn(
                        'font-mono',
                        smokeResult[selected.id].ok ? 'text-[var(--success)]' : 'text-[var(--destructive)]',
                      )}
                    >
                      {smokeResult[selected.id].ok ? '✓ ' : '✗ '}
                      {smokeResult[selected.id].text}
                    </span>
                  ) : (
                    <span className="text-[var(--muted-foreground)]">
                      {selected.supportTier === 'experimental'
                        ? t('providerTierExperimentalTip')
                        : t('providerAccountSignedInDesc')}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void handleCopyDiagnostic(selected.id)}
                  >
                    <ClipboardCopy size={11} />
                    <span>{t('copyDiagnosticBtn')}</span>
                  </Button>
                  <Button
                    variant="subtle"
                    size="xs"
                    disabled={smokeRunning}
                    onClick={() => void handleSmokeTest(selected.id)}
                  >
                    {smokeRunning ? <Loader2 size={11} className="animate-spin" /> : <FlaskConical size={11} />}
                    <span>{smokeRunning ? t('providerSmokeTestingBtn') : t('providerSmokeTestBtn')}</span>
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
