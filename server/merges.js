'use strict';
// Which edits made in the other checkouts are still only there. An edit is merged
// into a branch once it is committed and that branch has the commits, or once had
// the same content of the file, as after a squash. Reads Git's state only when
// asked; the owner decides how often.
const fs = require('node:fs');
const path = require('node:path');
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
    this.heads = new Map(); // worktree -> the branches it had out, or commit, the present one last
    this.since = Math.floor(Date.now() / 1000); // Older stashes hold no edit that was seen.
  }

  // Remembers a worktree's branch, to know it when the worktree has been removed or
  // has another one out: the edits made on it are still there. Returns the present one.
  see(worktree) {
    const head = headOf(this.root, worktree);
    if (!head) return null;
    const branches = (this.heads.get(worktree) || []).filter((h) => h !== head && h.startsWith('refs/'));
    this.heads.set(worktree, [...branches, head]);
    return head;
  }

  // Checkout -> the commits of its branches, the present one last; none for one that
  // is gone together with them, undefined for one that Git can't tell of. The key
  // null is this checkout.
  async commits(worktrees) {
    const out = new Map();
    for (const w of new Set([null, ...worktrees])) {
      const head = w === null ? 'HEAD' : this.see(w);
      out.set(w, await this.commitsOf(w === null ? [head] : this.heads.get(w), head));
    }
    return out;
  }

  async commitsOf(heads, present) {
    if (!heads) return undefined;
    const found = [];
    for (const head of heads) {
      const commit = await this.commitOf(head);
      // A branch that is out has no commit yet, or is kept where headOf can't look.
      if (commit === undefined || (commit === null && head === present)) return undefined;
      if (commit) found.push(commit);
    }
    return found;
  }

  // Null for a branch that is gone, undefined when Git can't tell.
  async commitOf(head) {
    try {
      return (await git(this.root, ['rev-parse', '--verify', '-q', `${head}^{commit}`], LIMITS)).trim();
    } catch (err) {
      return err.code === 1 ? null : undefined;
    }
  }

  // Where a worktree's branch left this checkout's, or null.
  async baseOf(worktree) {
    const commits = await this.commits([worktree]);
    const [here, there] = [null, worktree].map((w) => commits.get(w)?.at(-1));
    if (!here || !there) return null;
    return git(this.root, ['merge-base', here, there], LIMITS).then((s) => s.trim(), () => null);
  }

  // What else than commits tells whether edits are merged, as they can be stashed or
  // thrown away: the last stash, and when each file was written in its checkout.
  async traces(edits) {
    const dirs = this.dirs();
    return [await this.commitOf('refs/stash'), ...edits.map(({ worktree, file }) => {
      const dir = dirs.get(worktree);
      return (dir && fs.statSync(path.join(dir, file), { throwIfNoEntry: false })?.mtimeMs) ?? null;
    })];
  }

  dirs() {
    return new Map([[null, this.root], ...listWorktrees(this.root).map((w) => [w.name, w.dir])]);
  }

  // For edits [{worktree, file, others}] tells of each whether it is merged into
  // this checkout's branch or that of one of the others.
  // Throws when Git can't tell.
  async merged(edits) {
    const files = new Map(); // worktree -> its files
    for (const { worktree, file } of edits) {
      if (!files.has(worktree)) files.set(worktree, new Set());
      files.get(worktree).add(file);
    }
    const dirs = this.dirs();
    const uncommitted = new Map();
    for (const [w, names] of files) uncommitted.set(w, await this.uncommitted(dirs.get(w), names));
    const stashed = await this.stashed(edits.map((e) => e.file));
    // Only now, as an edit committed after this would else be in neither.
    const commits = await this.commits(edits.flatMap((e) => [e.worktree, ...(e.others || [])]).filter((w) => w !== null));
    const known = new Map();
    const lacks = (worktree, from, into) => {
      const key = `${from} ${into} ${worktree}`;
      if (!known.has(key)) known.set(key, this.lacking(from, into, files.get(worktree)));
      return known.get(key);
    };
    const out = [];
    for (const { worktree, file, others = [] } of edits) {
      const from = commits.get(worktree);
      const settled = from !== undefined && !uncommitted.get(worktree)(file) && !stashed.has(file);
      let done = settled && !from.length;
      for (const into of new Set([null, ...others].map((w) => commits.get(w)?.at(-1)))) {
        if (done || !settled || !into) continue;
        done = true;
        for (const commit of from) done &&= !(await lacks(worktree, commit, into)).has(file);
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

  // Those of the files that are in a stash, of whichever checkout: all share them.
  async stashed(files) {
    if ((await this.commitOf('refs/stash')) === null) return new Set();
    const stashes = split(await git(this.root, ['log', '-g', '-z', `--since=@${this.since}`, '--format=%H %P', 'refs/stash'], LIMITS));
    if (!stashes.length) return new Set();
    // The third parent, if any, holds the untracked files.
    const commits = stashes.map((line) => line.split(' ')).flatMap(([id, , , untracked]) => (untracked ? [id, untracked] : [id]));
    return new Set(split(await git(this.root, [...LOG, '--no-walk', '--first-parent', '-m', '--root', '--name-only', ...commits, ...pathspec(files)], LIMITS)).map(canon));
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
