'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { listWorktrees } = require('../server/worktrees');
const { RepoIndex } = require('../server/repo-index');
const { pickServer } = require('../server/registry');
const { normalize } = require('../server/normalize');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', ...args], { cwd, stdio: 'pipe' });

// A repo with a worktree outside it and one inside.
function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-wt-')));
  const root = path.join(base, 'main');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a.js'), 'a');
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'one');
  const outside = path.join(base, 'trees', 'fix-login');
  const inside = path.join(root, '.claude/worktrees/speed');
  git(root, 'worktree', 'add', '-q', '-b', 'one', outside);
  git(root, 'worktree', 'add', '-q', '-b', 'two', inside);
  const index = new RepoIndex(root);
  index.add('src/a.js', { size: 1, mtimeMs: 1 });
  index.worktrees = listWorktrees(root);
  return { base, root, outside, inside, index };
}

test('worktrees are listed by name, and none for a worktree itself or a folder without Git', () => {
  const { base, root, outside, inside } = setup();
  assert.deepEqual(listWorktrees(root).sort((a, b) => a.name.localeCompare(b.name)),
    [{ name: 'fix-login', dir: outside }, { name: 'speed', dir: inside }]);
  assert.deepEqual(listWorktrees(outside), []);
  assert.deepEqual(listWorktrees(base), []);
});

test('a path in a worktree is the same file in the main checkout', () => {
  const { base, outside, inside, index } = setup();
  assert.deepEqual(index.resolve('src/a.js', outside), { rel: 'src/a.js', kind: 'file', worktree: 'fix-login' });
  assert.deepEqual(index.resolve(path.join(inside, 'src/a.js')), { rel: 'src/a.js', kind: 'file', worktree: 'speed' });
  assert.deepEqual(index.resolve('src/new.js', outside), { rel: 'src/new.js', kind: null, worktree: 'fix-login' });
  assert.deepEqual(index.resolve('.', outside), { rel: '.', kind: 'dir', worktree: 'fix-login' });
  fs.symlinkSync(outside, path.join(base, 'link'));
  assert.deepEqual(index.resolve('src/a.js', path.join(base, 'link')), { rel: 'src/a.js', kind: 'file', worktree: 'fix-login' });
  assert.equal(index.resolve('src/a.js').worktree, null);
  assert.equal(index.resolve(`${outside}-2/src/a.js`).rel, null, 'a folder whose name only starts the same');
});

test('a folder that claims to be a worktree of the repo is not believed', () => {
  const { base, root, index } = setup();
  const fake = path.join(base, 'fake');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, '.git'), `gitdir: ${root}/.git/worktrees/fix-login\n`);
  assert.equal(index.resolve('src/a.js', fake).rel, null);
});

test('a worktree whose folder is gone still maps, for events that come late', () => {
  const { root, outside, index } = setup();
  fs.rmSync(outside, { recursive: true });
  index.worktrees = listWorktrees(root);
  assert.deepEqual(index.resolve('src/a.js', outside), { rel: 'src/a.js', kind: 'file', worktree: 'fix-login' });
});

test('a symlink leads to the file it names, or out of the repo', () => {
  const { base, root, index } = setup();
  fs.symlinkSync(path.join(root, 'src'), path.join(root, 'alias'));
  fs.writeFileSync(path.join(base, 'secret.txt'), 'x');
  fs.symlinkSync(base, path.join(root, 'out'));
  assert.equal(index.resolve('alias/a.js').rel, 'src/a.js');
  assert.equal(index.resolve('alias/new.js').rel, 'src/new.js');
  assert.equal(index.resolve('out/secret.txt').rel, null);
});

test('a call in a worktree goes to the main checkout, unless the worktree has its own server', () => {
  const { root, outside, inside } = setup();
  const main = { root };
  assert.equal(pickServer([main], [path.join(outside, 'src/a.js')]), main);
  assert.equal(pickServer([main], [path.join(inside, 'src/a.js')]), main);
  for (const own of [{ root: outside }, { root: inside }]) {
    for (const servers of [[main, own], [own, main]]) assert.equal(pickServer(servers, [path.join(own.root, 'src/a.js')]), own);
  }
  assert.equal(pickServer([main], [`${outside}-2/x`]), null);
});

test('an edit in a worktree is an edit of the file with the worktree named, new files too', () => {
  const { outside, index } = setup();
  const edit = (file) => normalize({ event: 'PostToolUse', tool: 'Write', id: '1', session: 's', cwd: '/', filePath: path.join(outside, file), created: true }, index);
  const e = edit('src/a.js');
  assert.deepEqual([e.worktree, e.label, e.targets[0].path], ['fix-login', 'src/a.js', 'src/a.js']);
  assert.deepEqual(edit('src/new.js').touches, [{ path: 'src/new.js', action: 'edit', worktree: 'fix-login' }]);
  assert.deepEqual(edit('src/new.js').targets, [], 'the map shows the main checkout, which has no such file');
});
