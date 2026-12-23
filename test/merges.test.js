'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Merges } = require('../server/merges');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString().trim();
const LINES = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n';

// A repository with a file f and the worktrees a and b. is() tells whether a
// worktree's edits of a file are merged.
function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-merges-')));
  const dir = (name) => path.join(base, name);
  fs.mkdirSync(dir('main'));
  fs.writeFileSync(path.join(dir('main'), 'f'), LINES);
  fs.writeFileSync(path.join(dir('main'), '.gitignore'), 'ignored\n');
  git(dir('main'), 'init', '-q', '-b', 'main');
  git(dir('main'), 'add', '.');
  git(dir('main'), 'commit', '-qm', 'one');
  for (const w of ['a', 'b']) git(dir('main'), 'worktree', 'add', '-q', '-b', w, dir(w));
  const merges = new Merges(dir('main'));
  for (const w of ['a', 'b']) merges.see(w);
  const write = (w, file, text) => fs.writeFileSync(path.join(dir(w), file), text);
  const commit = (w) => { git(dir(w), 'add', '-A'); git(dir(w), 'commit', '-qm', `by ${w}`); };
  const is = async (worktree, file = 'f', others = []) => (await merges.merged([{ worktree, file, others }]))[0];
  return { dir, merges, write, commit, is, main: (...args) => git(dir('main'), ...args), at: (w, ...args) => git(dir(w), ...args) };
}

test('an edit is merged once it is committed and the checked-out branch has the commit', async () => {
  const r = setup();
  r.write('a', 'f', `${LINES}a\n`);
  assert.equal(await r.is('a'), false, 'uncommitted');
  r.commit('a');
  assert.equal(await r.is('a'), false, 'unmerged');
  r.main('merge', '-q', 'a');
  assert.equal(await r.is('a'), true);
  r.write('a', 'f', `${LINES}a\nagain\n`);
  assert.equal(await r.is('a'), false, 'edited again');
});

test('new, ignored and deleted files count as uncommitted until they are not', async () => {
  const r = setup();
  fs.mkdirSync(path.join(r.dir('a'), 'dir'));
  r.write('a', 'dir/new', 'n');
  r.write('a', 'ignored', 'n');
  assert.deepEqual([await r.is('a', 'dir/new'), await r.is('a', 'ignored')], [false, false]);
  fs.unlinkSync(path.join(r.dir('a'), 'f'));
  assert.equal(await r.is('a'), false);
  r.commit('a');
  r.main('merge', '-q', '--squash', 'a');
  r.main('commit', '-qm', 'squashed');
  assert.deepEqual([await r.is('a', 'dir/new'), await r.is('a')], [true, true]);
});

test('a squash merge counts, also when the file has moved on since', async () => {
  const r = setup();
  r.write('a', 'f', `${LINES}a\n`);
  r.commit('a');
  r.main('merge', '-q', '--squash', 'a');
  r.main('commit', '-qm', 'squashed');
  r.write('main', 'f', `${LINES}a\nmore\n`);
  r.commit('main');
  assert.equal(await r.is('a'), true);
});

test('an edit that only the other side has is merged for that side', async () => {
  const r = setup();
  r.write('a', 'f', `${LINES}a\n`);
  r.commit('a');
  assert.equal(await r.is('a', 'f', ['b']), false);
  git(r.dir('b'), 'merge', '-q', 'a');
  assert.deepEqual([await r.is('a', 'f', ['b']), await r.is('a')], [true, false]);
});

test('what a merge itself changed counts as an edit', async () => {
  const r = setup();
  r.write('a', 'f', `a\n${LINES}`);
  r.commit('a');
  r.write('main', 'f', `m\n${LINES}`);
  r.commit('main');
  assert.throws(() => r.at('a', 'merge', '-q', 'main'));
  r.write('a', 'f', `both\n${LINES}`);
  r.commit('a');
  assert.equal(await r.is('a'), false);
});

test('a worktree that is gone is judged by its branch', async () => {
  const r = setup();
  r.write('a', 'f', `${LINES}a\n`);
  r.commit('a');
  r.main('worktree', 'remove', r.dir('a'));
  assert.equal(await r.is('a'), false);
  r.main('merge', '-q', 'a');
  assert.equal(await r.is('a'), true);
  r.write('b', 'f', `${LINES}b\n`);
  r.commit('b');
  r.main('worktree', 'remove', r.dir('b'));
  r.main('branch', '-D', 'b');
  assert.equal(await r.is('b'), true, 'nothing is left to merge');
  assert.equal(await r.is('never seen'), false);
});

test('this checkout has its own edits once they are committed', async () => {
  const r = setup();
  r.write('main', 'f', 'm\n');
  assert.equal(await r.is(null), false);
  r.commit('main');
  assert.equal(await r.is(null), true);
});

test('names with accents are found in any form', async () => {
  const r = setup();
  const name = 'ação';
  r.write('a', name, 'x');
  assert.equal(await r.is('a', name), false);
  git(r.dir('a'), '-c', 'core.precomposeunicode=false', 'add', '-A');
  git(r.dir('a'), 'commit', '-qm', 'accents');
  assert.equal(await r.is('a', name), false);
  r.main('merge', '-q', 'a');
  assert.equal(await r.is('a', name), true);
});

test('two worktrees at one commit are each asked about their own files', async () => {
  const r = setup();
  r.write('a', 'f', 'a');
  r.write('a', 'g', 'a');
  r.commit('a');
  r.at('b', 'merge', '-q', 'a');
  const edits = [{ worktree: 'a', file: 'f' }, { worktree: 'b', file: 'g' }];
  assert.deepEqual(await r.merges.merged(edits), [false, false]);
});

test('an edit committed on a branch that the worktree has left is not merged', async () => {
  const r = setup();
  r.write('a', 'f', `${LINES}a\n`);
  r.commit('a');
  r.merges.see('a');
  r.at('a', 'checkout', '-q', '-b', 'other', 'main');
  assert.equal(await r.is('a'), false);
  r.main('merge', '-q', 'a');
  assert.equal(await r.is('a'), true);
});

test('an edit that a paused rebase has not come to is not merged', async () => {
  const r = setup();
  for (const [w, file] of [['a', 'g'], ['a', 'f'], ['main', 'g']]) { r.write(w, file, w); r.commit(w); }
  assert.throws(() => r.at('a', 'rebase', 'main'));
  assert.equal(await r.is('a'), false);
});

test('a branch that Git keeps elsewhere, or has no commit of, is not taken for a deleted one', async () => {
  const r = setup();
  r.write('a', 'f', 'a');
  r.commit('a');
  const { headOf } = require('../server/worktrees');
  fs.writeFileSync(path.join(r.dir('main'), '.git/worktrees/a/HEAD'), 'ref: refs/heads/.invalid\n'); // As with reftable.
  assert.equal(headOf(r.dir('main'), 'a'), 'refs/heads/.invalid');
  const fresh = new Merges(r.dir('main'));
  const edits = [{ worktree: 'a', file: 'h' }];
  fresh.uncommitted = async () => () => false; // Git itself can't read this imitation.
  assert.deepEqual(await fresh.merged(edits), [false]);
});

test('a stashed edit is not merged', async () => {
  const r = setup();
  r.write('a', 'f', `${LINES}a\n`);
  r.write('a', 'new', 'n');
  r.at('a', 'stash', '-u');
  assert.deepEqual([await r.is('a'), await r.is('a', 'new'), await r.is('a', 'other')], [false, false, true]);
  r.at('a', 'stash', 'drop');
  assert.equal(await r.is('a'), true, 'nothing is left to merge');
});

test('an edit committed while Git is being asked is not merged', async () => {
  const r = setup();
  r.write('a', 'f', 'a');
  const { uncommitted } = r.merges;
  r.merges.uncommitted = function late(...args) { r.commit('a'); return uncommitted.apply(this, args); };
  assert.equal(await r.is('a'), false);
});
