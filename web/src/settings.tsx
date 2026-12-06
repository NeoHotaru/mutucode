import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { AppSettings } from '../../shared/types';
import { api } from './api';
import { applyFaviconForIcon } from './lib/appIcons';

export const FALLBACK_SETTINGS: AppSettings = {
  defaultWorkspaceDir: '',
  recentWorkspaces: [],
  autoNameCanvasFromDir: true,
  notificationsEnabled: true,
  browserNotifications: false,
  notificationSound: false,
  confirmDeleteRunning: true,
  confirmDeleteCanvas: true,
  confirmRevertFile: true,

  appIcon: 'noir',
  colorTheme: 'zinc',
  contrast: 100,
  fontSize: 13,
  chatWidth: 'comfortable',
  canvasBackground: 'dots',
  showMiniMap: true,
  cardPreviewLines: 2,
  edgeAnimation: true,

  sendShortcut: 'enter',
  autoFocusComposer: true,
  autoTitleNodes: true,
  thinkingDisplay: 'streaming',
  autoScrollOnStream: true,
  showTimestamps: true,
  codeWordWrap: false,
  activityFoldThreshold: 2,
  showUpstreamActivity: true,

  defaultProvider: 'claude',
  defaultModel: 'claude-sonnet-5-5',
  defaultEffort: 'high',
  defaultPermissionMode: 'workspace',
  defaultUseWorktree: false,
  customInstructions: '',

  defaultCouncilMode: 'debate',
  defaultCouncilRounds: 2,
  debateEarlyConsensus: true,
  autoCascadeDownstream: false,
  maxReworkRounds: 2,
  maxConcurrentNodes: 6,
  upstreamMaxChars: 12000,
  injectUpstreamGitStatus: true,
  nodeTimeoutMinutes: 0,

  preferredEditor: 'auto',
  worktreeBranchPrefix: 'nodemesh/',
  autoRefreshDiff: true,

  browserDefaultUrl: '',
  browserDefaultViewport: 'desktop',
  browserAutoDetectPorts: true,
};

interface SettingsContextValue {
  settings: AppSettings;
  loaded: boolean;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  resetSettings: () => Promise<AppSettings>;
  refreshSettings: () => Promise<void>;
}

const SettingsContext = createContext<SettingsContextValue | null>(null);

export function playNotificationChime(kind: 'done' | 'error' = 'done'): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    if (kind === 'done') {
      osc.frequency.setValueAtTime(587.33, now); // D5
      osc.frequency.setValueAtTime(880, now + 0.09); // A5
    } else {
      osc.frequency.setValueAtTime(340, now);
      osc.frequency.setValueAtTime(240, now + 0.11);
    }
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.3);
    setTimeout(() => void ctx.close().catch(() => {}), 400);
  } catch {
    /* ignore audio errors */
  }
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<AppSettings>(FALLBACK_SETTINGS);
  const [loaded, setLoaded] = useState(false);

  const refreshSettings = useCallback(async () => {
    try {
      const r = await api.getSettings();
      setSettings(r.settings);
    } catch {
      /* keep current/fallback settings */
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refreshSettings();
  }, [refreshSettings]);

  // Apply live visual & behavioral CSS attributes to <html>
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.palette = settings.colorTheme || 'zinc';
    root.dataset.codeWrap = settings.codeWordWrap ? '1' : '0';
    root.dataset.timestamps = settings.showTimestamps ? '1' : '0';
    root.dataset.edgeAnim = settings.edgeAnimation ? '1' : '0';

    const widthPx =
      settings.chatWidth === 'compact'
        ? '660px'
        : settings.chatWidth === 'wide'
        ? '980px'
        : settings.chatWidth === 'full'
        ? '100%'
        : '780px';
    root.style.setProperty('--chat-max-w', widthPx);
    root.style.setProperty('--ui-font-size', `${settings.fontSize || 13}px`);
    root.style.setProperty('--card-preview-lines', String(settings.cardPreviewLines || 2));

    const factor = Math.max(0.85, Math.min(1.25, (settings.contrast || 100) / 100));
    root.style.setProperty('--ui-contrast', String(factor));
    root.style.filter = factor === 1 ? '' : `contrast(${factor})`;
    applyFaviconForIcon(settings.appIcon || 'noir');
  }, [
    settings.appIcon,
    settings.colorTheme,
    settings.chatWidth,
    settings.fontSize,
    settings.cardPreviewLines,
    settings.contrast,
    settings.codeWordWrap,
    settings.showTimestamps,
    settings.edgeAnimation,
  ]);

  const updateSettings = useCallback(async (patch: Partial<AppSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
    const r = await api.updateSettings(patch);
    setSettings(r.settings);
    return r.settings;
  }, []);

  const resetSettings = useCallback(async () => {
    const r = await api.resetSettings();
    setSettings(r.settings);
    return r.settings;
  }, []);

  const value = useMemo<SettingsContextValue>(
    () => ({ settings, loaded, updateSettings, resetSettings, refreshSettings }),
    [settings, loaded, updateSettings, resetSettings, refreshSettings],
  );

  return createElement(SettingsContext.Provider, { value }, children);
}

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error('useSettings must be used inside <SettingsProvider>');
  return ctx;
}
