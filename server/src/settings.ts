import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  ALL_PROVIDER_IDS,
  type AppIconId,
  type AppSettings,
  type BrowserViewportMode,
  type ChatWidthMode,
  type ColorThemeId,
  type ConsensusVoteThreshold,
  type CouncilMode,
  type PermissionMode,
  type PreferredEditor,
  type ProviderId,
  type UpstreamContextMode,
} from '../../shared/types';

export function defaultSettings(workspaceDir: string): AppSettings {
  const dir = resolve(workspaceDir);
  return {
    // General & Workspaces
    defaultWorkspaceDir: dir,
    recentWorkspaces: [dir],
    autoNameCanvasFromDir: true,
    notificationsEnabled: true,
    browserNotifications: false,
    notificationSound: false,
    confirmDeleteRunning: true,
    confirmDeleteCanvas: true,
    confirmRevertFile: true,

    // Appearance & Canvas
    appIcon: 'noir',
    colorTheme: 'zinc',
    contrast: 100,
    fontSize: 13,
    chatWidth: 'comfortable',
    canvasBackground: 'dots',
    showMiniMap: true,
    cardPreviewLines: 2,
    edgeAnimation: true,

    // Chat & Activity
    sendShortcut: 'enter',
    autoFocusComposer: true,
    autoTitleNodes: true,
    thinkingDisplay: 'streaming',
    autoScrollOnStream: true,
    showTimestamps: true,
    codeWordWrap: false,
    activityFoldThreshold: 2,
    showUpstreamActivity: true,

    // Nodes & Defaults
    defaultProvider: 'claude',
    defaultModel: 'claude-sonnet-5-5',
    defaultEffort: 'high',
    defaultPermissionMode: 'workspace',
    defaultUseWorktree: false,
    customInstructions: '',

    // Orchestration & Debate
    defaultCouncilMode: 'debate',
    defaultCouncilRounds: 2,
    debateEarlyConsensus: true,
    debateConsensusVote: false,
    debateVoteThreshold: 'unanimous',
    conciseDebate: true,
    upstreamContextMode: 'smart',
    autoCascadeDownstream: false,
    maxReworkRounds: 2,
    maxConcurrentNodes: 6,
    upstreamMaxChars: 12000,
    injectUpstreamGitStatus: true,
    nodeTimeoutMinutes: 0,

    // Code & Worktrees
    preferredEditor: 'auto',
    worktreeBranchPrefix: 'nodemesh/',
    autoRefreshDiff: true,

    // Built-in Preview Browser
    browserDefaultUrl: '',
    browserDefaultViewport: 'desktop',
    browserAutoDetectPorts: true,
  };
}

const VALID_APP_ICONS = new Set<AppIconId>(['noir', 'ivory', 'coral', 'pop']);
const VALID_THEMES = new Set<ColorThemeId>(['zinc', 'ocean', 'grove', 'ember', 'iris', 'rose']);
const VALID_CHAT_WIDTH = new Set<ChatWidthMode>(['compact', 'comfortable', 'wide', 'full']);
const VALID_EDITORS = new Set<PreferredEditor>(['auto', 'cursor', 'code', 'explorer']);
const VALID_VIEWPORTS = new Set<BrowserViewportMode>(['desktop', 'tablet', 'mobile']);
const VALID_PROVIDERS = new Set<ProviderId>(ALL_PROVIDER_IDS);
const VALID_PERMS = new Set<PermissionMode>(['plan', 'workspace', 'full']);
const VALID_COUNCIL = new Set<CouncilMode>(['debate', 'relay']);
const VALID_UPSTREAM_MODE = new Set<UpstreamContextMode>(['smart', 'full']);
const VALID_VOTE_THRESHOLD = new Set<ConsensusVoteThreshold>(['unanimous', 'majority']);
const VALID_SHORTCUTS = new Set(['enter', 'ctrl_enter']);
const VALID_THINKING = new Set(['streaming', 'expanded', 'collapsed']);
const VALID_BG = new Set(['dots', 'lines', 'none']);

export class SettingsStore {
  readonly filePath: string;
  private current: AppSettings;
  private readonly fallbackWorkspace: string;

  constructor(dataDir: string, defaultWorkspaceDir: string) {
    this.filePath = join(resolve(dataDir), 'settings.json');
    this.fallbackWorkspace = resolve(defaultWorkspaceDir);
    this.current = this.load();
  }

  private load(): AppSettings {
    const base = defaultSettings(this.fallbackWorkspace);
    try {
      if (!existsSync(this.filePath)) return base;
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<AppSettings>;
      return this.merge(base, raw);
    } catch {
      return base;
    }
  }

  private merge(base: AppSettings, patch: Partial<AppSettings>): AppSettings {
    const next: AppSettings = { ...base };

    // General & Workspaces
    if (typeof patch.defaultWorkspaceDir === 'string' && patch.defaultWorkspaceDir.trim()) {
      next.defaultWorkspaceDir = resolve(patch.defaultWorkspaceDir.trim());
    }
    if (Array.isArray(patch.recentWorkspaces)) {
      const clean = [
        ...new Set(
          patch.recentWorkspaces
            .filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
            .map((x) => resolve(x.trim())),
        ),
      ];
      next.recentWorkspaces = clean.slice(0, 12);
    }
    if (typeof patch.autoNameCanvasFromDir === 'boolean') next.autoNameCanvasFromDir = patch.autoNameCanvasFromDir;
    if (typeof patch.notificationsEnabled === 'boolean') next.notificationsEnabled = patch.notificationsEnabled;
    if (typeof patch.browserNotifications === 'boolean') next.browserNotifications = patch.browserNotifications;
    if (typeof patch.notificationSound === 'boolean') next.notificationSound = patch.notificationSound;
    if (typeof patch.confirmDeleteRunning === 'boolean') next.confirmDeleteRunning = patch.confirmDeleteRunning;
    if (typeof patch.confirmDeleteCanvas === 'boolean') next.confirmDeleteCanvas = patch.confirmDeleteCanvas;
    if (typeof patch.confirmRevertFile === 'boolean') next.confirmRevertFile = patch.confirmRevertFile;

    // Appearance & Canvas
    if (patch.appIcon && VALID_APP_ICONS.has(patch.appIcon)) next.appIcon = patch.appIcon;
    if (patch.colorTheme && VALID_THEMES.has(patch.colorTheme)) next.colorTheme = patch.colorTheme;
    if (typeof patch.contrast === 'number' && Number.isFinite(patch.contrast) && patch.contrast >= 85 && patch.contrast <= 125) {
      next.contrast = Math.round(patch.contrast);
    }
    if (typeof patch.fontSize === 'number' && Number.isInteger(patch.fontSize) && patch.fontSize >= 12 && patch.fontSize <= 16) {
      next.fontSize = patch.fontSize;
    }
    if (patch.chatWidth && VALID_CHAT_WIDTH.has(patch.chatWidth)) next.chatWidth = patch.chatWidth;
    if (patch.canvasBackground && VALID_BG.has(patch.canvasBackground)) next.canvasBackground = patch.canvasBackground;
    if (typeof patch.showMiniMap === 'boolean') next.showMiniMap = patch.showMiniMap;
    if (typeof patch.cardPreviewLines === 'number' && Number.isInteger(patch.cardPreviewLines) && patch.cardPreviewLines >= 1 && patch.cardPreviewLines <= 5) {
      next.cardPreviewLines = patch.cardPreviewLines;
    }
    if (typeof patch.edgeAnimation === 'boolean') next.edgeAnimation = patch.edgeAnimation;

    // Chat & Activity
    if (patch.sendShortcut && VALID_SHORTCUTS.has(patch.sendShortcut)) next.sendShortcut = patch.sendShortcut;
    if (typeof patch.autoFocusComposer === 'boolean') next.autoFocusComposer = patch.autoFocusComposer;
    if (typeof patch.autoTitleNodes === 'boolean') next.autoTitleNodes = patch.autoTitleNodes;
    if (patch.thinkingDisplay && VALID_THINKING.has(patch.thinkingDisplay)) next.thinkingDisplay = patch.thinkingDisplay;
    if (typeof patch.autoScrollOnStream === 'boolean') next.autoScrollOnStream = patch.autoScrollOnStream;
    if (typeof patch.showTimestamps === 'boolean') next.showTimestamps = patch.showTimestamps;
    if (typeof patch.codeWordWrap === 'boolean') next.codeWordWrap = patch.codeWordWrap;
    if (typeof patch.activityFoldThreshold === 'number' && Number.isInteger(patch.activityFoldThreshold) && patch.activityFoldThreshold >= 0 && patch.activityFoldThreshold <= 20) {
      next.activityFoldThreshold = patch.activityFoldThreshold;
    }
    if (typeof patch.showUpstreamActivity === 'boolean') next.showUpstreamActivity = patch.showUpstreamActivity;

    // Nodes & Defaults
    if (patch.defaultProvider && VALID_PROVIDERS.has(patch.defaultProvider)) next.defaultProvider = patch.defaultProvider;
    if (typeof patch.defaultModel === 'string') next.defaultModel = patch.defaultModel;
    if (typeof patch.defaultEffort === 'string') next.defaultEffort = patch.defaultEffort;
    if (patch.defaultPermissionMode && VALID_PERMS.has(patch.defaultPermissionMode)) next.defaultPermissionMode = patch.defaultPermissionMode;
    if (typeof patch.defaultUseWorktree === 'boolean') next.defaultUseWorktree = patch.defaultUseWorktree;
    if (typeof patch.customInstructions === 'string') next.customInstructions = patch.customInstructions.slice(0, 8000);

    // Orchestration & Debate
    if (patch.defaultCouncilMode && VALID_COUNCIL.has(patch.defaultCouncilMode)) next.defaultCouncilMode = patch.defaultCouncilMode;
    if (typeof patch.defaultCouncilRounds === 'number' && Number.isInteger(patch.defaultCouncilRounds) && patch.defaultCouncilRounds >= 1 && patch.defaultCouncilRounds <= 6) {
      next.defaultCouncilRounds = patch.defaultCouncilRounds;
    }
    if (typeof patch.debateEarlyConsensus === 'boolean') next.debateEarlyConsensus = patch.debateEarlyConsensus;
    if (typeof patch.debateConsensusVote === 'boolean') next.debateConsensusVote = patch.debateConsensusVote;
    if (patch.debateVoteThreshold && VALID_VOTE_THRESHOLD.has(patch.debateVoteThreshold)) {
      next.debateVoteThreshold = patch.debateVoteThreshold;
    }
    if (typeof patch.conciseDebate === 'boolean') next.conciseDebate = patch.conciseDebate;
    if (patch.upstreamContextMode && VALID_UPSTREAM_MODE.has(patch.upstreamContextMode)) {
      next.upstreamContextMode = patch.upstreamContextMode;
    }
    if (typeof patch.autoCascadeDownstream === 'boolean') next.autoCascadeDownstream = patch.autoCascadeDownstream;
    if (typeof patch.maxReworkRounds === 'number' && Number.isInteger(patch.maxReworkRounds) && patch.maxReworkRounds >= 0 && patch.maxReworkRounds <= 5) {
      next.maxReworkRounds = patch.maxReworkRounds;
    }
    if (typeof patch.maxConcurrentNodes === 'number' && Number.isInteger(patch.maxConcurrentNodes) && patch.maxConcurrentNodes >= 0 && patch.maxConcurrentNodes <= 16) {
      next.maxConcurrentNodes = patch.maxConcurrentNodes;
    }
    if (typeof patch.upstreamMaxChars === 'number' && Number.isInteger(patch.upstreamMaxChars) && patch.upstreamMaxChars >= 1000 && patch.upstreamMaxChars <= 100000) {
      next.upstreamMaxChars = patch.upstreamMaxChars;
    }
    if (typeof patch.injectUpstreamGitStatus === 'boolean') next.injectUpstreamGitStatus = patch.injectUpstreamGitStatus;
    if (typeof patch.nodeTimeoutMinutes === 'number' && Number.isInteger(patch.nodeTimeoutMinutes) && patch.nodeTimeoutMinutes >= 0 && patch.nodeTimeoutMinutes <= 180) {
      next.nodeTimeoutMinutes = patch.nodeTimeoutMinutes;
    }

    // Code & Worktrees
    if (patch.preferredEditor && VALID_EDITORS.has(patch.preferredEditor)) next.preferredEditor = patch.preferredEditor;
    if (typeof patch.worktreeBranchPrefix === 'string') {
      const sanitized = patch.worktreeBranchPrefix.trim().replace(/[^a-zA-Z0-9._/-]/g, '');
      if (sanitized) next.worktreeBranchPrefix = sanitized.endsWith('/') ? sanitized : `${sanitized}/`;
    }
    if (typeof patch.autoRefreshDiff === 'boolean') next.autoRefreshDiff = patch.autoRefreshDiff;

    // Built-in Preview Browser
    if (typeof patch.browserDefaultUrl === 'string') next.browserDefaultUrl = patch.browserDefaultUrl.trim().slice(0, 500);
    if (patch.browserDefaultViewport && VALID_VIEWPORTS.has(patch.browserDefaultViewport)) {
      next.browserDefaultViewport = patch.browserDefaultViewport;
    }
    if (typeof patch.browserAutoDetectPorts === 'boolean') next.browserAutoDetectPorts = patch.browserAutoDetectPorts;

    return next;
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(this.current, null, 2), 'utf8');
    } catch {
      /* ignore write errors */
    }
  }

  get(): AppSettings {
    return { ...this.current, recentWorkspaces: [...this.current.recentWorkspaces] };
  }

  update(patch: Partial<AppSettings>): AppSettings {
    this.current = this.merge(this.current, patch);
    this.persist();
    return this.get();
  }

  recordWorkspace(dir: string): AppSettings {
    const clean = resolve(dir.trim());
    const next = [clean, ...this.current.recentWorkspaces.filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, 12);
    this.current = { ...this.current, recentWorkspaces: next };
    this.persist();
    return this.get();
  }

  reset(): AppSettings {
    this.current = defaultSettings(this.fallbackWorkspace);
    this.persist();
    return this.get();
  }
}
