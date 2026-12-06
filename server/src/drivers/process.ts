import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProviderId } from '../../../shared/types';

export const execFileAsync = promisify(execFile);
const windows = process.platform === 'win32';

const baseEnv = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE',
  'TMP', 'TEMP', 'TMPDIR', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'SYSTEMDRIVE', 'USERPROFILE', 'USERNAME', 'USERDOMAIN',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PUBLIC',
  'HOMEDRIVE', 'HOMEPATH', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
];

const providerEnv: Partial<Record<ProviderId, readonly string[]>> = {
  codex: ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  claude: ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
  cursor: ['CURSOR_API_KEY', 'CURSOR_AGENT_API_KEY'],
  antigravity: ['ANTIGRAVITY_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GENAI_USE_VERTEXAI'],
  copilot: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
  kimi: ['KIMI_API_KEY', 'KIMI_BASE_URL', 'MOONSHOT_API_KEY'],
  qwen: ['QWEN_API_KEY', 'DASHSCOPE_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  kilo: ['KILO_API_KEY'],
  droid: ['FACTORY_API_KEY'],
  auggie: ['AUGMENT_API_TOKEN', 'AUGMENT_API_URL'],
  goose: ['GOOSE_PROVIDER', 'GOOSE_MODEL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY'],
  devin: ['DEVIN_API_KEY'],
  kiro: ['KIRO_API_KEY'],
  amp: ['AMP_API_KEY', 'AMP_URL'],
  opencode: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY'],
};

export function childEnvironment(provider?: ProviderId, source = process.env): NodeJS.ProcessEnv {
  const allowed = new Set([...baseEnv, ...(provider ? providerEnv[provider] ?? [] : [])]);
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => {
    const upper = key.toUpperCase();
    return allowed.has(key) || ((windows || /^(?:https?|all|no)_proxy$/i.test(key)) && allowed.has(upper));
  }));
  if (windows) env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}

export function windowsPowerShell(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, windows ? constants.F_OK : constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function extraSearchDirs(): string[] {
  const home = homedir();
  if (windows) {
    const localApp = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    const roamingApp = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
    return [
      join(localApp, 'agy', 'bin'),
      join(localApp, 'cursor-agent'),
      join(roamingApp, 'npm'),
      join(home, '.local', 'bin'),
      join(home, '.cargo', 'bin'),
    ];
  }
  return [
    join(home, '.local', 'bin'),
    join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
}

export function findBinary(command: string): string | undefined {
  const extensions = windows
    ? [...new Set(['.exe', '.cmd', '.bat', ...(process.env.PATHEXT ?? '').toLowerCase().split(';').filter(Boolean)])]
    : [''];
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => d.replace(/^"|"$/g, '')),
    ...extraSearchDirs(),
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    const key = windows ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const extension of extensions) {
      const path = resolve(dir, command + extension);
      if (isExecutable(path)) return path;
    }
  }
}

function nodeEntrypoint(node: string, entry: string, args: string[]) {
  return { executable: node, args: [entry, ...args], verbatim: false };
}

export function invocation(binaryPath: string, args: string[]) {
  if (!windows || !['.cmd', '.bat'].includes(extname(binaryPath).toLowerCase())) {
    return { executable: binaryPath, args, verbatim: false };
  }

  // Invoke the original npm entry point directly so prompts never pass through cmd.exe.
  const directory = dirname(binaryPath);
  const shim = readFileSync(binaryPath, 'utf8');
  const entry = /"%dp0%[\\/]?(node_modules[\\/][^"\r\n]+?\.(?:[cm]?js|exe))"/i.exec(shim)?.[1];
  if (entry) {
    const path = join(directory, entry);
    if (extname(path).toLowerCase() === '.exe' && isExecutable(path)) {
      return { executable: path, args, verbatim: false };
    }
    const localNode = join(directory, 'node.exe');
    if (isExecutable(path)) return nodeEntrypoint(isExecutable(localNode) ? localNode : process.execPath, path, args);
  }

  // Cursor ships a bundled Node binary and CLI entry point inside its version directory.
  if (basename(binaryPath).toLowerCase() === 'cursor-agent.cmd' && shim.includes('cursor-agent.ps1')) {
    const localNode = join(directory, 'node.exe');
    const localScript = join(directory, 'index.js');
    if (isExecutable(localNode) && isExecutable(localScript)) return nodeEntrypoint(localNode, localScript, args);
    const versions = join(directory, 'versions');
    const locations = readdirSync(versions, { withFileTypes: true })
      .filter((item) => item.isDirectory() && /^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/i.test(item.name))
      .map((item) => item.name)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((name) => join(versions, name));
    for (const location of locations) {
      const node = join(location, 'node.exe');
      const script = join(location, 'index.js');
      if (isExecutable(node) && isExecutable(script)) return nodeEntrypoint(node, script, args);
    }
  }

  const argv = [binaryPath, ...args];
  if (argv.some((arg) => /["&|<>^%!\r\n]/.test(arg))) {
    throw new Error('This Windows batch launcher cannot safely accept these arguments.');
  }
  const command = argv.map((arg) => `"${arg.replace(/\\+$/, '$&$&')}"`).join(' ');
  const cmdExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
  return { executable: cmdExe, args: ['/d', '/v:off', '/s', '/c', `"${command}"`], verbatim: true };
}

export async function execGit(cwd: string, args: string[]): Promise<string> {
  const binary = findBinary('git');
  if (!binary) throw Object.assign(new Error('Git was not found on PATH.'), { code: 'ENOENT' });
  const command = invocation(binary, ['-c', 'core.fsmonitor=false', '--literal-pathspecs', ...args]);
  const { stdout } = await execFileAsync(command.executable, command.args, {
    cwd,
    env: { ...childEnvironment(), GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES },
    windowsHide: true,
    windowsVerbatimArguments: command.verbatim,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

export function spawnProvider(binary: string, args: string[], cwd: string, provider?: ProviderId) {
  const command = invocation(binary, args);
  const env = childEnvironment(provider);
  if (windows && basename(binary).toLowerCase() === 'cursor-agent.cmd' && !env.NODE_COMPILE_CACHE && env.LOCALAPPDATA) {
    env.NODE_COMPILE_CACHE = join(env.LOCALAPPDATA, 'cursor-compile-cache');
  }
  return spawn(command.executable, command.args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: !windows,
    windowsHide: true,
    windowsVerbatimArguments: command.verbatim,
  });
}

export async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (windows) {
    try {
      await execFileAsync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), [
        '/PID', String(pid), '/T', '/F',
      ], { windowsHide: true });
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) throw error;
    }
    return;
  }

  const signalGroup = (signal: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  if (signalGroup('SIGTERM')) {
    await delay(250);
    signalGroup('SIGKILL');
  }
}
