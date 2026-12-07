import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowLeft,
  Bot,
  Code2,
  Copy,
  Cpu,
  FolderOpen,
  GitFork,
  Globe,
  Keyboard,
  Loader2,
  MessageSquare,
  Palette,
  Plug,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  Volume2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  BrowserViewportMode,
  ChatWidthMode,
  ConsensusVoteThreshold,
  CouncilMode,
  DetectedProvider,
  PermissionMode,
  PreferredEditor,
  UpstreamContextMode,
} from '../../../shared/types';
import { api } from '../api';
import { LANGS, useI18n } from '../i18n';
import type { Lang } from '../i18n';
import { APP_ICON_OPTIONS } from '../lib/appIcons';
import { cn } from '../lib/cn';
import { playNotificationChime, useSettings } from '../settings';
import { useTheme } from '../theme';
import { ModelPickerPopover } from './ModelPickerPopover';
import {
  AppIconCard,
  CanvasGridCard,
  ColorSchemeCard,
  PaletteSwatchCard,
  THEME_PALETTES,
} from './settings/AppearanceControls';
import { ExtensionsPane } from './settings/ExtensionsPane';
import { ProvidersPane } from './settings/ProvidersPane';
import { useToast } from './Toast';
import { Button, IconButton } from './ui/button';
import { Kbd } from './ui/kbd';
import { SettingGroup, SettingRow, SettingSection } from './ui/section';
import { SelectMenu } from './ui/select';
import { Switch } from './ui/switch';
import { WorkspacePickerModal } from './WorkspacePickerModal';

type SectionId =
  | 'general'
  | 'appearance'
  | 'chat'
  | 'nodes'
  | 'orchestration'
  | 'extensions'
  | 'browser'
  | 'code'
  | 'providers'
  | 'keybindings'
  | 'maintenance';

interface Props {
  open: boolean;
  providers: DetectedProvider[] | null;
  activeWorkspaceDir?: string;
  onProvidersUpdated: (providers: DetectedProvider[]) => void;
  onClose: () => void;
}

export function SettingsModal({ open, providers, activeWorkspaceDir, onProvidersUpdated, onClose }: Props) {
  const { t, lang, setLang } = useI18n();
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const { settings, updateSettings, resetSettings } = useSettings();
  const toast = useToast();

  const [section, setSection] = useState<SectionId>('general');
  const [query, setQuery] = useState('');
  const [clearingCache, setClearingCache] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [pickingDefaultDir, setPickingDefaultDir] = useState(false);
  const [branchPrefixDraft, setBranchPrefixDraft] = useState(settings.worktreeBranchPrefix);
  const [customInstrDraft, setCustomInstrDraft] = useState(settings.customInstructions);
  const [browserUrlDraft, setBrowserUrlDraft] = useState(settings.browserDefaultUrl);
  const [notifPermission, setNotifPermission] = useState<NotificationPermission>(
    typeof Notification !== 'undefined' ? Notification.permission : 'default',
  );
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => setBranchPrefixDraft(settings.worktreeBranchPrefix), [settings.worktreeBranchPrefix]);
  useEffect(() => setCustomInstrDraft(settings.customInstructions), [settings.customInstructions]);
  useEffect(() => setBrowserUrlDraft(settings.browserDefaultUrl), [settings.browserDefaultUrl]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    if (typeof Notification !== 'undefined') setNotifPermission(Notification.permission);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !pickingDefaultDir) onClose();
      if (
        e.key === '/' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA'
      ) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, pickingDefaultDir]);

  const navGroups = useMemo(
    () => [
      {
        heading: null as string | null,
        items: [
          { id: 'general' as SectionId, label: t('settingsSecGeneral'), icon: SlidersHorizontal },
          { id: 'appearance' as SectionId, label: t('settingsSecAppearance'), icon: Palette },
          { id: 'chat' as SectionId, label: t('settingsSecChat'), icon: MessageSquare },
          { id: 'keybindings' as SectionId, label: t('settingsSecKeybindings'), icon: Keyboard },
        ],
      },
      {
        heading: t('settingsNavAgents'),
        items: [
          { id: 'nodes' as SectionId, label: t('settingsSecNodes'), icon: Cpu },
          { id: 'orchestration' as SectionId, label: t('settingsSecOrchestration'), icon: GitFork },
          { id: 'providers' as SectionId, label: t('settingsSecProviders'), icon: Bot },
          { id: 'extensions' as SectionId, label: t('settingsSecExtensions'), icon: Plug },
          { id: 'browser' as SectionId, label: t('settingsSecBrowser'), icon: Globe },
        ],
      },
      {
        heading: t('settingsNavCode'),
        items: [{ id: 'code' as SectionId, label: t('settingsSecCode'), icon: Code2 }],
      },
      {
        heading: t('settingsNavSystem'),
        items: [{ id: 'maintenance' as SectionId, label: t('settingsSecMaintenance'), icon: Wrench }],
      },
    ],
    [t],
  );

  const allNavItems = useMemo(() => navGroups.flatMap((g) => g.items), [navGroups]);

  if (!open) return null;

  const patch = (p: Partial<AppSettings>) => {
    void updateSettings(p).catch((err) => {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : undefined);
    });
  };

  const handleReset = async () => {
    setResetting(true);
    try {
      await resetSettings();
      setThemeMode('dark');
      toast.push('success', t('settingsResetDone'));
    } catch (err) {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : undefined);
    } finally {
      setResetting(false);
    }
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      const r = await api.clearProviderCache();
      onProvidersUpdated(r.providers);
      toast.push('success', t('settingsCacheCleared'));
    } catch (err) {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : undefined);
    } finally {
      setClearingCache(false);
    }
  };

  const handleBrowserNotifToggle = async (checked: boolean) => {
    if (checked && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      const perm = await Notification.requestPermission();
      setNotifPermission(perm);
      if (perm !== 'granted') return;
    }
    patch({ browserNotifications: checked });
  };

  const copySettingsJson = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(settings, null, 2));
      toast.push('success', t('settingsJsonCopied'));
    } catch {
      /* ignore */
    }
  };

  type SearchItem = {
    id: string;
    section: SectionId;
    title: string;
    description: string;
    keywords?: string;
    control: ReactNode;
  };

  const contrastPct = Math.round(((settings.contrast - 85) / (125 - 85)) * 100);
  const inputCls =
    'h-7 rounded-md bg-[var(--foreground)]/[0.045] px-2.5 font-mono text-[11.5px] text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] shadow-[inset_0_0_0_1px_var(--border)] outline-none transition-shadow focus:shadow-[inset_0_0_0_1px_var(--ring-accent)]';

  const rows: SearchItem[] = [
    // General
    {
      id: 'defaultWorkspaceDir',
      section: 'general',
      title: t('settingsDefaultWorkspace'),
      description: t('settingsDefaultWorkspaceDesc'),
      keywords: 'workspace folder directory path',
      control: (
        <div className="flex items-center gap-2">
          <span
            title={settings.defaultWorkspaceDir}
            className="max-w-[210px] truncate rounded-md bg-[var(--foreground)]/[0.04] px-2 py-1 font-mono text-[11px] text-[var(--muted-foreground)]"
          >
            {settings.defaultWorkspaceDir || '—'}
          </span>
          <Button variant="subtle" size="sm" onClick={() => setPickingDefaultDir(true)}>
            <FolderOpen size={12} />
            <span>{t('browseLocal')}</span>
          </Button>
        </div>
      ),
    },
    {
      id: 'autoNameCanvasFromDir',
      section: 'general',
      title: t('settingsAutoNameCanvas'),
      description: t('settingsAutoNameCanvasDesc'),
      keywords: 'canvas name folder auto title',
      control: (
        <Switch checked={settings.autoNameCanvasFromDir} onCheckedChange={(v) => patch({ autoNameCanvasFromDir: v })} />
      ),
    },
    {
      id: 'notificationsEnabled',
      section: 'general',
      title: t('settingsNotifications'),
      description: t('settingsNotificationsDesc'),
      keywords: 'toast alert notification',
      control: (
        <Switch checked={settings.notificationsEnabled} onCheckedChange={(v) => patch({ notificationsEnabled: v })} />
      ),
    },
    {
      id: 'browserNotifications',
      section: 'general',
      title: t('settingsBrowserNotifications'),
      description: t('settingsBrowserNotificationsDesc'),
      keywords: 'desktop os notification browser',
      control: (
        <div className="flex items-center gap-2.5">
          {notifPermission === 'denied' && (
            <span className="text-[11px] text-[var(--destructive)]">{t('permissionDenied')}</span>
          )}
          <Switch
            checked={settings.browserNotifications}
            disabled={notifPermission === 'denied'}
            onCheckedChange={(v) => void handleBrowserNotifToggle(v)}
          />
        </div>
      ),
    },
    {
      id: 'notificationSound',
      section: 'general',
      title: t('settingsNotificationSound'),
      description: t('settingsNotificationSoundDesc'),
      keywords: 'sound audio chime',
      control: (
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="xs" onClick={() => playNotificationChime('done')}>
            <Volume2 size={11} />
            <span>{t('testSound')}</span>
          </Button>
          <Switch checked={settings.notificationSound} onCheckedChange={(v) => patch({ notificationSound: v })} />
        </div>
      ),
    },
    {
      id: 'confirmDeleteRunning',
      section: 'general',
      title: t('settingsConfirmDelete'),
      description: t('settingsConfirmDeleteDesc'),
      keywords: 'confirm delete stop node',
      control: (
        <Switch checked={settings.confirmDeleteRunning} onCheckedChange={(v) => patch({ confirmDeleteRunning: v })} />
      ),
    },
    {
      id: 'confirmDeleteCanvas',
      section: 'general',
      title: t('settingsConfirmDeleteCanvas'),
      description: t('settingsConfirmDeleteCanvasDesc'),
      keywords: 'confirm delete canvas',
      control: (
        <Switch checked={settings.confirmDeleteCanvas} onCheckedChange={(v) => patch({ confirmDeleteCanvas: v })} />
      ),
    },
    {
      id: 'confirmRevertFile',
      section: 'general',
      title: t('settingsConfirmRevert'),
      description: t('settingsConfirmRevertDesc'),
      keywords: 'confirm revert git diff',
      control: (
        <Switch checked={settings.confirmRevertFile} onCheckedChange={(v) => patch({ confirmRevertFile: v })} />
      ),
    },

    // Appearance
    {
      id: 'appIcon',
      section: 'appearance',
      title: t('settingsSubAppIcon'),
      description: t('settingsAppIconDesc'),
      keywords: 'app icon logo favicon brand 图标 徽标 波普 棱镜',
      control: (
        <SelectMenu
          value={settings.appIcon || 'noir'}
          minWidth={148}
          onChange={(v) => patch({ appIcon: v as AppSettings['appIcon'] })}
          options={APP_ICON_OPTIONS.map((opt) => ({
            value: opt.id,
            label: opt.label[lang] || opt.label.en,
          }))}
        />
      ),
    },
    {
      id: 'showMiniMap',
      section: 'appearance',
      title: t('settingsMiniMap'),
      description: t('settingsMiniMapDesc'),
      keywords: 'minimap canvas',
      control: <Switch checked={settings.showMiniMap} onCheckedChange={(v) => patch({ showMiniMap: v })} />,
    },
    {
      id: 'cardPreviewLines',
      section: 'appearance',
      title: t('settingsCardPreviewLines'),
      description: t('settingsCardPreviewLinesDesc'),
      keywords: 'card preview lines density',
      control: (
        <SelectMenu
          value={String(settings.cardPreviewLines)}
          minWidth={112}
          onChange={(v) => patch({ cardPreviewLines: Number(v) })}
          options={[2, 3, 4].map((n) => ({ value: String(n), label: t('linesCount', { n }) }))}
        />
      ),
    },
    {
      id: 'edgeAnimation',
      section: 'appearance',
      title: t('settingsEdgeAnimation'),
      description: t('settingsEdgeAnimationDesc'),
      keywords: 'edge animation pulse dag',
      control: <Switch checked={settings.edgeAnimation} onCheckedChange={(v) => patch({ edgeAnimation: v })} />,
    },
    {
      id: 'contrast',
      section: 'appearance',
      title: t('settingsContrast'),
      description: t('settingsContrastDesc'),
      keywords: 'contrast slider',
      control: (
        <div className="flex items-center gap-3">
          <span className="min-w-[38px] text-right font-mono text-[11px] tabular-nums text-[var(--muted-foreground)]">
            {settings.contrast}%
          </span>
          <input
            type="range"
            min={85}
            max={125}
            step={5}
            value={settings.contrast}
            onChange={(e) => patch({ contrast: Number(e.target.value) })}
            style={{
              background: `linear-gradient(to right, var(--ring-accent) 0%, var(--ring-accent) ${contrastPct}%, var(--secondary) ${contrastPct}%, var(--secondary) 100%)`,
            }}
            className="nm-slider w-[132px]"
          />
        </div>
      ),
    },
    {
      id: 'fontSize',
      section: 'appearance',
      title: t('settingsFontSize'),
      description: t('settingsFontSizeDesc'),
      keywords: 'font size typography',
      control: (
        <div className="inline-flex rounded-md bg-[var(--foreground)]/[0.045] p-0.5 shadow-[inset_0_0_0_1px_var(--border)]">
          {[12, 13, 14, 15].map((px) => (
            <button
              key={px}
              type="button"
              onClick={() => patch({ fontSize: px })}
              className={cn(
                'h-6 rounded px-2 font-mono text-[11px] font-medium transition-colors',
                settings.fontSize === px
                  ? 'bg-[var(--card)] text-[var(--foreground)] shadow-xs'
                  : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
              )}
            >
              {px}px
            </button>
          ))}
        </div>
      ),
    },
    {
      id: 'chatWidth',
      section: 'appearance',
      title: t('settingsChatWidth'),
      description: t('settingsChatWidthDesc'),
      keywords: 'chat width compact comfortable wide full',
      control: (
        <SelectMenu<ChatWidthMode>
          value={settings.chatWidth}
          onChange={(v) => patch({ chatWidth: v })}
          options={[
            { value: 'compact', label: t('chatWidthCompact') },
            { value: 'comfortable', label: t('chatWidthComfortable') },
            { value: 'wide', label: t('chatWidthWide') },
            { value: 'full', label: t('chatWidthFull') },
          ]}
        />
      ),
    },
    {
      id: 'language',
      section: 'general',
      title: t('settingsLanguage'),
      description: t('settingsLanguageDesc'),
      keywords: 'i18n language locale chinese english japanese 语言 中文',
      control: (
        <div className="inline-flex rounded-md bg-[var(--foreground)]/[0.045] p-0.5 shadow-[inset_0_0_0_1px_var(--border)]">
          {LANGS.map((l) => (
            <button
              key={l.id}
              type="button"
              onClick={() => setLang(l.id as Lang)}
              className={cn(
                'h-6 rounded px-2.5 text-[11.5px] font-medium transition-colors',
                lang === l.id
                  ? 'bg-[var(--card)] text-[var(--foreground)] shadow-xs'
                  : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
              )}
            >
              {l.name}
            </button>
          ))}
        </div>
      ),
    },

    // Chat
    {
      id: 'sendShortcut',
      section: 'chat',
      title: t('settingsSendShortcut'),
      description: t('settingsSendShortcutDesc'),
      keywords: 'enter ctrl shortcut composer',
      control: (
        <SelectMenu<AppSettings['sendShortcut']>
          value={settings.sendShortcut}
          minWidth={210}
          onChange={(v) => patch({ sendShortcut: v })}
          options={[
            { value: 'enter', label: t('shortcutEnter') },
            { value: 'ctrl_enter', label: t('shortcutCtrlEnter') },
          ]}
        />
      ),
    },
    {
      id: 'autoFocusComposer',
      section: 'chat',
      title: t('settingsAutoFocusComposer'),
      description: t('settingsAutoFocusComposerDesc'),
      keywords: 'autofocus composer',
      control: (
        <Switch checked={settings.autoFocusComposer} onCheckedChange={(v) => patch({ autoFocusComposer: v })} />
      ),
    },
    {
      id: 'autoTitleNodes',
      section: 'chat',
      title: t('settingsAutoTitleNodes'),
      description: t('settingsAutoTitleNodesDesc'),
      keywords: 'auto title node',
      control: <Switch checked={settings.autoTitleNodes} onCheckedChange={(v) => patch({ autoTitleNodes: v })} />,
    },
    {
      id: 'thinkingDisplay',
      section: 'chat',
      title: t('settingsThinkingDisplay'),
      description: t('settingsThinkingDisplayDesc'),
      keywords: 'thinking reasoning expanded collapsed',
      control: (
        <SelectMenu<AppSettings['thinkingDisplay']>
          value={settings.thinkingDisplay}
          minWidth={200}
          onChange={(v) => patch({ thinkingDisplay: v })}
          options={[
            { value: 'streaming', label: t('thinkingStreaming') },
            { value: 'expanded', label: t('thinkingExpanded') },
            { value: 'collapsed', label: t('thinkingCollapsed') },
          ]}
        />
      ),
    },
    {
      id: 'autoScrollOnStream',
      section: 'chat',
      title: t('settingsAutoScroll'),
      description: t('settingsAutoScrollDesc'),
      keywords: 'scroll bottom streaming',
      control: (
        <Switch checked={settings.autoScrollOnStream} onCheckedChange={(v) => patch({ autoScrollOnStream: v })} />
      ),
    },
    {
      id: 'showTimestamps',
      section: 'chat',
      title: t('settingsShowTimestamps'),
      description: t('settingsShowTimestampsDesc'),
      keywords: 'timestamp clock',
      control: <Switch checked={settings.showTimestamps} onCheckedChange={(v) => patch({ showTimestamps: v })} />,
    },
    {
      id: 'codeWordWrap',
      section: 'chat',
      title: t('settingsCodeWordWrap'),
      description: t('settingsCodeWordWrapDesc'),
      keywords: 'code block wrap',
      control: <Switch checked={settings.codeWordWrap} onCheckedChange={(v) => patch({ codeWordWrap: v })} />,
    },
    {
      id: 'activityFoldThreshold',
      section: 'chat',
      title: t('settingsActivityFold'),
      description: t('settingsActivityFoldDesc'),
      keywords: 'fold collapse activity',
      control: (
        <SelectMenu
          value={String(settings.activityFoldThreshold)}
          minWidth={104}
          onChange={(v) => patch({ activityFoldThreshold: Number(v) })}
          options={[
            { value: '0', label: '0 (Off)' },
            { value: '2', label: '2' },
            { value: '4', label: '4' },
            { value: '6', label: '6' },
            { value: '10', label: '10' },
          ]}
        />
      ),
    },
    {
      id: 'showUpstreamActivity',
      section: 'chat',
      title: t('settingsShowUpstreamActivity'),
      description: t('settingsShowUpstreamActivityDesc'),
      keywords: 'upstream context activity',
      control: (
        <Switch checked={settings.showUpstreamActivity} onCheckedChange={(v) => patch({ showUpstreamActivity: v })} />
      ),
    },

    // Nodes & Defaults
    {
      id: 'defaultModelCombo',
      section: 'nodes',
      title: t('settingsDefaultModelCombo'),
      description: t('settingsDefaultModelComboDesc'),
      keywords: 'default model provider effort',
      control: (
        <ModelPickerPopover
          providers={providers ?? []}
          selectedProvider={settings.defaultProvider}
          selectedModel={settings.defaultModel}
          selectedEffort={settings.defaultEffort}
          placement="down"
          onChange={(pick) =>
            patch({
              defaultProvider: pick.provider,
              defaultModel: pick.model,
              defaultEffort: pick.effort ?? '',
            })
          }
        />
      ),
    },
    {
      id: 'defaultPermissionMode',
      section: 'nodes',
      title: t('settingsDefaultPermission'),
      description: t('settingsDefaultPermissionDesc'),
      keywords: 'sandbox plan workspace full permission',
      control: (
        <SelectMenu<PermissionMode>
          value={settings.defaultPermissionMode}
          onChange={(v) => patch({ defaultPermissionMode: v })}
          options={[
            { value: 'plan', label: t('permPlan') },
            { value: 'workspace', label: t('permWorkspace') },
            { value: 'full', label: t('permFull') },
          ]}
        />
      ),
    },
    {
      id: 'defaultUseWorktree',
      section: 'nodes',
      title: t('settingsDefaultWorktree'),
      description: t('settingsDefaultWorktreeDesc'),
      keywords: 'git worktree isolate',
      control: (
        <Switch checked={settings.defaultUseWorktree} onCheckedChange={(v) => patch({ defaultUseWorktree: v })} />
      ),
    },

    // Orchestration
    {
      id: 'defaultCouncilMode',
      section: 'orchestration',
      title: t('settingsDefaultCouncilMode'),
      description: t('settingsDefaultCouncilModeDesc'),
      keywords: 'council debate relay',
      control: (
        <SelectMenu<CouncilMode>
          value={settings.defaultCouncilMode}
          onChange={(v) => patch({ defaultCouncilMode: v })}
          options={[
            { value: 'debate', label: t('modeDebate') },
            { value: 'relay', label: t('modeRelay') },
          ]}
        />
      ),
    },
    {
      id: 'defaultCouncilRounds',
      section: 'orchestration',
      title: t('settingsDefaultCouncilRounds'),
      description: t('settingsDefaultCouncilRoundsDesc'),
      keywords: 'rounds debate max',
      control: (
        <SelectMenu
          value={String(settings.defaultCouncilRounds)}
          minWidth={104}
          onChange={(v) => patch({ defaultCouncilRounds: Number(v) })}
          options={[1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: t('roundsShort', { n }) }))}
        />
      ),
    },
    {
      id: 'debateEarlyConsensus',
      section: 'orchestration',
      title: t('settingsEarlyConsensus'),
      description: t('settingsEarlyConsensusDesc'),
      keywords: 'consensus debate stop early',
      control: (
        <Switch checked={settings.debateEarlyConsensus} onCheckedChange={(v) => patch({ debateEarlyConsensus: v })} />
      ),
    },
    {
      id: 'debateConsensusVote',
      section: 'orchestration',
      title: t('settingsConsensusVote'),
      description: t('settingsConsensusVoteDesc'),
      keywords: 'vote ratification consensus veto debate',
      control: (
        <Switch
          checked={Boolean(settings.debateConsensusVote)}
          disabled={!settings.debateEarlyConsensus}
          onCheckedChange={(v) => patch({ debateConsensusVote: v })}
        />
      ),
    },
    {
      id: 'debateVoteThreshold',
      section: 'orchestration',
      title: t('settingsVoteThreshold'),
      description: t('settingsVoteThresholdDesc'),
      keywords: 'vote threshold unanimous majority veto',
      control: (
        <SelectMenu<ConsensusVoteThreshold>
          value={settings.debateVoteThreshold ?? 'unanimous'}
          minWidth={176}
          onChange={(v) => patch({ debateVoteThreshold: v })}
          options={[
            { value: 'unanimous', label: t('voteUnanimous') },
            { value: 'majority', label: t('voteMajority') },
          ]}
        />
      ),
    },
    {
      id: 'conciseDebate',
      section: 'orchestration',
      title: t('settingsConciseDebate'),
      description: t('settingsConciseDebateDesc'),
      keywords: 'concise token save debate output',
      control: (
        <Switch
          checked={settings.conciseDebate ?? true}
          onCheckedChange={(v) => patch({ conciseDebate: v })}
        />
      ),
    },
    {
      id: 'autoCascadeDownstream',
      section: 'orchestration',
      title: t('settingsAutoCascade'),
      description: t('settingsAutoCascadeDesc'),
      keywords: 'cascade manual gate approval downstream draft 1+N',
      control: (
        <Switch
          checked={settings.autoCascadeDownstream}
          onCheckedChange={(v) => patch({ autoCascadeDownstream: v })}
        />
      ),
    },
    {
      id: 'maxReworkRounds',
      section: 'orchestration',
      title: t('settingsMaxReworkRounds'),
      description: t('settingsMaxReworkRoundsDesc'),
      keywords: 'rework bounce back loop max rounds',
      control: (
        <SelectMenu
          value={String(settings.maxReworkRounds)}
          minWidth={104}
          onChange={(v) => patch({ maxReworkRounds: Number(v) })}
          options={[0, 1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: n === 0 ? '0 (Off)' : String(n) }))}
        />
      ),
    },
    {
      id: 'maxConcurrentNodes',
      section: 'orchestration',
      title: t('settingsMaxConcurrent'),
      description: t('settingsMaxConcurrentDesc'),
      keywords: 'concurrency parallel limit queue wide dag 1+n+1 n+1+n',
      control: (
        <SelectMenu
          value={String(settings.maxConcurrentNodes ?? 6)}
          minWidth={112}
          onChange={(v) => patch({ maxConcurrentNodes: Number(v) })}
          options={[2, 4, 6, 8, 12, 0].map((n) => ({
            value: String(n),
            label: n === 0 ? t('unlimited') : String(n),
          }))}
        />
      ),
    },
    {
      id: 'upstreamContextMode',
      section: 'orchestration',
      title: t('settingsUpstreamMode'),
      description: t('settingsUpstreamModeDesc'),
      keywords: 'upstream token smart slim full handoff',
      control: (
        <SelectMenu<UpstreamContextMode>
          value={settings.upstreamContextMode ?? 'smart'}
          minWidth={176}
          onChange={(v) => patch({ upstreamContextMode: v })}
          options={[
            { value: 'smart', label: t('upstreamModeSmart') },
            { value: 'full', label: t('upstreamModeFull') },
          ]}
        />
      ),
    },
    {
      id: 'upstreamMaxChars',
      section: 'orchestration',
      title: t('settingsUpstreamMaxChars'),
      description: t('settingsUpstreamMaxCharsDesc'),
      keywords: 'upstream context chars limit',
      control: (
        <SelectMenu
          value={String(settings.upstreamMaxChars)}
          minWidth={124}
          onChange={(v) => patch({ upstreamMaxChars: Number(v) })}
          options={[6000, 12000, 24000, 48000].map((n) => ({ value: String(n), label: n.toLocaleString() }))}
        />
      ),
    },
    {
      id: 'injectUpstreamGitStatus',
      section: 'orchestration',
      title: t('settingsInjectGitStatus'),
      description: t('settingsInjectGitStatusDesc'),
      keywords: 'git status upstream',
      control: (
        <Switch
          checked={settings.injectUpstreamGitStatus}
          onCheckedChange={(v) => patch({ injectUpstreamGitStatus: v })}
        />
      ),
    },
    {
      id: 'nodeTimeoutMinutes',
      section: 'orchestration',
      title: t('settingsNodeTimeout'),
      description: t('settingsNodeTimeoutDesc'),
      keywords: 'timeout abort cli',
      control: (
        <SelectMenu
          value={String(settings.nodeTimeoutMinutes)}
          minWidth={118}
          onChange={(v) => patch({ nodeTimeoutMinutes: Number(v) })}
          options={[
            { value: '0', label: t('timeoutNone') },
            { value: '5', label: t('timeoutMinutes', { n: 5 }) },
            { value: '10', label: t('timeoutMinutes', { n: 10 }) },
            { value: '20', label: t('timeoutMinutes', { n: 20 }) },
            { value: '30', label: t('timeoutMinutes', { n: 30 }) },
          ]}
        />
      ),
    },

    // Browser
    {
      id: 'browserDefaultUrl',
      section: 'browser',
      title: t('settingsBrowserDefaultUrl'),
      description: t('settingsBrowserDefaultUrlDesc'),
      keywords: 'browser preview url localhost',
      control: (
        <input
          value={browserUrlDraft}
          onChange={(e) => setBrowserUrlDraft(e.target.value)}
          onBlur={() => {
            const clean = browserUrlDraft.trim();
            if (clean !== settings.browserDefaultUrl) patch({ browserDefaultUrl: clean });
          }}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          placeholder="http://localhost:3000"
          spellCheck={false}
          className={cn(inputCls, 'w-[210px]')}
        />
      ),
    },
    {
      id: 'browserDefaultViewport',
      section: 'browser',
      title: t('settingsBrowserViewport'),
      description: t('settingsBrowserViewportDesc'),
      keywords: 'browser viewport desktop tablet mobile',
      control: (
        <SelectMenu<BrowserViewportMode>
          value={settings.browserDefaultViewport}
          onChange={(v) => patch({ browserDefaultViewport: v })}
          options={[
            { value: 'desktop', label: t('previewViewportDesktop') },
            { value: 'tablet', label: t('previewViewportTablet') },
            { value: 'mobile', label: t('previewViewportMobile') },
          ]}
        />
      ),
    },
    {
      id: 'browserAutoDetectPorts',
      section: 'browser',
      title: t('settingsBrowserAutoPorts'),
      description: t('settingsBrowserAutoPortsDesc'),
      keywords: 'browser ports localhost scan',
      control: (
        <Switch
          checked={settings.browserAutoDetectPorts}
          onCheckedChange={(v) => patch({ browserAutoDetectPorts: v })}
        />
      ),
    },

    // Code
    {
      id: 'preferredEditor',
      section: 'code',
      title: t('settingsPreferredEditor'),
      description: t('settingsPreferredEditorDesc'),
      keywords: 'cursor vscode explorer editor',
      control: (
        <SelectMenu<PreferredEditor>
          value={settings.preferredEditor}
          minWidth={200}
          onChange={(v) => patch({ preferredEditor: v })}
          options={[
            { value: 'auto', label: t('editorAuto') },
            { value: 'cursor', label: t('editorCursor') },
            { value: 'code', label: t('editorCode') },
            { value: 'explorer', label: t('editorExplorer') },
          ]}
        />
      ),
    },
    {
      id: 'worktreeBranchPrefix',
      section: 'code',
      title: t('settingsWorktreePrefix'),
      description: t('settingsWorktreePrefixDesc'),
      keywords: 'git worktree branch prefix',
      control: (
        <input
          value={branchPrefixDraft}
          onChange={(e) => setBranchPrefixDraft(e.target.value)}
          onBlur={() => {
            const clean = branchPrefixDraft.trim();
            if (clean && clean !== settings.worktreeBranchPrefix) patch({ worktreeBranchPrefix: clean });
            else setBranchPrefixDraft(settings.worktreeBranchPrefix);
          }}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          spellCheck={false}
          className={cn(inputCls, 'w-[148px]')}
        />
      ),
    },
    {
      id: 'autoRefreshDiff',
      section: 'code',
      title: t('settingsAutoRefreshDiff'),
      description: t('settingsAutoRefreshDiffDesc'),
      keywords: 'git diff refresh',
      control: <Switch checked={settings.autoRefreshDiff} onCheckedChange={(v) => patch({ autoRefreshDiff: v })} />,
    },

    // Maintenance
    {
      id: 'clearCache',
      section: 'maintenance',
      title: t('settingsClearCache'),
      description: t('settingsClearCacheDesc'),
      keywords: 'cache cli probe refresh',
      control: (
        <Button variant="subtle" size="sm" disabled={clearingCache} onClick={() => void handleClearCache()}>
          {clearingCache ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          <span>{t('settingsClearCacheBtn')}</span>
        </Button>
      ),
    },
  ];

  const q = query.trim().toLowerCase();
  const row = (id: string) => rows.find((r) => r.id === id)!;
  const searchMatches = q
    ? rows.filter((item) => `${item.title} ${item.description} ${item.keywords ?? ''}`.toLowerCase().includes(q))
    : [];
  const activeNav = allNavItems.find((s) => s.id === section)!;

  const shortcuts = [
    { label: t('shortcutOpenSettings'), keys: ['Ctrl', ','] },
    { label: t('shortcutSearchSettings'), keys: ['/'] },
    { label: t('shortcutBackCanvas'), keys: ['Esc'] },
    {
      label: t('shortcutSendMsg'),
      keys: settings.sendShortcut === 'ctrl_enter' ? ['Ctrl', 'Enter'] : ['Enter'],
    },
    { label: t('shortcutDeleteSelected'), keys: ['Delete'] },
    { label: t('shortcutMultiSelect'), keys: [t('shortcutShiftDrag')] },
    { label: t('shortcutAddNode'), keys: [t('shortcutMouseDoubleOrRight')] },
    { label: t('shortcutZoomCanvas'), keys: [t('shortcutMouseWheel')] },
  ];

  return (
    <>
      <div className="fixed inset-0 z-50 flex h-screen w-screen overflow-hidden bg-[var(--background)] text-[var(--foreground)]">
        {/* Left Settings Rail */}
        <aside className="flex w-[240px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--sidebar)]">
          <div className="p-2.5">
            <div className="relative">
              <Search
                size={13}
                className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-[var(--muted-foreground)]"
              />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('settingsSearch')}
                className="h-7 w-full rounded-md bg-[var(--foreground)]/[0.045] pr-7 pl-8 text-[12px] text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] shadow-[inset_0_0_0_1px_var(--border)] outline-none focus:shadow-[inset_0_0_0_1px_var(--ring-accent)]"
              />
              <Kbd className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2">/</Kbd>
            </div>
          </div>

          <nav className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 pb-4">
            {navGroups.map((group, idx) => (
              <div key={idx} className="space-y-0.5">
                {group.heading && (
                  <div className="px-2 pb-1 pt-1 text-[11px] font-medium text-[var(--muted-foreground)]/75">
                    {group.heading}
                  </div>
                )}
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = !q && section === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setQuery('');
                        setSection(item.id);
                      }}
                      className={cn(
                        'flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12.5px] transition-colors',
                        active
                          ? 'bg-[var(--foreground)]/[0.08] font-medium text-[var(--foreground)]'
                          : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.045] hover:text-[var(--foreground)]',
                      )}
                    >
                      <Icon size={13.5} className="shrink-0 opacity-75" />
                      <span className="truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>

          <div className="shrink-0 border-t border-[var(--border)] p-2">
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-full items-center justify-between rounded-md px-2 text-[12px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--foreground)]/[0.05] hover:text-[var(--foreground)]"
            >
              <span className="flex items-center gap-2">
                <ArrowLeft size={13} />
                <span>{t('backToWorkspace')}</span>
              </span>
              <Kbd>Esc</Kbd>
            </button>
          </div>
        </aside>

        {/* Right Full-Height Stage */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <header className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border)] px-6">
            <div className="flex items-center gap-1.5 text-[12.5px]">
              <span className="text-[var(--muted-foreground)]">{t('settings')}</span>
              <span className="text-[var(--muted-foreground)]/40">/</span>
              <span className="font-medium text-[var(--foreground)]">
                {q ? `"${q}"` : activeNav.label}
              </span>
            </div>

            <div className="flex items-center gap-1">
              <Button variant="ghost" size="xs" disabled={resetting} onClick={() => void handleReset()}>
                <RotateCcw size={11.5} />
                <span>{t('restoreDefaults')}</span>
              </Button>
              <IconButton size="xs" onClick={onClose}>
                <X size={14} />
              </IconButton>
            </div>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-8 py-7">
            <div
              className={cn(
                'mx-auto w-full space-y-7 pb-14',
                section === 'providers' && !q ? 'max-w-[820px]' : 'max-w-[700px]',
              )}
            >
              {q ? (
                searchMatches.length === 0 ? (
                  <div className="py-16 text-center text-[12.5px] text-[var(--muted-foreground)]">
                    {t('settingsNoResults')}
                  </div>
                ) : (
                  <SettingGroup>
                    {searchMatches.map((item) => (
                      <SettingRow
                        key={item.id}
                        title={item.title}
                        description={item.description}
                        control={item.control}
                      />
                    ))}
                  </SettingGroup>
                )
              ) : section === 'general' ? (
                <>
                  <SettingSection title={t('settingsSubLanguage')}>
                    <SettingGroup>
                      <SettingRow {...row('language')} />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title={t('settingsSubWorkspace')}>
                    <SettingGroup>
                      <SettingRow {...row('defaultWorkspaceDir')} />
                      <SettingRow {...row('autoNameCanvasFromDir')} />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title={t('settingsSubNotifications')}>
                    <SettingGroup>
                      <SettingRow {...row('notificationsEnabled')} />
                      <SettingRow {...row('browserNotifications')} />
                      <SettingRow {...row('notificationSound')} />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title={t('settingsSubConfirmations')}>
                    <SettingGroup>
                      <SettingRow {...row('confirmDeleteRunning')} />
                      <SettingRow {...row('confirmDeleteCanvas')} />
                      <SettingRow {...row('confirmRevertFile')} />
                    </SettingGroup>
                  </SettingSection>
                  {settings.recentWorkspaces.length > 0 && (
                    <SettingSection
                      title={t('settingsSubRecentWorkspaces')}
                      action={
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => patch({ recentWorkspaces: [settings.defaultWorkspaceDir].filter(Boolean) })}
                        >
                          {t('clearHistory')}
                        </Button>
                      }
                    >
                      <SettingGroup>
                        {settings.recentWorkspaces.map((dir) => (
                          <div key={dir} className="flex items-center justify-between gap-3 px-4 py-2.5">
                            <div className="flex min-w-0 items-center gap-2 font-mono text-[11.5px] text-[var(--foreground)]">
                              <FolderOpen size={12.5} className="shrink-0 text-[var(--muted-foreground)]" />
                              <span className="truncate">{dir}</span>
                            </div>
                            <IconButton
                              size="xs"
                              tone="danger"
                              onClick={() =>
                                patch({ recentWorkspaces: settings.recentWorkspaces.filter((x) => x !== dir) })
                              }
                            >
                              <Trash2 size={12} />
                            </IconButton>
                          </div>
                        ))}
                      </SettingGroup>
                    </SettingSection>
                  )}
                </>
              ) : section === 'appearance' ? (
                <>
                  <SettingSection title={t('settingsSubColorScheme')}>
                    <div className="grid grid-cols-3 gap-3">
                      <ColorSchemeCard
                        mode="system"
                        label={t('schemeSystem')}
                        active={themeMode === 'system'}
                        onSelect={() => setThemeMode('system')}
                      />
                      <ColorSchemeCard
                        mode="light"
                        label={t('schemeLight')}
                        active={themeMode === 'light'}
                        onSelect={() => setThemeMode('light')}
                      />
                      <ColorSchemeCard
                        mode="dark"
                        label={t('schemeDark')}
                        active={themeMode === 'dark'}
                        onSelect={() => setThemeMode('dark')}
                      />
                    </div>
                  </SettingSection>

                  <SettingSection title={t('settingsSubThemes')}>
                    <div className="grid grid-cols-3 gap-2.5">
                      {THEME_PALETTES.map((palette) => (
                        <PaletteSwatchCard
                          key={palette.id}
                          palette={palette}
                          active={(settings.colorTheme || 'zinc') === palette.id}
                          onSelect={() => patch({ colorTheme: palette.id })}
                        />
                      ))}
                    </div>
                  </SettingSection>

                  <SettingSection title={t('settingsSubAppIcon')}>
                    <div className="grid grid-cols-2 gap-2.5">
                      {APP_ICON_OPTIONS.map((icon) => (
                        <AppIconCard
                          key={icon.id}
                          iconId={icon.id}
                          label={icon.label[lang] || icon.label.en}
                          tag={icon.tag}
                          active={(settings.appIcon || 'noir') === icon.id}
                          onSelect={() => patch({ appIcon: icon.id })}
                        />
                      ))}
                    </div>
                  </SettingSection>

                  <SettingSection title={t('settingsSubCanvas')}>
                    <div className="grid grid-cols-3 gap-3">
                      <CanvasGridCard
                        variant="dots"
                        label={t('canvasBgDots')}
                        active={settings.canvasBackground === 'dots'}
                        onSelect={() => patch({ canvasBackground: 'dots' })}
                      />
                      <CanvasGridCard
                        variant="lines"
                        label={t('canvasBgLines')}
                        active={settings.canvasBackground === 'lines'}
                        onSelect={() => patch({ canvasBackground: 'lines' })}
                      />
                      <CanvasGridCard
                        variant="none"
                        label={t('canvasBgNone')}
                        active={settings.canvasBackground === 'none'}
                        onSelect={() => patch({ canvasBackground: 'none' })}
                      />
                    </div>
                    <SettingGroup>
                      <SettingRow {...row('showMiniMap')} />
                      <SettingRow {...row('cardPreviewLines')} />
                      <SettingRow {...row('edgeAnimation')} />
                    </SettingGroup>
                  </SettingSection>

                  <SettingSection title={t('settingsSubInterface')}>
                    <SettingGroup>
                      <SettingRow {...row('contrast')} />
                      <SettingRow {...row('fontSize')} />
                      <SettingRow {...row('chatWidth')} />
                    </SettingGroup>
                  </SettingSection>
                </>
              ) : section === 'chat' ? (
                <>
                  <SettingSection title={t('settingsSubComposer')}>
                    <SettingGroup>
                      <SettingRow {...row('sendShortcut')} />
                      <SettingRow {...row('autoFocusComposer')} />
                      <SettingRow {...row('autoTitleNodes')} />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title={t('settingsSubStreaming')}>
                    <SettingGroup>
                      <SettingRow {...row('thinkingDisplay')} />
                      <SettingRow {...row('autoScrollOnStream')} />
                      <SettingRow {...row('showTimestamps')} />
                      <SettingRow {...row('codeWordWrap')} />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title={t('settingsSubActivityLog')}>
                    <SettingGroup>
                      <SettingRow {...row('activityFoldThreshold')} />
                      <SettingRow {...row('showUpstreamActivity')} />
                    </SettingGroup>
                  </SettingSection>
                </>
              ) : section === 'nodes' ? (
                <>
                  <SettingSection title={t('settingsSubDefaults')}>
                    <SettingGroup>
                      <SettingRow {...row('defaultModelCombo')} />
                      <SettingRow {...row('defaultPermissionMode')} />
                      <SettingRow {...row('defaultUseWorktree')} />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title={t('settingsSubCustomInstructions')}>
                    <SettingGroup>
                      <div className="space-y-2 p-4">
                        <textarea
                          rows={5}
                          value={customInstrDraft}
                          onChange={(e) => setCustomInstrDraft(e.target.value)}
                          onBlur={() => {
                            if (customInstrDraft !== settings.customInstructions) {
                              patch({ customInstructions: customInstrDraft });
                            }
                          }}
                          placeholder={t('settingsCustomInstructionsPlaceholder')}
                          className="w-full resize-y rounded-lg bg-[var(--foreground)]/[0.035] p-3 font-mono text-[12px] leading-relaxed text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] shadow-[inset_0_0_0_1px_var(--border)] outline-none focus:shadow-[inset_0_0_0_1px_var(--ring-accent)]"
                        />
                        <div className="flex items-center justify-between text-[11px] text-[var(--muted-foreground)]">
                          <span>{t('settingsCustomInstructionsDesc')}</span>
                          <span className="font-mono tabular-nums">{customInstrDraft.length} / 8000</span>
                        </div>
                      </div>
                    </SettingGroup>
                  </SettingSection>
                </>
              ) : section === 'orchestration' ? (
                <>
                  <SettingSection title={t('settingsSubDebate')}>
                    <SettingGroup>
                      <SettingRow {...row('defaultCouncilMode')} />
                      <SettingRow {...row('defaultCouncilRounds')} />
                      <SettingRow {...row('debateEarlyConsensus')} />
                      {settings.debateEarlyConsensus && <SettingRow {...row('debateConsensusVote')} />}
                      {settings.debateEarlyConsensus && settings.debateConsensusVote && (
                        <SettingRow {...row('debateVoteThreshold')} />
                      )}
                      <SettingRow {...row('conciseDebate')} />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title={t('settingsSubDagExecution')}>
                    <SettingGroup>
                      <SettingRow {...row('autoCascadeDownstream')} />
                      <SettingRow {...row('maxReworkRounds')} />
                      <SettingRow {...row('maxConcurrentNodes')} />
                      <SettingRow {...row('upstreamContextMode')} />
                      <SettingRow {...row('upstreamMaxChars')} />
                      <SettingRow {...row('injectUpstreamGitStatus')} />
                      <SettingRow {...row('nodeTimeoutMinutes')} />
                    </SettingGroup>
                  </SettingSection>
                </>
              ) : section === 'extensions' ? (
                <ExtensionsPane workspaceDir={activeWorkspaceDir ?? settings.defaultWorkspaceDir} />
              ) : section === 'browser' ? (
                <SettingSection title={t('settingsSubBrowser')}>
                  <SettingGroup>
                    <SettingRow {...row('browserDefaultUrl')} />
                    <SettingRow {...row('browserDefaultViewport')} />
                    <SettingRow {...row('browserAutoDetectPorts')} />
                  </SettingGroup>
                </SettingSection>
              ) : section === 'code' ? (
                <>
                  <SettingSection title={t('settingsSubExternalEditor')}>
                    <SettingGroup>
                      <SettingRow {...row('preferredEditor')} />
                      <SettingRow {...row('autoRefreshDiff')} />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title={t('settingsSubWorktrees')}>
                    <SettingGroup>
                      <SettingRow {...row('defaultUseWorktree')} />
                      <SettingRow {...row('worktreeBranchPrefix')} />
                    </SettingGroup>
                  </SettingSection>
                </>
              ) : section === 'providers' ? (
                <ProvidersPane
                  providers={providers}
                  refreshing={clearingCache}
                  onRefresh={() => void handleClearCache()}
                  onProvidersUpdated={onProvidersUpdated}
                />
              ) : section === 'keybindings' ? (
                <SettingSection title={t('settingsSubShortcuts')}>
                  <SettingGroup>
                    {shortcuts.map((item) => (
                      <div key={item.label} className="flex items-center justify-between gap-4 px-4 py-2.5">
                        <span className="text-[12.5px] text-[var(--foreground)]">{item.label}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          {item.keys.map((k) => (
                            <Kbd key={k}>{k}</Kbd>
                          ))}
                        </div>
                      </div>
                    ))}
                  </SettingGroup>
                </SettingSection>
              ) : (
                <>
                  <SettingSection title={t('settingsSubCache')}>
                    <SettingGroup>
                      <SettingRow {...row('clearCache')} />
                      <SettingRow
                        title={t('exportSettingsJson')}
                        description="~/.nodemesh/settings.json"
                        control={
                          <Button variant="subtle" size="sm" onClick={() => void copySettingsJson()}>
                            <Copy size={12} />
                            <span>{t('exportSettingsJson')}</span>
                          </Button>
                        }
                      />
                    </SettingGroup>
                  </SettingSection>
                  <SettingSection title="Storage Paths">
                    <SettingGroup>
                      <div className="space-y-1 px-4 py-3 font-mono text-[11.5px] text-[var(--muted-foreground)]">
                        <div>~/.nodemesh/settings.json</div>
                        <div>~/.nodemesh/canvases.json</div>
                        <div>~/.nodemesh/providers_cache.json</div>
                      </div>
                    </SettingGroup>
                  </SettingSection>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      <WorkspacePickerModal
        open={pickingDefaultDir}
        mode="default"
        initialPath={settings.defaultWorkspaceDir}
        onClose={() => setPickingDefaultDir(false)}
        onConfirm={({ workspaceDir }) => patch({ defaultWorkspaceDir: workspaceDir })}
      />
    </>
  );
}
