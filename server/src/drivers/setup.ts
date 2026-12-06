import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProviderAuthStatus, ProviderId, ProviderJobStatus } from '../../../shared/types';
import { childEnvironment, findBinary, killProcessTree, spawnProvider, windowsPowerShell } from './process';

const isWin = process.platform === 'win32';
const jobs = new Map<ProviderId, ProviderJobStatus>();
const activeChildren = new Map<ProviderId, ChildProcess>();

const AUTH_STATE_PATH = join(
  process.env.NODEMESH_DATA_DIR || join(homedir(), '.nodemesh'),
  'provider_auth.json',
);

function readVerifiedAuthMap(): Record<string, { signedInAt: string }> {
  try {
    if (!existsSync(AUTH_STATE_PATH)) return {};
    const parsed = JSON.parse(readFileSync(AUTH_STATE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, { signedInAt: string }>) : {};
  } catch {
    return {};
  }
}

/** Record that a provider completed login with exit code 0 (stores timestamp only, zero secrets). */
function recordVerifiedAuth(providerId: ProviderId): void {
  try {
    const map = readVerifiedAuthMap();
    map[providerId] = { signedInAt: new Date().toISOString() };
    mkdirSync(dirname(AUTH_STATE_PATH), { recursive: true });
    writeFileSync(AUTH_STATE_PATH, JSON.stringify(map, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}

interface InstallRecipe {
  win: { bin: string; args: string[] };
  posix: { bin: string; args: string[] };
  updateArgs?: string[];
}

interface LoginRecipe {
  /** Direct browser-OAuth CLI args (runs silently in background & opens browser / prints OAuth URL). */
  directArgs?: string[];
  /** Interactive TUI login command (launched in a dedicated terminal window so beginners never type commands). */
  terminalArgs?: string[];
}

const INSTALL_RECIPES: Partial<Record<ProviderId, InstallRecipe>> = {
  antigravity: {
    win: { bin: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://antigravity.google/cli/install.ps1 | iex'] },
    posix: { bin: 'sh', args: ['-c', 'curl -fsSL https://antigravity.google/cli/install.sh | bash'] },
    updateArgs: ['update'],
  },
  claude: {
    win: { bin: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code'] },
    posix: { bin: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code'] },
  },
  codex: {
    win: { bin: 'npm', args: ['install', '-g', '@openai/codex'] },
    posix: { bin: 'npm', args: ['install', '-g', '@openai/codex'] },
  },
  cursor: {
    win: { bin: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://cursor.com/install.ps1 | iex'] },
    posix: { bin: 'sh', args: ['-c', 'curl https://cursor.com/install -fsS | bash'] },
  },
  opencode: {
    win: { bin: 'npm', args: ['install', '-g', 'opencode-ai'] },
    posix: { bin: 'npm', args: ['install', '-g', 'opencode-ai'] },
  },
  devin: {
    win: { bin: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://static.devin.ai/cli/setup.ps1 | iex'] },
    posix: { bin: 'sh', args: ['-c', 'curl -fsSL https://cli.devin.ai/install.sh | bash'] },
  },
  kiro: {
    win: { bin: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', "irm 'https://cli.kiro.dev/install.ps1' | iex"] },
    posix: { bin: 'sh', args: ['-c', 'curl -fsSL https://cli.kiro.dev/install | bash'] },
  },
  gemini: {
    win: { bin: 'npm', args: ['install', '-g', '@google/gemini-cli'] },
    posix: { bin: 'npm', args: ['install', '-g', '@google/gemini-cli'] },
  },
  copilot: {
    win: { bin: 'npm', args: ['install', '-g', '@github/copilot'] },
    posix: { bin: 'npm', args: ['install', '-g', '@github/copilot'] },
  },
  kimi: {
    win: { bin: 'uv', args: ['tool', 'install', 'kimi-cli'] },
    posix: { bin: 'uv', args: ['tool', 'install', 'kimi-cli'] },
  },
  qwen: {
    win: { bin: 'npm', args: ['install', '-g', '@qwen-code/qwen-code'] },
    posix: { bin: 'npm', args: ['install', '-g', '@qwen-code/qwen-code'] },
  },
  amp: {
    win: { bin: 'npm', args: ['install', '-g', '@sourcegraph/amp'] },
    posix: { bin: 'npm', args: ['install', '-g', '@sourcegraph/amp'] },
  },
  goose: {
    win: { bin: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://github.com/block/goose/releases/download/stable/download_cli.ps1 | iex'] },
    posix: { bin: 'sh', args: ['-c', 'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash'] },
  },
  droid: {
    win: { bin: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://app.factory.ai/cli/windows | iex'] },
    posix: { bin: 'sh', args: ['-c', 'curl -fsSL https://app.factory.ai/cli | sh'] },
  },
  auggie: {
    win: { bin: 'npm', args: ['install', '-g', '@augmentcode/auggie'] },
    posix: { bin: 'npm', args: ['install', '-g', '@augmentcode/auggie'] },
  },
  kilo: {
    win: { bin: 'npm', args: ['install', '-g', '@kilocode/cli'] },
    posix: { bin: 'npm', args: ['install', '-g', '@kilocode/cli'] },
  },
};

const LOGIN_RECIPES: Partial<Record<ProviderId, LoginRecipe>> = {
  antigravity: { directArgs: ['acp', '--login'] },
  devin: { directArgs: ['auth', 'login'] },
  kiro: { directArgs: ['login'] },
  codex: { directArgs: ['login'] },
  cursor: { directArgs: ['login'] },
  kimi: { directArgs: ['login'] },
  amp: { directArgs: ['login'] },
  auggie: { directArgs: ['login'] },
  kilo: { directArgs: ['auth', 'login'] },
  claude: { terminalArgs: [] },
  opencode: { terminalArgs: ['auth', 'login'] },
  gemini: { terminalArgs: [] },
  qwen: { terminalArgs: [] },
  copilot: { terminalArgs: [] },
  goose: { terminalArgs: ['configure'] },
  droid: { terminalArgs: [] },
};

function readJsonQuiet(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function getProviderSetupCoverage(id: ProviderId): {
  hasInstall: boolean;
  hasLogin: boolean;
  loginMode: 'direct' | 'terminal' | 'none';
} {
  const login = LOGIN_RECIPES[id];
  return {
    hasInstall: Boolean(INSTALL_RECIPES[id]),
    hasLogin: Boolean(login?.directArgs || login?.terminalArgs),
    loginMode: login?.directArgs ? 'direct' : login?.terminalArgs ? 'terminal' : 'none',
  };
}

/** Fast, read-only local authentication status check (never exposes secrets). */
export function detectProviderAuth(
  id: ProviderId,
  available: boolean,
  dynamicModelsCount = 0,
): { authStatus: ProviderAuthStatus; authAccount?: string } {
  if (!available) return { authStatus: 'unauthenticated' };
  const home = homedir();

  switch (id) {
    case 'antigravity': {
      if (dynamicModelsCount > 0) return { authStatus: 'authenticated', authAccount: 'Google account' };
      const oauthCreds =
        existsSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')) ||
        existsSync(join(home, '.gemini', 'antigravity-cli', 'oauth_creds.json')) ||
        existsSync(join(home, '.gemini', 'antigravity-cli', 'credentials.json')) ||
        existsSync(join(home, '.gemini', 'oauth_creds.json'));
      if (oauthCreds) return { authStatus: 'authenticated', authAccount: 'Google account' };
      return { authStatus: 'unauthenticated' };
    }
    case 'claude': {
      const claudeJson = readJsonQuiet(join(home, '.claude.json'));
      const oauth = claudeJson?.oauthAccount as Record<string, unknown> | undefined;
      if (oauth && typeof oauth.emailAddress === 'string') {
        return { authStatus: 'authenticated', authAccount: oauth.emailAddress };
      }
      if (existsSync(join(home, '.claude', '.credentials.json')) || process.env.ANTHROPIC_API_KEY) {
        return { authStatus: 'authenticated' };
      }
      return { authStatus: 'unauthenticated' };
    }
    case 'codex': {
      const auth = readJsonQuiet(join(home, '.codex', 'auth.json'));
      if (auth || process.env.OPENAI_API_KEY) {
        return { authStatus: 'authenticated', authAccount: auth?.auth_mode === 'chatgpt' ? 'ChatGPT Subscription' : undefined };
      }
      return { authStatus: 'unauthenticated' };
    }
    case 'cursor': {
      if (dynamicModelsCount > 0 || existsSync(join(home, '.cursor', 'cli-config.json'))) {
        return { authStatus: 'authenticated', authAccount: 'Cursor account' };
      }
      return { authStatus: 'unknown' };
    }
    case 'opencode': {
      if (
        dynamicModelsCount > 0 ||
        existsSync(join(home, '.local', 'share', 'opencode', 'auth.json')) ||
        existsSync(join(home, '.config', 'opencode', 'opencode.json'))
      ) {
        return { authStatus: 'authenticated' };
      }
      return { authStatus: 'unknown' };
    }
    case 'gemini': {
      if (
        dynamicModelsCount > 0 ||
        existsSync(join(home, '.gemini', 'oauth_creds.json')) ||
        process.env.GEMINI_API_KEY ||
        process.env.GOOGLE_API_KEY ||
        readVerifiedAuthMap()[id]
      ) {
        return { authStatus: 'authenticated' };
      }
      return { authStatus: 'unauthenticated' };
    }
    case 'qwen': {
      if (
        dynamicModelsCount > 0 ||
        existsSync(join(home, '.qwen', 'oauth_creds.json')) ||
        process.env.DASHSCOPE_API_KEY ||
        process.env.QWEN_API_KEY ||
        readVerifiedAuthMap()[id]
      ) {
        return { authStatus: 'authenticated' };
      }
      return { authStatus: 'unknown' };
    }
    case 'copilot': {
      if (
        dynamicModelsCount > 0 ||
        process.env.GITHUB_TOKEN ||
        process.env.GH_TOKEN ||
        existsSync(join(home, '.config', 'gh', 'hosts.yml')) ||
        readVerifiedAuthMap()[id]
      ) {
        return { authStatus: 'authenticated' };
      }
      return { authStatus: 'unknown' };
    }
    case 'kimi': {
      if (
        dynamicModelsCount > 0 ||
        process.env.MOONSHOT_API_KEY ||
        process.env.KIMI_API_KEY ||
        existsSync(join(home, '.kimi', 'config.toml')) ||
        readVerifiedAuthMap()[id]
      ) {
        return { authStatus: 'authenticated' };
      }
      return { authStatus: 'unknown' };
    }
    default: {
      const envHit =
        (id === 'devin' && Boolean(process.env.DEVIN_API_TOKEN || process.env.WINDSURF_API_KEY)) ||
        (id === 'amp' && Boolean(process.env.AMP_API_KEY)) ||
        (id === 'droid' && Boolean(process.env.FACTORY_API_KEY)) ||
        (id === 'auggie' && Boolean(process.env.AUGMENT_API_TOKEN)) ||
        (id === 'kilo' && Boolean(process.env.KILO_API_KEY));
      if (dynamicModelsCount > 0 || envHit || readVerifiedAuthMap()[id]) {
        return { authStatus: 'authenticated' };
      }
      return { authStatus: 'unknown' };
    }
  }
}

export function listProviderJobs(): ProviderJobStatus[] {
  return [...jobs.values()];
}

export function getProviderJob(providerId: ProviderId): ProviderJobStatus | undefined {
  return jobs.get(providerId);
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function extractAuthUrl(text: string): string | undefined {
  const clean = stripAnsi(text);
  const matches = clean.match(/https?:\/\/[^\s"'<>)\]]+/g);
  if (!matches) return undefined;
  return (
    matches.find((u) => /oauth|auth|login|accounts\.google|github\.com\/login|cursor|openai|anthropic|device/i.test(u)) ??
    matches[0]
  );
}

function extractDeviceCode(text: string): string | undefined {
  const clean = stripAnsi(text);
  const match = clean.match(/(?:code|one-time\s+code)[:\s]+([A-Z0-9]{4}-[A-Z0-9]{4})\b/i)
    ?? clean.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
  return match?.[1];
}

/** Run the provider's hardcoded official installer or updater in the background. */
export function startProviderInstall(
  providerId: ProviderId,
  options: { binaryPath?: string; update?: boolean },
  onComplete: () => Promise<void>,
): ProviderJobStatus {
  const existing = jobs.get(providerId);
  if (existing && existing.status === 'running') return existing;

  const recipe = INSTALL_RECIPES[providerId];
  if (!recipe) {
    return {
      providerId,
      action: options.update ? 'update' : 'install',
      status: 'error',
      log: '',
      error: `${providerId} connects directly via API key — no CLI installation required.`,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
  }
  const action: 'install' | 'update' = options.update ? 'update' : 'install';
  const job: ProviderJobStatus = {
    providerId,
    action,
    status: 'running',
    log: '',
    startedAt: new Date().toISOString(),
  };
  jobs.set(providerId, job);

  let child;
  try {
    if (options.update && options.binaryPath && recipe.updateArgs) {
      child = spawnProvider(options.binaryPath, recipe.updateArgs, homedir(), providerId);
    } else {
      const step = isWin ? recipe.win : recipe.posix;
      const resolvedBin = step.bin === 'npm' || step.bin === 'uv' ? findBinary(step.bin) ?? step.bin : step.bin;
      if (resolvedBin.toLowerCase().endsWith('.cmd') || resolvedBin.toLowerCase().endsWith('.bat')) {
        child = spawnProvider(resolvedBin, step.args, homedir());
      } else {
        child = spawn(resolvedBin, step.args, {
          cwd: homedir(),
          env: childEnvironment(),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
        });
      }
    }
  } catch (err) {
    job.status = 'error';
    job.error = err instanceof Error ? err.message : String(err);
    job.finishedAt = new Date().toISOString();
    return job;
  }

  const appendLog = (chunk: string) => {
    job.log = (job.log + stripAnsi(chunk)).slice(-16_000);
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', appendLog);
  child.stderr?.on('data', appendLog);

  const timer = setTimeout(() => {
    if (job.status === 'running') {
      job.status = 'error';
      job.error = 'Installation timed out after 3 minutes.';
      job.finishedAt = new Date().toISOString();
      void killProcessTree(child).catch(() => child.kill());
    }
  }, 180_000);
  timer.unref();

  child.once('error', (err) => {
    clearTimeout(timer);
    job.status = 'error';
    job.error = err.message;
    job.finishedAt = new Date().toISOString();
  });

  child.once('close', (code) => {
    clearTimeout(timer);
    if (job.status !== 'running') return;
    if (code === 0) {
      job.status = 'done';
      job.finishedAt = new Date().toISOString();
      void onComplete().catch(() => {});
    } else {
      job.status = 'error';
      job.error = `Installer exited with code ${code ?? 1}.`;
      job.finishedAt = new Date().toISOString();
    }
  });

  return job;
}

/**
 * Trigger the provider's official sign-in flow:
 * - Direct OAuth CLIs (e.g. `agy acp --login`, `codex login`, `cursor-agent login`) launch automatically,
 *   open the user's browser, capture any printed OAuth URL, and refresh models automatically on completion.
 * - Interactive TUI-only CLIs open a clean dedicated terminal window directly in the login prompt.
 */
export async function startProviderLogin(
  providerId: ProviderId,
  binaryPath: string,
  onComplete: () => Promise<void>,
): Promise<ProviderJobStatus> {
  const existing = jobs.get(providerId);
  if (existing && existing.status === 'running') return existing;

  const recipe = LOGIN_RECIPES[providerId];
  if (!recipe) {
    return {
      providerId,
      action: 'login',
      status: 'error',
      log: '',
      error: `${providerId} uses an API key instead of CLI browser login.`,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
  }
  const job: ProviderJobStatus = {
    providerId,
    action: 'login',
    status: 'running',
    log: '',
    startedAt: new Date().toISOString(),
  };
  jobs.set(providerId, job);

  if (recipe.directArgs) {
    const child = spawnProvider(binaryPath, recipe.directArgs, homedir(), providerId);
    activeChildren.set(providerId, child);
    const onData = (chunk: string) => {
      const clean = stripAnsi(chunk);
      job.log = (job.log + clean).slice(-12_000);
      if (!job.authUrl) {
        const found = extractAuthUrl(clean);
        if (found) job.authUrl = found;
      }
      if (!job.deviceCode) {
        const code = extractDeviceCode(clean);
        if (code) job.deviceCode = code;
      }
      if (/paste|authorization code|enter.*code|press enter/i.test(clean)) {
        job.needsInput = true;
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.stdin?.on('error', () => {});

    const timer = setTimeout(() => {
      if (job.status === 'running') {
        activeChildren.delete(providerId);
        job.status = 'error';
        job.needsInput = false;
        job.error = 'Sign-in timed out after 5 minutes.';
        job.finishedAt = new Date().toISOString();
        void killProcessTree(child).catch(() => child.kill());
      }
    }, 300_000);
    timer.unref();

    child.once('error', (err) => {
      clearTimeout(timer);
      activeChildren.delete(providerId);
      job.status = 'error';
      job.needsInput = false;
      job.error = err.message;
      job.finishedAt = new Date().toISOString();
    });

    child.once('close', (code) => {
      clearTimeout(timer);
      activeChildren.delete(providerId);
      if (job.status !== 'running') return;
      job.needsInput = false;
      if (code === 0) {
        recordVerifiedAuth(providerId);
        job.status = 'done';
        job.finishedAt = new Date().toISOString();
        void onComplete().catch(() => {});
      } else {
        job.status = 'error';
        job.error = job.log.trim().split(/\r?\n/).pop() || `Login exited with code ${code ?? 1}.`;
        job.finishedAt = new Date().toISOString();
      }
    });

    // Give the CLI ~1.4s to either pop the browser / emit an auth URL or fail immediately
    await new Promise<void>((resolve) => {
      const wait = setTimeout(resolve, 1400);
      wait.unref();
      child.once('close', () => {
        clearTimeout(wait);
        resolve();
      });
    });

    return { ...job };
  }

  // Interactive TUI login fallback: launch dedicated OS terminal window running ONLY the official binary
  const args = recipe.terminalArgs ?? [];
  if (isWin) {
    const child = spawn(
      windowsPowerShell(),
      ['-NoProfile', '-Command', `& $env:NM_LOGIN_BIN @($env:NM_LOGIN_ARGS -split ' ' | Where-Object { $_ })`],
      {
        cwd: homedir(),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        shell: false,
        env: {
          ...childEnvironment(providerId),
          NM_LOGIN_BIN: binaryPath,
          NM_LOGIN_ARGS: args.join(' '),
        },
      },
    );
    child.once('close', () => {
      if (job.status === 'running') {
        job.status = 'done';
        job.finishedAt = new Date().toISOString();
        void onComplete().catch(() => {});
      }
    });
    child.unref();
    job.log = 'Opened interactive login window. Complete sign-in there and return here.';
    return { ...job };
  }

  job.status = 'error';
  job.error = `Run "${binaryPath}${args.length ? ` ${args.join(' ')}` : ''}" in your terminal to sign in.`;
  job.finishedAt = new Date().toISOString();
  return { ...job };
}

/** Feed a pasted OAuth authorization code / redirect URL into a running login CLI's stdin. */
export async function submitProviderLoginInput(
  providerId: ProviderId,
  rawInput: string,
): Promise<ProviderJobStatus> {
  const job = jobs.get(providerId);
  const child = activeChildren.get(providerId);
  if (!job || job.status !== 'running' || !child || !child.stdin?.writable) {
    throw new Error('No active sign-in session waiting for a code. Click Sign in again.');
  }
  const clean = rawInput.replace(/[\r\n]+/g, '').trim();
  if (!clean) throw new Error('Authorization code cannot be empty.');

  child.stdin.write(`${clean}\n`);
  job.needsInput = false;

  // Wait up to 2.5s for the CLI to finish exchanging the code & exiting cleanly
  await new Promise<void>((resolve) => {
    const wait = setTimeout(resolve, 2500);
    wait.unref();
    child.once('close', () => {
      clearTimeout(wait);
      resolve();
    });
  });

  return { ...job };
}

/** Cancel a running install or login process cleanly. */
export async function cancelProviderJob(providerId: ProviderId): Promise<void> {
  const job = jobs.get(providerId);
  const child = activeChildren.get(providerId);
  activeChildren.delete(providerId);
  if (child) {
    await killProcessTree(child).catch(() => child.kill());
  }
  if (job && job.status === 'running') {
    job.status = 'error';
    job.needsInput = false;
    job.error = 'Cancelled.';
    job.finishedAt = new Date().toISOString();
  }
}
