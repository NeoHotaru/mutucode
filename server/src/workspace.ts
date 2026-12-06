import { existsSync, realpathSync, statSync } from 'node:fs';
import { lstat, open, readdir, realpath, stat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  FsBrowseEntry,
  FsBrowseResponse,
  GitChangedFile,
  PreviewPortInfo,
  PreviewProbeResult,
  WorkspaceChangesResponse,
  WorkspaceDiffResponse,
  WorkspaceFileContentResponse,
  WorkspaceFileEntry,
  WorkspaceFilesResponse,
} from '../../shared/types';
import { childEnvironment, execFileAsync, execGit as git, findBinary, invocation, windowsPowerShell } from './drivers/process';
import { spawn } from 'node:child_process';

const MAX_BYTES = 200_000;
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  '.nodemesh-worktrees',
  'coverage',
  '__pycache__',
  '.venv',
]);

function isPathInsideRoot(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate === root || candidate.startsWith(prefix);
}

/** Resolve a user/model-supplied path safely inside rootDir; returns null if it escapes or uses git pathspec magic. */
export function resolveInside(rootDir: string, relOrAbs: string): { abs: string; rel: string } | null {
  if (relOrAbs.includes('\0')) return null;
  const trimmed = relOrAbs.trim();
  if (trimmed.startsWith(':')) return null;
  const root = resolve(rootDir);
  const candidate = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(root, relOrAbs || '.');
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  const normalizedRel = rel.split(sep).join('/');
  if (normalizedRel.startsWith(':')) return null;
  if (process.platform === 'win32' && normalizedRel.split('/').some((part) =>
    /[:*?"<>|\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) return null;
  return { abs: candidate, rel: normalizedRel };
}

/** Verify via lstat + realpath that no symlink or Windows junction escapes rootDir. */
export async function assertRealPathInside(
  rootDir: string,
  absTarget: string,
  allowMissing: false | 'leaf' | 'parents' = false,
): Promise<string> {
  const realRoot = await realpath(rootDir);
  const rel = relative(resolve(rootDir), absTarget);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Path escapes workspace.');
  }
  // Walk each segment inside rootDir to catch symlinks and Windows directory junctions
  if (rel) {
    const parts = rel.split(sep).filter(Boolean);
    let cur = resolve(rootDir);
    for (let i = 0; i < parts.length; i += 1) {
      cur = join(cur, parts[i]);
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink()) {
          throw new Error('Symbolic links and junctions are blocked in workspace paths.');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT'
          && (allowMissing === 'parents' || (allowMissing === 'leaf' && i === parts.length - 1))) {
          const realParent = await realpath(dirname(cur));
          if (!isPathInsideRoot(realRoot, realParent)) throw new Error('Path escapes workspace.');
          return join(realParent, ...parts.slice(i));
        }
        throw err;
      }
    }
  }
  const realTarget = await realpath(absTarget);
  if (!isPathInsideRoot(realRoot, realTarget)) {
    throw new Error('Path escapes workspace.');
  }
  return realTarget;
}

export async function getWorkspaceChanges(cwd: string): Promise<WorkspaceChangesResponse> {
  const root = resolve(cwd);
  let inside = false;
  try {
    const out = (await git(root, ['rev-parse', '--is-inside-work-tree'])).trim();
    inside = out === 'true';
  } catch {
    inside = false;
  }
  if (!inside) return { cwd: root, isGit: false, files: [] };

  let branch: string | undefined;
  try {
    branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || undefined;
  } catch {
    branch = undefined;
  }

  let statusOut = '';
  try {
    statusOut = await git(root, ['status', '--porcelain=v1', '-uall']);
  } catch {
    return { cwd: root, isGit: true, branch, files: [] };
  }

  // Collect line-level added/deleted stats from tracked diffs (both unstaged + staged)
  const stats = new Map<string, { added: number; deleted: number }>();
  const addNumstat = (out: string) => {
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
      const deleted = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
      const file = parts.slice(2).join('\t').trim();
      const prev = stats.get(file) ?? { added: 0, deleted: 0 };
      stats.set(file, { added: prev.added + added, deleted: prev.deleted + deleted });
    }
  };
  await Promise.all([
    git(root, ['diff', '--no-ext-diff', '--no-textconv', '--numstat']).then(addNumstat).catch(() => {}),
    git(root, ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--numstat']).then(addNumstat).catch(() => {}),
  ]);

  const files: GitChangedFile[] = [];
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const xy = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    // Handle renames: "old -> new"
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop()!.trim();
    }
    // Strip surrounding quotes git emits for non-ASCII / spaced names
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    const status =
      xy === '??'
        ? '?'
        : xy.includes('D')
        ? 'D'
        : xy.includes('R')
        ? 'R'
        : xy.includes('A')
        ? 'A'
        : 'M';
    const st = stats.get(filePath);
    files.push({
      path: filePath,
      status,
      added: st?.added,
      deleted: st?.deleted,
    });
  }

  return { cwd: root, isGit: true, branch, files: files.slice(0, 200) };
}

export async function getWorkspaceDiff(cwd: string, fileRel: string): Promise<WorkspaceDiffResponse> {
  const root = resolve(cwd);
  const safe = resolveInside(root, fileRel);
  if (!safe || !safe.rel) {
    throw new Error('Invalid file path.');
  }
  // Allow missing leaf (deleted tracked file), but still reject symlinks/junctions on any existing segment
  await assertRealPathInside(root, safe.abs, 'leaf');

  // Try git diff against HEAD first (covers both staged and unstaged changes)
  let diff = '';
  try {
    diff = await git(root, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', safe.rel]);
  } catch {
    try {
      diff = await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--', safe.rel]);
    } catch {
      diff = '';
    }
  }

  if (diff.trim()) {
    const truncated = diff.length > MAX_BYTES;
    return {
      path: safe.rel,
      status: 'M',
      diff: truncated ? diff.slice(0, MAX_BYTES) + '\n... (diff truncated)' : diff,
      truncated,
    };
  }

  // Untracked or brand-new file: synthesize a unified diff preview
  try {
    const { binary, content, truncated } = await readWorkspaceFile(root, safe.rel);
    if (binary) {
      return { path: safe.rel, status: '?', diff: '(Binary file)' };
    }
    const lines = content.split(/\r?\n/);
    const synthetic = [
      `--- /dev/null`,
      `+++ b/${safe.rel}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => `+${l}`),
    ].join('\n');
    return {
      path: safe.rel,
      status: '?',
      diff: synthetic,
      truncated,
    };
  } catch {
    return { path: safe.rel, status: 'M', diff: '' };
  }
}

export async function listWorkspaceFiles(cwd: string, dirRel = ''): Promise<WorkspaceFilesResponse> {
  const root = resolve(cwd);
  const safe = resolveInside(root, dirRel || '.');
  if (!safe) throw new Error('Directory path escapes workspace.');
  await assertRealPathInside(root, safe.abs);

  const dirents = await readdir(safe.abs, { withFileTypes: true });
  const entries: WorkspaceFileEntry[] = [];

  for (const d of dirents) {
    if (d.isSymbolicLink()) continue;
    if (d.isDirectory() && IGNORED_DIRS.has(d.name)) continue;
    const relPath = safe.rel ? `${safe.rel}/${d.name}` : d.name;
    let size: number | undefined;
    if (!d.isDirectory()) {
      try {
        size = (await stat(join(safe.abs, d.name))).size;
      } catch {
        size = undefined;
      }
    }
    entries.push({
      name: d.name,
      relPath,
      isDir: d.isDirectory(),
      size,
    });
  }

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return { cwd: root, dir: safe.rel, entries: entries.slice(0, 400) };
}

export async function readWorkspaceFile(cwd: string, fileRel: string): Promise<WorkspaceFileContentResponse> {
  const root = resolve(cwd);
  const safe = resolveInside(root, fileRel);
  if (!safe || !safe.rel) throw new Error('File path escapes workspace.');
  const realAbs = await assertRealPathInside(root, safe.abs);

  if (!(await stat(realAbs)).isFile()) throw new Error('Path is not a regular file.');
  const handle = await open(realAbs, 'r');
  let buf: Buffer;
  try {
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const { bytesRead } = await handle.read({ buffer });
    buf = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  const binary = buf.subarray(0, 4096).includes(0);
  if (binary) {
    return { path: safe.rel, content: '', truncated: false, binary: true };
  }
  const truncated = buf.length > MAX_BYTES;
  const content = buf.subarray(0, MAX_BYTES).toString('utf8');
  return { path: safe.rel, content, truncated, binary: false };
}

/** List local filesystem drives & subdirectories for the visual Workspace Picker modal. */
export async function browseFilesystem(targetPath?: string): Promise<FsBrowseResponse> {
  const home = homedir();
  const isWin = process.platform === 'win32';
  const drives: string[] = [];
  if (isWin) {
    for (let code = 65; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      if (existsSync(drive)) drives.push(drive);
    }
  } else {
    drives.push('/');
  }

  const resolvedPath = targetPath && targetPath.trim() ? resolve(targetPath.trim()) : home;
  const entries: FsBrowseEntry[] = [];
  try {
    const dirents = await readdir(resolvedPath, { withFileTypes: true });
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      if (d.name.startsWith('$') || d.name === 'System Volume Information' || d.name === 'node_modules') continue;
      entries.push({
        name: d.name,
        path: join(resolvedPath, d.name),
        isDir: true,
      });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  } catch {
    /* unreadable directory returns empty entries */
  }

  const parentDir = dirname(resolvedPath);
  const parent = parentDir !== resolvedPath ? parentDir : null;
  return { path: resolvedPath, parent, homeDir: home, drives, entries: entries.slice(0, 300) };
}

let activeNativePicker: Promise<string | null> | null = null;

/** Open the native OS folder picker dialog (Windows PowerShell FolderBrowserDialog). */
export async function pickNativeFolder(initialDir?: string): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  if (activeNativePicker) return activeNativePicker;
  const start = initialDir && existsSync(initialDir) ? resolve(initialDir) : homedir();
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dlg.Description = "Select Workspace Folder for NodeMesh"',
    '$dlg.ShowNewFolderButton = $true',
    'if ($env:NM_PICK_START_DIR -and (Test-Path -LiteralPath $env:NM_PICK_START_DIR)) { $dlg.SelectedPath = $env:NM_PICK_START_DIR }',
    '$top = New-Object System.Windows.Forms.Form',
    '$top.TopMost = $true',
    '$res = $dlg.ShowDialog($top)',
    'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
  ].join('; ');
  activeNativePicker = execFileAsync(
    windowsPowerShell(),
    ['-NoProfile', '-STA', '-Command', psScript],
    {
      windowsHide: false,
      timeout: 120_000,
      env: { ...childEnvironment(), NM_PICK_START_DIR: start },
    },
  )
    .then(({ stdout }) => {
      const picked = stdout.trim();
      return picked && existsSync(picked) ? picked : null;
    })
    .finally(() => {
      activeNativePicker = null;
    });
  return activeNativePicker;
}

/** Revert a modified or untracked file in a Git workspace. */
export async function revertWorkspaceFile(cwd: string, fileRel: string): Promise<void> {
  const root = resolve(cwd);
  const safe = resolveInside(root, fileRel);
  if (!safe || !safe.rel) throw new Error('File path escapes workspace.');
  const target = await assertRealPathInside(root, safe.abs, 'leaf');
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && !existing.isFile()) throw new Error('Select a regular file to revert.');

  const tracked = (await git(root, ['ls-files', '-z', '--', safe.rel])).split('\0').filter(Boolean);
  if (tracked.length) {
    const gitPath = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
    if (tracked.some((name) => gitPath(name) !== gitPath(safe.rel))) {
      throw new Error('Select a single file to revert.');
    }
    await git(root, ['checkout', 'HEAD', '--', safe.rel]);
  } else {
    await unlink(await assertRealPathInside(root, safe.abs));
  }
}

function resolveDirectEditorExe(cmd: string, bin: string): string | null {
  if (process.platform !== 'win32') return bin;
  if (extname(bin).toLowerCase() === '.exe') return bin;
  const exeName = cmd === 'cursor' ? 'Cursor.exe' : cmd === 'code' ? 'Code.exe' : null;
  if (!exeName) return null;
  const binDir = dirname(bin);
  const candidates = [
    resolve(binDir, '..', exeName),
    resolve(binDir, '..', '..', '..', exeName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Open a workspace file or directory in the user's preferred local editor (Cursor / VS Code / Explorer). */
export async function openInLocalEditor(
  cwd: string,
  fileRel?: string,
  preferred: 'auto' | 'cursor' | 'code' | 'explorer' = 'auto',
): Promise<{ editor: string }> {
  const root = resolve(cwd);
  let target = root;
  if (fileRel) {
    const safe = resolveInside(root, fileRel);
    if (!safe) throw new Error('File path escapes workspace.');
    target = await assertRealPathInside(root, safe.abs);
  }
  const candidates =
    preferred === 'cursor'
      ? ['cursor', 'code']
      : preferred === 'code'
      ? ['code', 'cursor']
      : preferred === 'explorer'
      ? []
      : ['cursor', 'code'];
  for (const cmd of candidates) {
    const bin = findBinary(cmd);
    if (!bin) continue;
    const directExe = resolveDirectEditorExe(cmd, bin);
    if (directExe) {
      const child = spawn(directExe, [target], {
        env: childEnvironment(),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      });
      child.unref();
      return { editor: cmd };
    }
    const invoked = invocation(bin, [target]);
    const child = spawn(invoked.executable, invoked.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: invoked.verbatim,
      env: childEnvironment(),
    });
    child.unref();
    return { editor: cmd };
  }
  if (process.platform === 'win32') {
    const explorer = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
    const child = spawn(explorer, [fileRel ? `/select,${target}` : target], {
      env: childEnvironment(),
      detached: true,
      stdio: 'ignore',
      shell: false,
    });
    child.unref();
    return { editor: 'explorer' };
  }
  throw new Error('No supported editor (cursor / code) found on PATH.');
}

const COMMON_DEV_PORTS = [3000, 3001, 3002, 4000, 4200, 4321, 5000, 5173, 5174, 5175, 8000, 8080, 8888, 9000];

function isLocalPortOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    const finish = (ok: boolean) => {
      sock.destroy();
      done(ok);
    };
    sock.setTimeout(220);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/** Detect active local dev server ports for 1-click preview inside NodeMesh's built-in browser. */
export async function detectLocalDevPorts(): Promise<PreviewPortInfo[]> {
  const results = await Promise.all(
    COMMON_DEV_PORTS.map(async (port) => ((await isLocalPortOpen(port)) ? { port, url: `http://127.0.0.1:${port}` } : null)),
  );
  return results.filter((x): x is PreviewPortInfo => x !== null);
}

/** Probe local development servers. External pages are loaded by the browser directly. */
export async function probePreviewUrl(rawUrl: string): Promise<PreviewProbeResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { url: rawUrl, reachable: false, embeddable: false, reason: 'Invalid URL format.' };
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { url: rawUrl, reachable: false, embeddable: false, reason: 'Only http:// and https:// URLs are supported.' };
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || parsed.username || parsed.password) {
    return { url: rawUrl, reachable: false, embeddable: false, reason: 'Server-side probes are limited to loopback URLs.' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(parsed, { method: 'HEAD', redirect: 'manual', signal: controller.signal });
    const xfo = (res.headers.get('x-frame-options') ?? '').toLowerCase();
    const csp = (res.headers.get('content-security-policy') ?? '').toLowerCase();
    const xfoBlocks = xfo.includes('deny') || xfo.includes('sameorigin');
    const cspMatch = csp.match(/frame-ancestors\s+([^;]+)/);
    const cspBlocks = Boolean(
      cspMatch &&
        !cspMatch[1].includes('*') &&
        !cspMatch[1].includes('127.0.0.1') &&
        !cspMatch[1].includes('localhost'),
    );
    const embeddable = !xfoBlocks && !cspBlocks;
    return {
      url: parsed.toString(),
      reachable: true,
      embeddable,
      status: res.status,
      reason: embeddable
        ? undefined
        : 'This website sends X-Frame-Options / CSP frame-ancestors headers that block embedded browser frames.',
    };
  } catch (err) {
    return {
      url: parsed.toString(),
      reachable: false,
      embeddable: false,
      reason: err instanceof Error ? err.message : 'Unable to reach URL.',
    };
  } finally {
    clearTimeout(timer);
  }
}

// Raster images only — .svg is excluded to prevent same-origin active-content XSS.
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

/** Resolve and validate a local image path for inline media rendering (strictly raster extensions & realpath inside allowed roots). */
export function resolveSafeImagePath(
  rawPath: string,
  allowedRoots: string[],
  baseCwd?: string,
): { absPath: string; mimeType: string } | null {
  let clean = rawPath.trim();
  if (!clean || clean.includes('\0')) return null;
  if (clean.toLowerCase().startsWith('file:///')) {
    try {
      clean = decodeURIComponent(clean.slice(8));
    } catch {
      return null;
    }
    if (process.platform !== 'win32' && !clean.startsWith('/')) clean = `/${clean}`;
  }
  const abs = isAbsolute(clean) ? resolve(clean) : baseCwd ? resolve(baseCwd, clean) : resolve(clean);
  if (!existsSync(abs)) return null;

  let realAbs: string;
  try {
    realAbs = realpathSync.native(abs);
    if (!statSync(realAbs).isFile()) return null;
  } catch {
    return null;
  }

  const ext = extname(realAbs).toLowerCase();
  const mimeType = IMAGE_MIME[ext];
  if (!mimeType) return null;

  const home = homedir();
  const rawRoots = [
    ...allowedRoots,
    join(home, '.codex', 'generated_images'),
    join(home, '.claude'),
    join(home, '.cursor'),
    join(home, '.nodemesh'),
    tmpdir(),
  ];
  const realRoots: string[] = [];
  for (const r of rawRoots) {
    if (!r) continue;
    try {
      realRoots.push(realpathSync.native(resolve(r)));
    } catch {
      // Non-existent root cannot contain an existing file; skipping avoids unresolved casing mismatches on Windows.
    }
  }

  const inside = realRoots.some((root) => isPathInsideRoot(root, realAbs));
  if (!inside) return null;
  return { absPath: realAbs, mimeType };
}
