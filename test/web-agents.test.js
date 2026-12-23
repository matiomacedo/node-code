'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

let web, THEMES;
test.before(async () => {
  web = await import('../web/agents.js');
  ({ THEMES } = await import('../web/theme.js'));
});

const ev = (ts, agent, path, over) => ({ ts, agent, kind: 'edit', paths: [path], pulses: [{ path, status: 'editing' }], ...over });
const agent = (key, index, parent = null) => ({ key, index, parent, name: key });
const plain = (work) => [...work].map(([p, keys]) => [p, [...keys]]);

test('each theme has every agent color, and thirty agents all look different', () => {
  for (const t of Object.values(THEMES)) assert.equal(new Set(t.agents).size, web.AGENT_COLORS);
  const looks = new Set(Array.from({ length: 30 }, (_, i) => JSON.stringify(web.agentStyle(i))));
  assert.equal(looks.size, 30);
  assert.deepEqual(web.agentStyle(30), web.agentStyle(0));
});

test('agents are at work on a file for a while after a call, and during it', () => {
  const events = [ev(1000, 'a', 'x'), ev(2000, 'b', 'x'), ev(3000, 'b', 'y'), ev(3000, 'c', 'z', { kind: 'search' })];
  assert.deepEqual(plain(web.workAt(events, 3000)), [['x', ['a', 'b']], ['y', ['b']]], 'a search is not work on a file');
  assert.deepEqual(plain(web.workAt(events, 2000)), [['x', ['a', 'b']]], 'a replay shows no later work');
  assert.deepEqual(plain(web.workAt(events, web.WORK_MS + 2500)), [['y', ['b']]]);
  assert.deepEqual(plain(web.workAt([], 9e9, [{ agent: 'a', paths: ['x'] }])), [['x', ['a']]]);
});

test('lastWorkAt gives the last time, and the last file even if a search came after', () => {
  const events = [ev(1, 'a', 'x'), ev(2, 'b', 'y'), ev(3, 'a', 'src', { kind: 'search' }), ev(9, 'a', 'z')];
  assert.deepEqual([...web.lastWorkAt(events, 5)], [['a', { path: 'x', ts: 3 }], ['b', { path: 'y', ts: 2 }]]);
  assert.equal(web.lastWorkAt(events, 0).size, 0);
});

test('the tree lists subagents under their parent, and an unknown parent makes no gap', () => {
  const list = [agent('a', 0), agent('b', 1), agent('a1', 2, 'a'), agent('a11', 3, 'a1'), agent('lost', 4, 'nobody')];
  assert.deepEqual(web.agentTree(list).map((r) => [r.agent.key, r.depth]), [['a', 0], ['a1', 1], ['a11', 2], ['b', 0], ['lost', 0]]);
  assert.deepEqual([...web.familyOf(list, 'a')], ['a', 'a1', 'a11']);
  assert.deepEqual([...web.familyOf(list, 'b')], ['b']);
  assert.equal(web.familyOf(list, 'gone').size, 0);
});

test('an overlap says who did what, and what different worktrees mean', () => {
  const say = (o) => web.overlapText({ agents: ['a', 'b'], files: ['src/lib.js'], kind: 'same_file', severity: 'warning', separate: false, ...o }, (k) => k.toUpperCase());
  assert.deepEqual(say({}), { title: 'src/lib.js', what: 'A and B both edited it.' });
  assert.match(say({ separate: true }).what, /different worktrees, so this will conflict when merged/);
  assert.equal(say({ severity: 'note' }).what, 'A edited it and B read it.');
  assert.deepEqual(say({ kind: 'depends', severity: 'note', files: ['src/lib.js', 'app.js'] }),
    { title: 'app.js imports src/lib.js', what: 'A edited lib.js and B edited app.js.' });
});

test('ago is short', () => {
  assert.deepEqual([500, 42000, 61000, 3600000 * 2.5].map(web.ago), ['now', '42 s ago', '1 min ago', '2 h ago']);
});
