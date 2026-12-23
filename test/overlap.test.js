'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Overlaps, WINDOW_MS } = require('../server/overlap');

// imports: {file: [what it imports]}; parents: {agent: parent}.
function make({ imports = {}, parents = {} } = {}) {
  const importedBy = (p) => new Set(Object.keys(imports).filter((f) => imports[f].includes(p)));
  const isAncestor = (a, b) => { for (let p = parents[b]; p; p = parents[p]) if (p === a) return true; return false; };
  const o = new Overlaps({ imports: (p) => new Set(imports[p]), importedBy, isAncestor });
  const act = (action) => (agent, path, now = 1, worktree = null) => o.touch({ agent, path, action, worktree }, now);
  return { o, edit: act('edit'), read: act('read') };
}
const brief = (list) => list.map((x) => [x.kind, x.severity, x.agents.join(), x.files.join()]);

test('two agents editing one file is a warning, reported once', () => {
  const { edit, o } = make();
  assert.deepEqual(edit('a', 'f'), []);
  assert.deepEqual(brief(edit('b', 'f', 2)), [['same_file', 'warning', 'b,a', 'f']]);
  assert.deepEqual(edit('a', 'f', 3), []);
  assert.deepEqual(edit('b', 'f', 4), []);
  assert.equal(o.list().length, 1);
});

test('an edit of what another agent read is a note, whichever came first', () => {
  const first = make();
  first.read('a', 'f');
  assert.deepEqual(brief(first.edit('b', 'f')), [['same_file', 'note', 'b,a', 'f']]);
  const second = make();
  second.edit('b', 'f');
  assert.deepEqual(brief(second.read('a', 'f')), [['same_file', 'note', 'b,a', 'f']], 'the one that edited comes first');
});

test('reads alone, and one agent alone, are no overlap', () => {
  const { edit, read } = make({ imports: { g: ['f'] } });
  assert.deepEqual([...read('a', 'f'), ...read('b', 'f'), ...edit('c', 'x'), ...read('c', 'x'), ...edit('c', 'x')], []);
  assert.deepEqual([...edit('d', 'g'), ...edit('d', 'f')].filter((o) => o.kind === 'depends'), []);
});

test('a note is reported again when it becomes a warning, and never falls back', () => {
  const { edit, read, o } = make();
  read('a', 'f');
  edit('b', 'f');
  assert.deepEqual(brief(edit('a', 'f')), [['same_file', 'warning', 'a,b', 'f']]);
  assert.deepEqual(read('a', 'f'), []);
  assert.deepEqual(o.list().map((x) => x.severity), ['warning']);
});

test('a parent reading what its subagent wrote does not count; the other way and two edits do', () => {
  const parents = { kid: 'mum', grandkid: 'kid' };
  const a = make({ parents });
  assert.deepEqual([...a.edit('kid', 'f'), ...a.read('mum', 'f')], []);
  assert.deepEqual([...a.edit('grandkid', 'g'), ...a.read('mum', 'g')], []);
  assert.deepEqual(brief(a.edit('mum', 'f')), [['same_file', 'warning', 'mum,kid', 'f']]);
  const b = make({ parents });
  b.edit('mum', 'f');
  assert.deepEqual(brief(b.read('kid', 'f')), [['same_file', 'note', 'mum,kid', 'f']]);
});

test('edits of a file and of one that imports it directly are a note', () => {
  for (const order of [['a', 'lib', 'b', 'app'], ['b', 'app', 'a', 'lib']]) {
    const { edit } = make({ imports: { app: ['lib'], far: ['app'] } });
    edit(order[0], order[1]);
    assert.deepEqual(brief(edit(order[2], order[3])), [['depends', 'note', 'a,b', 'lib,app']]);
    assert.deepEqual(brief(edit('c', 'far')), [['depends', 'note', 'b,c', 'app,far']], 'not through another file');
  }
});

test('only the last ten minutes count', () => {
  const { edit, o } = make();
  edit('a', 'f', 0);
  assert.deepEqual(edit('b', 'f', WINDOW_MS + 1), []);
  assert.equal(edit('c', 'f', WINDOW_MS + 2).length, 1);
  o.forget(3 * WINDOW_MS);
  assert.equal(o.files.size, 0);
  assert.equal(o.list().length, 1, 'what was found stays listed');
});

test('agents in different worktrees are marked, the main checkout included', () => {
  const { edit } = make();
  edit('a', 'f', 1, 'one');
  assert.equal(edit('b', 'f', 1, 'one')[0].separate, false);
  assert.deepEqual(edit('c', 'f', 1, null).map((x) => x.separate), [true, true]);
});

test('recheck finds files that came to import each other', () => {
  const imports = {};
  const { edit, o } = make({ imports });
  edit('a', 'lib');
  edit('b', 'app');
  assert.deepEqual(o.recheck(2), []);
  imports.app = ['lib'];
  assert.deepEqual(brief(o.recheck(3)), [['depends', 'note', 'a,b', 'lib,app']]);
  assert.deepEqual(o.recheck(4), []);
});

test('the list stays bounded and drops notes before warnings', () => {
  const { edit, read, o } = make();
  edit('a', 'both');
  edit('b', 'both');
  for (let i = 0; i < 500; i++) { read('a', `f${i}`); edit('b', `f${i}`); }
  assert.equal(o.list().length, 300);
  assert.equal(o.list()[0].severity, 'warning');
});

test('thirty agents on a thousand files stay fast', () => {
  const imports = {};
  for (let i = 1; i < 1000; i++) imports[`f${i}`] = ['f0'];
  const { edit } = make({ imports });
  const started = performance.now();
  for (let i = 0; i < 3000; i++) edit(`a${i % 30}`, `f${i % 1000}`, i);
  assert.ok(performance.now() - started < 5000);
});

// Overlaps between worktrees that are over once merged.
const over = (o, isMerged) => {
  const open = o.unmerged();
  return o.merged(open.map((x) => ({ ...x, merged: isMerged(x) })), 100);
};

test('an overlap between worktrees is over once the edits of one side are merged', () => {
  const { edit, o } = make();
  edit('a', 'f', 1, 'one');
  edit('b', 'f', 2, 'two');
  assert.deepEqual(o.unmerged().map(({ worktree, file, others }) => [worktree, file, others]), [['two', 'f', ['one']], ['one', 'f', ['two']]]);
  assert.deepEqual(over(o, () => false), []);
  assert.deepEqual(over(o, (x) => x.worktree === 'one').map((x) => [x.files[0], x.endedAt]), [['f', 100]]);
  assert.deepEqual([o.unmerged(), o.list().map((x) => x.endedAt)], [[], [100]], 'kept for the replay');
});

test('after that only a new edit of the merged side is an overlap again', () => {
  const { edit, o } = make();
  edit('a', 'f', 1, 'one');
  edit('b', 'f', 2, 'two');
  over(o, (x) => x.worktree === 'one');
  assert.deepEqual(edit('b', 'f', 200, 'two'), [], 'the edits of the other are merged');
  const again = edit('a', 'f', 300, 'one');
  assert.deepEqual(brief(again), [['same_file', 'warning', 'a,b', 'f']]);
  assert.equal(again[0].endedAt, undefined);
});

test('what was only read needs the edit to be merged; one checkout has nothing to merge', () => {
  const { edit, read, o } = make({ imports: { app: ['lib'] } });
  edit('a', 'f', 1, 'one');
  read('b', 'f', 1, 'two');
  edit('a', 'g', 1, 'one');
  edit('c', 'g', 1, 'one');
  assert.deepEqual(o.unmerged().map((x) => [x.worktree, x.file]), [['one', 'f']]);
  edit('a', 'lib', 1, 'one');
  edit('b', 'app', 1, null);
  assert.deepEqual(o.unmerged().slice(1).map((x) => [x.worktree, x.file, x.others]), [['one', 'lib', [null]], [null, 'app', ['one']]]);
});

test('an agent that goes on in another worktree is judged there', () => {
  const { edit, o } = make();
  edit('a', 'f', 1, 'one');
  edit('b', 'f', 2, null);
  edit('a', 'f', 3, 'three');
  assert.deepEqual(o.unmerged().map((x) => x.worktree), [null, 'three']);
});
