'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Agents, identify } = require('../server/agents');
const { extract } = require('../server/hook-payload');

const names = (agents) => agents.list().map((a) => a.name);

test('a session without a name gets a number, in the order seen', () => {
  const agents = new Agents();
  agents.see(identify({ session: 'a' }));
  agents.see(identify({ session: 'b' }));
  agents.see(identify({ session: 'a' }));
  assert.deepEqual(names(agents), ['Session 1', 'Session 2']);
});

test('a Claude Code subagent belongs to its session, and two of one type get different names', () => {
  const agents = new Agents();
  agents.see(identify({ session: 's', agent: 'x', agentType: 'Explore' }));
  agents.see(identify({ session: 's', agent: 'y', agentType: 'Explore' }));
  assert.deepEqual(agents.list().map((a) => [a.key, a.name, a.parent, a.index]),
    [['s', 'Session 1', null, 0], ['s/x', 'Explore', 's', 1], ['s/y', 'Explore 2', 's', 2]]);
});

test('an Ana subagent is its own session under its parent, also when the parent is seen later', () => {
  const agents = new Agents();
  agents.see(identify({ session: 'kid', parentSession: 'mum', agentName: 'reviewer' }));
  agents.see(identify({ session: 'mum' }));
  assert.deepEqual(agents.list().map((a) => [a.key, a.name, a.parent]), [['mum', 'Session 1', null], ['kid', 'reviewer', 'mum']]);
});

test('a name and parent that arrive late are taken, and a name then stays', () => {
  const agents = new Agents();
  agents.see(identify({ session: 'kid' }));
  agents.see(identify({ session: 'kid', parentSession: 'mum', agentName: 'reviewer' }));
  agents.see(identify({ session: 'kid', agentName: 'other' }));
  assert.deepEqual([agents.byKey.get('kid').name, agents.byKey.get('kid').parent], ['reviewer', 'mum']);
});

test('agents that name each other or themselves as parent make no loop', () => {
  const agents = new Agents();
  agents.see(identify({ session: 'a', parentSession: 'b' }));
  agents.see(identify({ session: 'b', parentSession: 'a' }));
  agents.see(identify({ session: 'c', parentSession: 'c' }));
  assert.equal(agents.byKey.get('b').parent, null);
  assert.equal(agents.byKey.get('c').parent, null);
  assert.deepEqual([...agents.family('b')].sort(), ['a', 'b']);
});

test('a family holds subagents of subagents', () => {
  const agents = new Agents();
  agents.see(identify({ session: 'b', parentSession: 'a' }));
  agents.see(identify({ session: 'c', parentSession: 'b' }));
  agents.see(identify({ session: 'z' }));
  assert.deepEqual([...agents.family('a')].sort(), ['a', 'b', 'c']);
  assert.ok(agents.isAncestor('a', 'c'));
  assert.ok(!agents.isAncestor('c', 'a'));
});

test('hostile or missing ids and names are cut and cleaned', () => {
  const who = identify({ session: 5, agent: 'a\0b', agentType: `\u202e<img>\n\u0007${'x'.repeat(200)}` });
  assert.equal(who.key, '/ab');
  assert.ok(who.name.startsWith('<img> x'), 'markup is kept as text; the page never reads it as HTML');
  assert.equal(who.name.length, 60);
  assert.equal(identify({}).key, '');
  assert.equal(new Agents().see(identify({ session: '__proto__' })).name, 'Session 1');
});

test('worked keeps the last file through a call without one, and follows the worktree', () => {
  const agents = new Agents();
  agents.see(identify({ session: 'a' }));
  agents.worked('a', { path: 'x.js', worktree: 'w' }, 1);
  agents.worked('a', { worktree: null }, 2);
  const { lastPath, lastAt, worktree } = agents.byKey.get('a');
  assert.deepEqual([lastPath, lastAt, worktree], ['x.js', 2, null]);
});

test('a Copilot subagent started by another belongs to that one, whichever is seen first', () => {
  const raw = (agent, parent) => extract({ session_id: 's', agent_id: agent, agent_type: 'task', parent_agent_id: parent });
  for (const order of [[['outer'], ['inner', 'outer']], [['inner', 'outer'], ['outer']], [['inner'], ['outer'], ['inner', 'outer']]]) {
    const agents = new Agents();
    for (const [agent, parent] of order) agents.see(identify(raw(agent, parent)));
    assert.deepEqual(agents.lineage('s/inner').map((a) => a.key), ['s/inner', 's/outer', 's']);
    assert.equal(agents.byKey.get('s/outer').session, 's');
  }
  assert.equal(identify(raw('x', 'x')).parent, 's');
  assert.equal(identify(raw(undefined, 'x')).parent, null);
});
