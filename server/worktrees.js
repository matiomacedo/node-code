'use strict';
// The other checkouts of a repository, read from its own list in .git/worktrees.
// A folder counts only when both sides say so: the list names the folder, and the
// folder's .git file names its place in the list.
const fs = require('node:fs');
const path = require('node:path');
const { canon } = require('./names');

const MAIN = 'main checkout';

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
// The path that a one-line file in dir holds, which may be relative to dir.
const pathIn = (dir, file) => path.resolve(dir, fs.readFileSync(path.join(dir, file), 'utf8').trim().replace(/^gitdir: /, ''));
const same = (a, b) => realpath(a) === realpath(b);

// The .git folder that all checkouts share. For a worktree it's found through
// its .git file, and only if that repository lists the worktree too.
function commonDir(root) {
  const dotGit = path.join(root, '.git');
  if (fs.statSync(dotGit).isDirectory()) return dotGit;
  const admin = pathIn(root, '.git');
  const common = pathIn(admin, 'commondir');
  if (!same(path.dirname(admin), path.join(common, 'worktrees')) || !same(pathIn(admin, 'gitdir'), dotGit)) return null;
  return realpath(common);
}

// Whether a folder says it is this worktree. One that is gone can't deny it.
function agrees(dir, admin) {
  if (!fs.existsSync(dir)) return true;
  try { return same(pathIn(dir, '.git'), admin); } catch { return false; }
}

// [{name, dir}] of every checkout but root's own, also for one whose folder is
// gone, since late events may name it.
function listWorktrees(root) {
  let common;
  let names = [];
  try { common = commonDir(root); } catch { /* no Git, or a .git file that isn't a worktree's */ }
  if (!common) return [];
  const out = [];
  if (path.basename(common) === '.git') out.push({ name: MAIN, dir: path.dirname(common) });
  try { names = fs.readdirSync(path.join(common, 'worktrees')); } catch { /* none yet */ }
  for (const name of names) {
    const admin = path.join(common, 'worktrees', name);
    try {
      const dir = realpath(path.dirname(pathIn(admin, 'gitdir')));
      if (agrees(dir, admin)) out.push({ name, dir });
    } catch { /* being added or removed */ }
  }
  return out.map((w) => ({ ...w, dir: canon(w.dir) })).filter((w) => !same(w.dir, root));
}

// The branch that a checkout from listWorktrees has out, or its commit when it has
// none; null for one that is gone.
function headOf(root, name) {
  try {
    const common = commonDir(root);
    const text = fs.readFileSync(name === MAIN ? path.join(common, 'HEAD') : path.join(common, 'worktrees', name, 'HEAD'), 'utf8').trim();
    return /^ref: refs\/heads\/\S+$/.test(text) ? text.slice('ref: '.length) : /^[0-9a-f]{40,64}$/.test(text) ? text : null;
  } catch { return null; }
}

const isInside = (dir, p) => p === dir || p.startsWith(dir + path.sep);

// The worktree a path is in: the innermost, as one may be kept inside another.
function worktreeOf(worktrees, p) {
  return worktrees.filter((w) => isInside(w.dir, p))
    .reduce((a, b) => (a && a.dir.length >= b.dir.length ? a : b), null);
}

module.exports = { listWorktrees, headOf, worktreeOf, isInside };
