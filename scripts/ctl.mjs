import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [action, ...rest] = process.argv.slice(2);
if (!['start', 'stop', 'status'].includes(action)) {
  console.error('Usage: node scripts/ctl.mjs <start|stop|status>');
  process.exit(1);
}

const isWin = process.platform === 'win32';
const script = fileURLToPath(new URL(isWin ? './acquire-ctl.ps1' : './acquire-ctl.sh', import.meta.url));
const command = isWin ? 'powershell.exe' : '/bin/bash';
const args = isWin
  ? ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action, ...rest]
  : [script, action, ...rest];

const result = spawnSync(command, args, { stdio: 'inherit' });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
