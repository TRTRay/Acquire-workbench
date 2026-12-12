import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const files = ['server.js', 'scripts/ctl.mjs', ...['src','public'].flatMap(dir =>
  readdirSync(dir).filter(name => name.endsWith('.js')).sort().map(name => dir + '/' + name))];
for (const file of files) {
  const result = spawnSync(process.execPath,['--check',file],{stdio:'inherit'});
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log('Syntax checked ' + files.length + ' JavaScript files.');
