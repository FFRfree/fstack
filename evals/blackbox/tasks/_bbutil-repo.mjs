import fs from 'node:fs';
import path from 'node:path';

export function writeFiles(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
}
export const noChanges = (r) => r.added.concat(r.modified, r.removed);
