'use strict';
// Which edits made in the other checkouts are still only there. An edit is merged
// into a branch once it is committed and that branch has the commits, or once had
// the same content of the file, as after a squash. Reads Git's state only when
// asked; the owner decides how often.
const fs = require('node:fs');
const { git, gitStatus } = require('./git');
const { listWorktrees, headOf } = require('./worktrees');
const { canon } = require('./names');

const LIMITS = { timeout: 5000, maxBuffer: 16 * 1024 * 1024 };
const LOG = ['log', '--format=', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
const isNone = (id) => /^0+$/.test(id); // How Git writes the content of a deleted file.

const split = (out) => out.split('\0').filter(Boolean);
// A name may be stored with decomposed accents, which Git doesn't take for the same.
const pathspec = (files) => ['--', ...new Set([...files].flatMap((f) => (canon(f.normalize('NFD')) === f ? [f, f.normalize('NFD')] : [f])))];

class Merges {
  constructor(root) {
    this.root = root;
    this.heads = new Map(); // worktree -> its branch, or commit, when last seen
  }

  // Remembers a worktree's branch, to know it when the worktree has been removed.
  see(worktree) {
    const head = headOf(this.root, worktree);
    if (head) this.heads.set(worktree, head);
  }

  // Checkout -> its commit; null for one that is gone together with its branch,
  // undefined for one that Git can't tell of. The key null is this checkout.
  async commits(worktrees) {
    const out = new Map();
    for (const w of new Set([null, ...worktrees])) {
      if (w !== null) this.see(w);
      out.set(w, await this.commitOf(w === null ? 'HEAD' : this.heads.get(w)));
    }
    return out;
  }

  async commitOf(head) {
    if (!head) return undefined;
    try {
      return (await git(this.root, ['rev-parse', '--verify', '-q', `${head}^{commit}`], LIMITS)).trim();
    } catch (err) {
      return err.code === 1 ? null : undefined;
    }
  }

  // Where a worktree's branch left this checkout's, or null.
  async baseOf(worktree) {
    const commits = await this.commits([worktree]);
    if (!commits.get(null) || !commits.get(worktree)) return null;
    return git(this.root, ['merge-base', commits.get(null), commits.get(worktree)], LIMITS).then((s) => s.trim(), () => null);
  }

  // For edits [{worktree, file, others}] tells of each whether it is merged into
  // this checkout's branch or that of one of the others. commits is from commits().
  // Throws when Git can't tell.
  async merged(edits, commits) {
    const files = new Map(); // worktree -> its files
    for (const { worktree, file } of edits) {
      if (!files.has(worktree)) files.set(worktree, new Set());
      files.get(worktree).add(file);
    }
    const dirs = new Map([[null, this.root], ...listWorktrees(this.root).map((w) => [w.name, w.dir])]);
    const uncommitted = new Map();
    for (const [w, names] of files) uncommitted.set(w, await this.uncommitted(dirs.get(w), names));
    const known = new Map();
    const lacks = (worktree, from, into) => {
      const key = `${from} ${into} ${worktree}`;
      if (!known.has(key)) known.set(key, this.lacking(from, into, files.get(worktree)));
      return known.get(key);
    };
    const out = [];
    for (const { worktree, file, others = [] } of edits) {
      const from = commits.get(worktree);
      const settled = from !== undefined && !uncommitted.get(worktree)(file);
      let done = settled && from === null;
      for (const into of new Set([null, ...others])) {
        if (done || !settled || !commits.get(into)) continue;
        done = !(await lacks(worktree, from, commits.get(into))).has(file);
      }
      out.push(done);
    }
    return out;
  }

  // Tells of a file whether its folder has it other than committed. What was in a
  // folder that is gone is gone too.
  async uncommitted(dir, files) {
    if (!dir || !fs.existsSync(dir)) return () => false;
    const out = await gitStatus(dir, ['--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignored', ...pathspec(files)], LIMITS);
    const names = split(out).map((line) => canon(line.slice(3)));
    return (file) => names.some((n) => n === file || (n.endsWith('/') && file.startsWith(n)));
  }

  // Those of the files that commits of from changed and into never had like that.
  async lacking(from, into, files) {
    if (from === into) return new Set();
    const changed = new Set(split(await git(this.root, [...LOG, '-c', '--name-only', from, `^${into}`, ...pathspec(files)], LIMITS)).map(canon));
    if (!changed.size) return changed;
    const blobs = new Map(split(await git(this.root, ['ls-tree', '-z', '--full-tree', from, ...pathspec(changed)], LIMITS))
      .map((line) => [canon(line.slice(line.indexOf('\t') + 1)), line.split(/[ \t]/)[2]]));
    const had = split(await git(this.root, [...LOG, '--raw', '--no-abbrev', into, `^${from}`, ...pathspec(changed)], LIMITS));
    for (let i = 0; i + 1 < had.length; i += 2) {
      const file = canon(had[i + 1]);
      const id = had[i].split(' ')[3];
      if (blobs.has(file) ? id === blobs.get(file) : isNone(id)) changed.delete(file);
    }
    return changed;
  }
}

module.exports = { Merges };
