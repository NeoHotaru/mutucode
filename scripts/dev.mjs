import { spawn } from 'node:child_process';
import path from 'node:path';

const isWin = process.platform === 'win32';
const binDir = path.resolve(process.cwd(), 'node_modules', '.bin');
const tsxBin = path.join(binDir, isWin ? 'tsx.cmd' : 'tsx');
const viteBin = path.join(binDir, isWin ? 'vite.cmd' : 'vite');

// Run backend without file-watching so agents editing project files never abort active runs.
const server = spawn(tsxBin, ['server/src/index.ts'], {
  stdio: 'inherit',
  shell: isWin,
});

const web = spawn(viteBin, ['--config', 'web/vite.config.ts', '--host', '127.0.0.1'], {
  stdio: 'inherit',
  shell: isWin,
});

function shutdown() {
  server.kill();
  web.kill();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
