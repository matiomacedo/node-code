'use strict';
// The Git worktrees of a repository, read from the main checkout's own list in
// .git/worktrees: a folder that only claims to be a worktree is never believed.
const fs = require('node:fs');
const path = require('node:path');

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

// [{name, dir}], also for one whose folder is gone, since late events may name it.
// Empty when root isn't a main checkout.
function listWorktrees(root) {
  const admin = path.join(root, '.git', 'worktrees');
  let names;
  try { names = fs.readdirSync(admin); } catch { return []; }
  const out = [];
  for (const name of names) {
    try {
      const pointer = fs.readFileSync(path.join(admin, name, 'gitdir'), 'utf8').trim();
      if (pointer) out.push({ name, dir: realpath(path.dirname(path.resolve(admin, name, pointer))) });
    } catch { /* being added or removed */ }
  }
  return out;
}

const isInside = (dir, p) => p === dir || p.startsWith(dir + path.sep);

// The worktree a path is in: the innermost, as one may be kept inside another.
function worktreeOf(worktrees, p) {
  return worktrees.filter((w) => isInside(w.dir, p))
    .reduce((a, b) => (a && a.dir.length >= b.dir.length ? a : b), null);
}

module.exports = { listWorktrees, worktreeOf, isInside };
