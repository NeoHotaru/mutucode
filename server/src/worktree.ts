import { mkdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { execFileAsync } from './drivers/process';

interface Worktree {
  path: string;
  branch: string;
}

const directoryName = '.nodemesh-worktrees';
const branchFor = (nodeId: string, prefix = 'nodemesh/') => `${prefix.endsWith('/') ? prefix : `${prefix}/`}${nodeId}`;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return stdout;
}

async function repoRoot(cwd: string): Promise<string | undefined> {
  try {
    return resolve((await git(cwd, 'rev-parse', '--show-toplevel')).trimEnd());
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
  const listing = await git(root, 'worktree', 'list', '--porcelain', '-z');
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
  if (previous && !samePath(previous.path, path)) await removeWorktree(nodeId, previous, false);

  const existing = await registeredWorktree(root, path);
  if (existing && existing.branch !== branch) throw new Error(`A different Git worktree is registered at ${path}.`);
  if (!existing) {
    await mkdir(dirname(path), { recursive: true });
    const refs = await git(root, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`);
    const branchExists = refs.split(/\r?\n/).includes(`refs/heads/${branch}`);
    await git(root, 'worktree', 'add', ...(branchExists ? [path, branch] : ['-b', branch, path]));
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
  const existing = await registeredWorktree(root, path);
  if (!existing) return;
  if (existing.branch !== worktree.branch) throw new Error(`The Git branch changed at ${path}.`);
  await git(root, 'worktree', 'remove', ...(force ? ['--force'] : []), path);
}

export async function gitStatus(cwd: string, hasManagedWorktree: boolean): Promise<string | undefined> {
  try {
    const output = (await git(cwd, 'status', '--short')).trimEnd();
    if (!hasManagedWorktree) return output || '(clean)';
    const worktreeOutput = output.split(/\r?\n/).filter((line) => line.trim() !== `?? ${directoryName}/`).join('\n');
    return worktreeOutput || '(clean)';
  } catch {
    return undefined;
  }
}
