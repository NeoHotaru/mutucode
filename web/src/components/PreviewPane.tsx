import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  Home,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
  RotateCw,
  Server,
  Smartphone,
  Sparkles,
  Tablet,
} from 'lucide-react';
import type {
  BrowserViewportMode,
  CanvasDocument,
  CanvasNodeData,
  PreviewPortInfo,
  PreviewProbeResult,
} from '../../../shared/types';
import { api } from '../api';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { useSettings } from '../settings';

interface Props {
  canvas: CanvasDocument;
  node: CanvasNodeData | null;
  expanded: boolean;
  onToggleExpand: () => void;
}

function normalizeUrl(raw: string): string {
  const v = raw.trim();
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/i.test(v)) {
    return `http://${v}`;
  }
  if (/^:\d+/.test(v)) {
    return `http://127.0.0.1${v}`;
  }
  return `https://${v}`;
}

export function PreviewPane({ canvas, node, expanded, onToggleExpand }: Props) {
  const { t } = useI18n();
  const { settings } = useSettings();

  const [history, setHistory] = useState<string[]>(() =>
    settings.browserDefaultUrl ? [normalizeUrl(settings.browserDefaultUrl)] : [],
  );
  const [histIdx, setHistIdx] = useState<number>(() => (settings.browserDefaultUrl ? 0 : -1));
  const currentUrl = histIdx >= 0 ? history[histIdx] ?? '' : '';

  const [urlInput, setUrlInput] = useState(currentUrl);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [viewport, setViewport] = useState<BrowserViewportMode>(settings.browserDefaultViewport || 'desktop');
  const [ports, setPorts] = useState<PreviewPortInfo[]>([]);
  const [portsLoading, setPortsLoading] = useState(false);
  const [probe, setProbe] = useState<PreviewProbeResult | null>(null);

  useEffect(() => {
    setUrlInput(currentUrl);
  }, [currentUrl]);

  useEffect(() => {
    setViewport(settings.browserDefaultViewport || 'desktop');
  }, [settings.browserDefaultViewport]);

  const scanPorts = useCallback(async () => {
    setPortsLoading(true);
    try {
      const r = await api.previewPorts();
      setPorts(r.ports);
    } catch {
      setPorts([]);
    } finally {
      setPortsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (settings.browserAutoDetectPorts) {
      void scanPorts();
    }
  }, [settings.browserAutoDetectPorts, scanPorts]);

  // Extract localhost / 127.0.0.1 URLs mentioned in agent messages or tool activity logs
  const detectedAgentUrls = useMemo(() => {
    const found = new Set<string>();
    const re = /https?:\/\/(?:localhost|127\.0\.0\.1):\d{2,5}(?:\/[^\s"'`<>)\]]*)?/gi;
    const targets = node ? [node] : canvas.nodes;
    for (const n of targets) {
      for (const m of n.messages) {
        for (const match of m.content.match(re) ?? []) found.add(match.replace(/[.,;]+$/, ''));
        for (const a of m.activities ?? []) {
          for (const match of (a.detail ?? '').match(re) ?? []) found.add(match.replace(/[.,;]+$/, ''));
        }
      }
    }
    return [...found].slice(0, 8);
  }, [canvas.nodes, node]);

  const navigate = useCallback(
    (raw: string) => {
      const target = normalizeUrl(raw);
      if (!target) {
        setHistIdx(-1);
        setProbe(null);
        return;
      }
      setHistory((prev) => {
        const sliced = prev.slice(0, histIdx + 1);
        if (sliced[sliced.length - 1] === target) return sliced;
        return [...sliced, target];
      });
      setHistIdx((prev) => {
        const nextLen = prev + 1;
        return history[prev] === target ? prev : nextLen;
      });
      setReloadNonce((n) => n + 1);
    },
    [histIdx, history],
  );

  const isSelfOrigin = useMemo(() => {
    if (!currentUrl) return true;
    try {
      const parsed = new URL(currentUrl);
      if (parsed.origin === window.location.origin) return true;
      const selfPort = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
      const targetPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) && targetPort === selfPort;
    } catch {
      return true;
    }
  }, [currentUrl]);

  // Probe local development servers; the browser loads external pages directly.
  useEffect(() => {
    setProbe(null);
    if (!currentUrl) return;
    try {
      if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(currentUrl).hostname)) return;
    } catch { return; }
    let cancelled = false;
    void api
      .previewProbe(currentUrl)
      .then((res) => {
        if (!cancelled) setProbe(res);
      })
      .catch(() => {
        if (!cancelled) setProbe(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentUrl, reloadNonce]);

  const canBack = histIdx > 0;
  const canForward = histIdx >= 0 && histIdx < history.length - 1;

  const frameWidth =
    viewport === 'mobile' ? 390 : viewport === 'tablet' ? 768 : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--background)]">
      {/* Browser Navigation Chrome */}
      <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border)] bg-[var(--sidebar)] px-2 py-1.5">
        <button
          type="button"
          disabled={!canBack}
          onClick={() => canBack && setHistIdx((i) => i - 1)}
          title={t('previewBack')}
          className="grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)] disabled:opacity-35"
        >
          <ArrowLeft size={12} />
        </button>
        <button
          type="button"
          disabled={!canForward}
          onClick={() => canForward && setHistIdx((i) => i + 1)}
          title={t('previewForward')}
          className="grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)] disabled:opacity-35"
        >
          <ArrowRight size={12} />
        </button>
        <button
          type="button"
          disabled={!currentUrl}
          onClick={() => setReloadNonce((n) => n + 1)}
          title={t('previewReload')}
          className="grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)] disabled:opacity-35"
        >
          <RotateCw size={11} />
        </button>
        <button
          type="button"
          onClick={() => {
            setHistIdx(-1);
            setUrlInput('');
            setProbe(null);
            if (settings.browserAutoDetectPorts) void scanPorts();
          }}
          title={t('previewHome')}
          className="grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
        >
          <Home size={11} />
        </button>

        {/* Editable Address Bar */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigate(urlInput);
          }}
          className="flex min-w-0 flex-1 items-center"
        >
          <input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder={t('previewUrlPlaceholder')}
            spellCheck={false}
            className="h-6 w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-2 font-mono text-[11px] text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] outline-none focus:border-[var(--ring-accent)]"
          />
        </form>

        {/* Viewport Switcher */}
        <div className="hidden shrink-0 items-center rounded-md border border-[var(--border)] bg-[var(--background)] p-0.5 sm:inline-flex">
          <button
            type="button"
            onClick={() => setViewport('desktop')}
            title={t('previewViewportDesktop')}
            className={cn(
              'grid h-5 w-5 place-items-center rounded transition-colors',
              viewport === 'desktop'
                ? 'bg-[var(--accent)] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
            )}
          >
            <Monitor size={11} />
          </button>
          <button
            type="button"
            onClick={() => setViewport('tablet')}
            title={t('previewViewportTablet')}
            className={cn(
              'grid h-5 w-5 place-items-center rounded transition-colors',
              viewport === 'tablet'
                ? 'bg-[var(--accent)] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
            )}
          >
            <Tablet size={11} />
          </button>
          <button
            type="button"
            onClick={() => setViewport('mobile')}
            title={t('previewViewportMobile')}
            className={cn(
              'grid h-5 w-5 place-items-center rounded transition-colors',
              viewport === 'mobile'
                ? 'bg-[var(--accent)] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
            )}
          >
            <Smartphone size={11} />
          </button>
        </div>

        {/* Expand / Shrink Panel Width */}
        <button
          type="button"
          onClick={onToggleExpand}
          title={expanded ? t('previewShrink') : t('previewExpand')}
          className="grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
        >
          {expanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
        </button>

        {/* Open Externally */}
        {currentUrl && (
          <a
            href={currentUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={t('previewOpenExternal')}
            className="grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            <ExternalLink size={11} />
          </a>
        )}
      </div>

      {/* Main Browser Stage */}
      {!currentUrl ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6">
          <div className="mx-auto max-w-[440px] space-y-6">
            <div>
              <h3 className="text-[14px] font-semibold tracking-[-0.015em] text-[var(--foreground)]">
                {t('previewStartTitle')}
              </h3>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--muted-foreground)]">
                {t('previewStartDesc')}
              </p>
            </div>

            {/* Detected URLs in Current Agent Output */}
            {detectedAgentUrls.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--muted-foreground)]">
                  <Sparkles size={11} />
                  <span>{t('previewAgentUrls')}</span>
                </div>
                <div className="space-y-1">
                  {detectedAgentUrls.map((u) => (
                    <button
                      key={u}
                      type="button"
                      onClick={() => navigate(u)}
                      className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 text-left font-mono text-[11.5px] text-[var(--foreground)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--secondary)]"
                    >
                      <span className="truncate">{u}</span>
                      <ArrowRight size={12} className="shrink-0 text-[var(--muted-foreground)]" />
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Active Local Dev Ports */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--muted-foreground)]">
                  <Server size={11} />
                  <span>{t('previewActivePorts')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void scanPorts()}
                  title={t('refresh')}
                  className="grid h-5 w-5 place-items-center rounded text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                >
                  <RefreshCw size={11} className={cn(portsLoading && 'animate-spin')} />
                </button>
              </div>

              {ports.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--border)] px-3.5 py-4 text-center text-[11.5px] text-[var(--muted-foreground)]">
                  {t('previewNoPorts')}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-1.5">
                  {ports.map((p) => (
                    <button
                      key={p.port}
                      type="button"
                      onClick={() => navigate(p.url)}
                      className="flex h-9 items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] px-3 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--secondary)]"
                    >
                      <div className="flex items-center gap-2">
                        <span className="h-2 w-2 rounded-full bg-[var(--success)]" />
                        <span className="font-mono text-[12px] font-medium text-[var(--foreground)]">
                          {p.url}
                        </span>
                      </div>
                      <span className="font-mono text-[10.5px] text-[var(--muted-foreground)]">
                        :{p.port}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : probe && probe.reachable && !probe.embeddable ? (
        <div className="grid min-h-0 flex-1 place-items-center p-6">
          <div className="max-w-[360px] rounded-xl border border-[var(--border)] bg-[var(--card)] p-5 text-center">
            <AlertTriangle size={20} className="mx-auto mb-2.5 text-[var(--warning)]" />
            <div className="text-[13px] font-semibold text-[var(--foreground)]">
              {t('previewBlockedTitle')}
            </div>
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--muted-foreground)]">
              {t('previewBlockedDesc')}
            </p>
            <div className="mt-4 flex items-center justify-center gap-2">
              <a
                href={currentUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--primary)] px-3.5 text-[12px] font-medium text-[var(--primary-foreground)] transition-opacity hover:opacity-90"
              >
                <ExternalLink size={12} />
                <span>{t('previewOpenExternal')}</span>
              </a>
            </div>
          </div>
        </div>
      ) : (
        <div
          className={cn(
            'min-h-0 flex-1 overflow-auto',
            frameWidth ? 'flex justify-center bg-[var(--secondary)]/45 p-4' : 'flex',
          )}
        >
          <iframe
            key={`${currentUrl}#${reloadNonce}`}
            src={currentUrl}
            title="NodeMesh Preview Browser"
            style={frameWidth ? { width: frameWidth, maxWidth: '100%' } : undefined}
            className={cn(
              'h-full border-0 bg-white',
              frameWidth
                ? 'rounded-xl border border-[var(--border-strong)] shadow-xl'
                : 'w-full',
            )}
            sandbox={
              isSelfOrigin
                ? 'allow-scripts allow-forms allow-popups allow-modals allow-downloads'
                : 'allow-same-origin allow-scripts allow-forms allow-popups allow-modals allow-downloads'
            }
            referrerPolicy="no-referrer"
          />
        </div>
      )}
    </div>
  );
}
