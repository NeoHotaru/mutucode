import { mkdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { execGit } from './drivers/process';
import { assertRealPathInside } from './workspace';

interface Worktree {
  path: string;
  branch: string;
}

const directoryName = '.nodemesh-worktrees';
const branchFor = (nodeId: string, prefix = 'nodemesh/') => `${prefix.endsWith('/') ? prefix : `${prefix}/`}${nodeId}`;

async function repoRoot(cwd: string): Promise<string | undefined> {
  try {
    return resolve((await execGit(cwd, ['rev-parse', '--show-toplevel'])).trimEnd());
  } catch (error) {
    const { code, stderr } = error as { code?: string | number; stderr?: string };
    if (code === 'ENOENT' || stderr?.includes('not a git repository')) return undefined;
    throw error;
  }
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function registeredWorktree(root: string, path: string): Promise<Worktree | undefined> {
  const listing = await execGit(root, ['worktree', 'list', '--porcelain', '-z']);
  for (const paragraph of listing.split('\0\0')) {
    const [header, ...fields] = paragraph.split('\0');
    if (!header.startsWith('worktree ') || !samePath(path, header.slice('worktree '.length))) continue;
    const branch = fields.find((field) => field.startsWith('branch refs/heads/'));
    return { path, branch: branch?.slice('branch refs/heads/'.length) ?? '' };
  }
}

export async function ensureWorktree(
  cwd: string,
  nodeId: string,
  previous?: Worktree,
  branchPrefix = 'nodemesh/',
): Promise<(Worktree & { cwd: string }) | undefined> {
  const root = await repoRoot(cwd);
  if (!root) return undefined;
  const path = join(root, directoryName, nodeId);
  const branch = branchFor(nodeId, branchPrefix);
  await assertRealPathInside(root, path, 'parents');
  if (previous && !samePath(previous.path, path)) await removeWorktree(nodeId, previous, false);

  const existing = await registeredWorktree(root, path);
  if (existing && existing.branch !== branch) throw new Error(`A different Git worktree is registered at ${path}.`);
  if (!existing) {
    await mkdir(dirname(path), { recursive: true });
    const refs = await execGit(root, ['for-each-ref', '--format=%(refname)', `refs/heads/${branch}`]);
    const branchExists = refs.split(/\r?\n/).includes(`refs/heads/${branch}`);
    await execGit(root, ['worktree', 'add', ...(branchExists ? [path, branch] : ['-b', branch, path])]);
  }
  return { path, branch, cwd: join(path, relative(root, cwd)) };
}

export async function removeWorktree(nodeId: string, worktree: Worktree, force = true): Promise<void> {
  const path = resolve(worktree.path);
  const branchPrefix = worktree.branch.endsWith(nodeId)
    ? worktree.branch.slice(0, worktree.branch.length - nodeId.length)
    : '';
  if (
    basename(path) !== nodeId
    || basename(dirname(path)) !== directoryName
    || worktree.branch !== branchFor(nodeId, branchPrefix)
  ) {
    throw new Error(`Refusing to remove an unrecognized NodeMesh worktree at ${path}.`);
  }
  const root = dirname(dirname(path));
  await assertRealPathInside(root, path, 'parents');
  const existing = await registeredWorktree(root, path);
  if (!existing) return;
  if (existing.branch !== worktree.branch) throw new Error(`The Git branch changed at ${path}.`);
  await execGit(root, ['worktree', 'remove', ...(force ? ['--force'] : []), path]);
}

const MAX_GIT_STATUS_LINES = 40;

export async function gitStatus(cwd: string, hasManagedWorktree: boolean): Promise<string | undefined> {
  try {
    const output = (await execGit(cwd, ['status', '--short'])).trimEnd();
    const lines = output
      ? output
          .split(/\r?\n/)
          .filter((line) => !hasManagedWorktree || line.trim() !== `?? ${directoryName}/`)
      : [];
    if (lines.length === 0) return '(clean)';
    if (lines.length <= MAX_GIT_STATUS_LINES) return lines.join('\n');
    return `${lines.slice(0, MAX_GIT_STATUS_LINES).join('\n')}\n... (+${lines.length - MAX_GIT_STATUS_LINES} more files)`;
  } catch {
    return undefined;
  }
}
