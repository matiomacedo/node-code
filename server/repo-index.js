'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { worktreeOf, isInside } = require('./worktrees');
const { canon } = require('./names');

// The set of files shown as nodes, and the mapping from any hook path to a node.
class RepoIndex {
  constructor(root) {
    this.root = root;
    this.files = new Map();
    this.dirs = new Map([['.', 1]]);
    this.lower = new Map();
    this.worktrees = []; // From listWorktrees; the owner keeps it current.
    this.elsewhere = new Set(); // Files of worktrees that would have a node if this checkout had them.
  }

  add(rel, meta) {
    const isNew = !this.files.has(rel);
    this.files.set(rel, meta);
    if (!isNew) return false;
    this.lower.set(rel.toLowerCase(), rel);
    for (let d = path.posix.dirname(rel); d !== '.'; d = path.posix.dirname(d)) {
      const n = this.dirs.get(d) || 0;
      this.dirs.set(d, n + 1);
      if (!n) this.lower.set(d.toLowerCase(), d);
    }
    return true;
  }

  remove(rel) {
    if (!this.files.delete(rel)) return false;
    this.lower.delete(rel.toLowerCase());
    for (let d = path.posix.dirname(rel); d !== '.'; d = path.posix.dirname(d)) {
      const n = this.dirs.get(d) - 1;
      if (n) this.dirs.set(d, n);
      else { this.dirs.delete(d); this.lower.delete(d.toLowerCase()); }
    }
    return true;
  }

  relative(abs) {
    if (abs === this.root) return '.';
    if (!isInside(this.root, abs)) return null;
    return abs.slice(this.root.length + 1).split(path.sep).join('/');
  }

  // Returns {rel, kind, worktree} where rel is null outside the repo and kind is
  // 'file', 'dir', or null for a path in the repo that has no node. A path in a
  // worktree of the repo gives the same place in this checkout, and its name.
  resolve(p, cwd) {
    const abs = path.resolve(cwd || this.root, p);
    const plain = this.locate(abs);
    if (plain.kind) return plain;
    // A symlink may lead to a file that has a node, or out of the repo.
    return this.locate(realpathOfDeepestExisting(abs));
  }

  locate(place) {
    const abs = canon(place);
    const around = worktreeOf(this.worktrees, abs);
    // This checkout may itself be inside another one.
    const tree = around && isInside(around.dir, this.root) && isInside(this.root, abs) ? null : around;
    const rel = this.relative(tree ? path.join(this.root, path.relative(tree.dir, abs)) : abs);
    const worktree = tree ? tree.name : null;
    if (rel === null) return { rel: null, kind: null, worktree };
    const known = this.kindOf(rel);
    if (known) return { rel, kind: known, worktree };
    const canonical = this.lower.get(rel.toLowerCase());
    return canonical ? { rel: canonical, kind: this.kindOf(canonical), worktree } : { rel, kind: null, worktree };
  }

  kindOf(rel) {
    if (this.files.has(rel)) return 'file';
    return this.dirs.has(rel) ? 'dir' : null;
  }
}

// Handles symlinked prefixes such as macOS /tmp -> /private/tmp, including for
// files that do not exist yet.
function realpathOfDeepestExisting(abs) {
  let dir = abs;
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(dir), ...rest);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return abs;
      rest.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

module.exports = { RepoIndex, realpathOfDeepestExisting };
