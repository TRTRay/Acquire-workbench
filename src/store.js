import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export class AtomJsonStore {
  constructor(path) { this.path = path; }
  load(fallback = null) {
    if (!this.path || !existsSync(this.path)) return structuredClone(fallback);
    return JSON.parse(readFileSync(this.path, 'utf8'));
  }
  save(data) {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = this.path + '.' + randomUUID() + '.tmp';
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, this.path);
    } finally { rmSync(temp, { force: true }); }
  }
}
