'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { App } = require('../server/main');

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function setup(t, files = { 'a.ts': 'a', 'b.ts': 'b' }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-app-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-app-data-'));
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), text);
  const app = new App(root, data);
  await app.init();
  t.after(() => { clearTimeout(app.syncTimer); clearTimeout(app.rescanTimer); clearTimeout(app.mergeTimer); return app.worker.terminate(); });
  return { app, root };
}

const copy = (m) => new Map([...m].map(([k, v]) => [k, { ...v }]));
const client = () => {
  const writes = [];
  return { writes, write: (s) => writes.push(s), writeHead() {}, on() {}, end() {} };
};
const events = (c, name) => c.writes.filter((w) => w.startsWith(`event: ${name}\n`))
  .map((w) => JSON.parse(w.slice(w.indexOf('data: ') + 6)));

const finishedBash = (app, id) => app.state.apply({ id, phase: 'end', tool: 'Bash', kind: 'bash', session: 's', label: 'x', targets: [] }, 1);

test('a file created while a scan runs is not removed by the stale result', async (t) => {
  const { app, root } = await setup(t);
  const stale = copy(app.index.files);
  const scan = deferred();
  app.scan = () => scan.promise;
  const running = app.rescan();
  fs.writeFileSync(path.join(root, 'new.ts'), 'n');
  await app.refreshFile(path.join(root, 'new.ts'), root);
  scan.resolve({ files: stale });
  await running;
  assert.ok(app.index.files.has('new.ts'));
});

test('an edit made while a scan runs is not credited to Bash or rolled back', async (t) => {
  const { app, root } = await setup(t);
  finishedBash(app, 'b1');
  app.commands.ends({ id: 'b1', agent: 's' });
  const stale = copy(app.index.files);
  const scan = deferred();
  app.scan = () => scan.promise;
  const running = app.rescan();
  fs.writeFileSync(path.join(root, 'a.ts'), 'edited and longer');
  await app.refreshFile(path.join(root, 'a.ts'), root);
  const fresh = app.index.files.get('a.ts').size;
  scan.resolve({ files: stale });
  await running;
  assert.equal(app.state.stats('a.ts'), undefined);
  assert.equal(app.index.files.get('a.ts').size, fresh);
});

test('changes outside the scan window are still found', async (t) => {
  const { app, root } = await setup(t);
  finishedBash(app, 'b1');
  app.commands.ends({ id: 'b1', agent: 's' });
  fs.writeFileSync(path.join(root, 'a.ts'), 'changed by bash');
  await app.rescan();
  assert.equal(app.state.stats('a.ts').edits, 1);
});

test('a branch switch that only modifies files records no edits', async (t) => {
  const files = {};
  for (let i = 0; i < 300; i++) files[`f${i}.ts`] = 'x';
  const { app } = await setup(t, files);
  finishedBash(app, 'b1');
  app.commands.ends({ id: 'b1', agent: 's' });
  const c = client();
  app.clients.add(c);
  const next = copy(app.index.files);
  for (const m of next.values()) m.mtimeMs += 1000;
  app.scan = async () => ({ files: next });
  await app.rescan();
  assert.equal(app.state.stats('f0.ts'), undefined);
  assert.equal(events(c, 'activity').length, 0);
  assert.equal(app.index.files.get('f0.ts').mtimeMs, next.get('f0.ts').mtimeMs);
});

test('a page connected during the first scan gets its snapshot when the scan ends', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-app-')));
  fs.writeFileSync(path.join(root, 'a.ts'), 'a');
  const app = new App(root, fs.mkdtempSync(path.join(os.tmpdir(), 'nc-app-data-')));
  t.after(() => { clearTimeout(app.syncTimer); return app.worker.terminate(); });
  const scan = deferred();
  const realScan = app.scan;
  app.scan = () => scan.promise;
  const booting = app.init();
  const c = client();
  app.addClient({ on() {} }, c);
  assert.equal(events(c, 'snapshot').length, 0);
  scan.resolve(await realScan({}));
  await booting;
  assert.deepEqual(events(c, 'snapshot')[0].files.map((f) => f[0]), ['a.ts']);
});

test('Bash finishing during the first scan does not credit the whole repo to it', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-app-')));
  fs.writeFileSync(path.join(root, 'a.ts'), 'a');
  const app = new App(root, fs.mkdtempSync(path.join(os.tmpdir(), 'nc-app-data-')));
  t.after(() => { clearTimeout(app.syncTimer); clearTimeout(app.rescanTimer); return app.worker.terminate(); });
  const scan = deferred();
  const realScan = app.scan;
  app.scan = () => scan.promise;
  const booting = app.init();
  await app.onHook({ event: 'PostToolUse', tool: 'Bash', id: 'b', cwd: root, command: 'x' }, 1);
  await app.rescan();
  scan.resolve(await realScan({}));
  await booting;
  assert.equal(app.state.stats('a.ts'), undefined);
});

test('a truncated rescan keeps files beyond the cap that still exist, and drops deleted ones', async (t) => {
  const { app, root } = await setup(t);
  fs.writeFileSync(path.join(root, 'new.ts'), 'n');
  await app.refreshFile(path.join(root, 'new.ts'), root);
  fs.unlinkSync(path.join(root, 'b.ts'));
  // The capped listing contains neither file.
  const capped = new Map([['a.ts', { ...app.index.files.get('a.ts') }]]);
  app.scan = async () => ({ files: capped, truncated: true });
  await app.rescan();
  assert.ok(app.index.files.has('new.ts'), 'beyond the cap but on disk');
  assert.ok(!app.index.files.has('b.ts'), 'deleted from disk');
  assert.equal(app.truncated, true);
});

async function indexed(app) {
  while (app.indexing) await new Promise((r) => setTimeout(r, 10));
}
const editOf = (id, p) => ({ id, phase: 'end', tool: 'Edit', kind: 'edit', session: 's', label: p, targets: [{ path: p, action: 'edit', heat: true }] });

test('edits carry their impact once the index is ready, and thrash alerts are broadcast', async (t) => {
  const { app } = await setup(t, { 'a.ts': "import { b } from './b';\n", 'b.ts': 'export const b = 1;\n', 'c.ts': "import './a';\n" });
  const c = client();
  app.clients.add(c);
  app.publish(app.state.apply(editOf('early', 'b.ts'), 1));
  await indexed(app);
  for (let i = 0; i < 5; i++) app.publish(app.state.apply(editOf(`e${i}`, 'b.ts'), 2 + i));
  const acts = events(c, 'activity');
  assert.equal(acts[0].entry.impact, undefined, 'not before the index is built');
  assert.equal(acts[1].entry.impact, 2);
  assert.deepEqual(events(c, 'alert').map((a) => [a.kind, a.path, a.entryId]), [['thrash', 'b.ts', 'e3']], 'the early edit counts too');
  assert.equal(app.snapshot().alerts.length, 1);
});

test('impact counts the file a call changed, not the first file it listed', async (t) => {
  const { app } = await setup(t, { 'a.ts': "import { b } from './b';\n", 'b.ts': 'export const b = 1;\n', 'c.ts': "import './a';\n" });
  await indexed(app);
  const c = client();
  app.clients.add(c);
  app.state.apply({ id: 'x', phase: 'end', tool: 'Bash', kind: 'bash', session: 's', label: 'cat b.ts; touch c.ts',
    targets: [{ path: 'b.ts', action: 'read', heat: false }] }, 1);
  app.publish(app.state.attribute('x', { edited: ['c.ts'] }, 2));
  const [act] = events(c, 'activity');
  assert.equal(act.entry.impact, 0, 'c.ts has no importers; b.ts has two');
  assert.deepEqual(act.event, JSON.parse(JSON.stringify(app.state.history.at(-1))), 'the history record rides along');
});

test('blast, path and insights look ids up in the index', async (t) => {
  const { app } = await setup(t, { 'a.ts': "import { b } from './b';\n", 'b.ts': 'export const b = 1;\n', 'lone.ts': 'export {};\n' });
  await indexed(app);
  assert.deepEqual(app.blast('b.ts'), { path: 'b.ts', dependents: [{ path: 'a.ts', depth: 1 }], truncated: false });
  assert.equal(app.blast('../b.ts'), null);
  assert.deepEqual(app.pathBetween('b.ts', 'a.ts').path.map((h) => h.dir), [null, 'importedBy']);
  assert.deepEqual(app.pathBetween('a.ts', 'lone.ts'), { path: null });
  assert.equal(app.pathBetween('a.ts', 'nope.ts'), null);
  const ins = app.insights();
  assert.deepEqual(ins.orphans, ['lone.ts']);
  assert.equal(ins.indexing, false);
  app.onIndexed({});
  assert.deepEqual(app.insights().orphans, [], 'cache is cleared on reindex');
});

test('git heat is unavailable outside a git repo', async (t) => {
  const { app } = await setup(t);
  assert.deepEqual(await app.gitHeat(), { available: false, since: '90 days', counts: {} });
});

test('git heat counts recent commits per indexed file', async (t) => {
  const { app, root } = await setup(t);
  const run = (...args) => require('node:child_process').execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  try {
    run('init', '-q');
    run('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.');
    run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
    fs.writeFileSync(path.join(root, 'a.ts'), 'changed');
    run('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'two');
  } catch {
    t.skip('git not available');
    return;
  }
  assert.deepEqual(await app.gitHeat(), { available: true, since: '90 days', counts: { 'a.ts': 2, 'b.ts': 1 } });
});

test('history keeps the agent of every event', async (t) => {
  const { app } = await setup(t);
  app.state.apply({ ...editOf('x', 'a.ts'), agent: 'Explore' }, 1);
  app.state.apply({ ...editOf('y', 'a.ts'), session: 's2' }, 2);
  const h = app.history(0);
  assert.equal(h.startedAt, app.startedAt);
  assert.deepEqual(h.events.map((e) => e.id), ['x', 'y']);
  assert.deepEqual(h.events.map((e) => e.agent), ['Explore', undefined]);
});

test('a long history is given in pages, from any event on', async (t) => {
  const { app } = await setup(t);
  for (let i = 0; i < 2500; i++) app.state.apply(editOf(`e${i}`, 'a.ts'), i);
  const first = app.history(0);
  assert.deepEqual([first.events.length, first.next], [2000, 2000]);
  const second = app.history(first.next);
  assert.deepEqual([second.events.length, second.events[0].id, second.next], [500, 'e2000', null]);
  assert.deepEqual(app.history(9999).events, []);
  assert.equal(app.history(NaN).events[0].id, 'e0');
});

test('a page that stops reading is dropped, a slow one is not', async (t) => {
  const { app } = await setup(t);
  const page = (reads) => {
    const res = new EventEmitter();
    Object.assign(res, { writeHead() {}, write: () => reads, end() {}, destroy() { res.destroyed = true; } });
    app.addClient(new EventEmitter(), res);
    return res;
  };
  const [good, slow, stuck] = [page(true), page(false), page(false)];
  const later = Date.now() + 60000;
  slow.emit('drain');
  app.dropStuckClients(Date.now());
  assert.equal(app.clients.size, 3);
  app.dropStuckClients(later);
  assert.deepEqual([good, slow, stuck].map((c) => Boolean(c.destroyed)), [false, false, true]);
  assert.equal(app.clients.size, 2);
});

// Agents ------------------------------------------------------------------
const hookOf = (root, id, tool, file, over = {}) => ({ event: 'PostToolUse', id, tool, session: 's1', cwd: root, filePath: path.join(root, file), ...over });

test('a page gets each call with its agent, and a new page the agents and overlaps so far', async (t) => {
  const { app, root } = await setup(t);
  const c = client();
  app.clients.add(c);
  await app.onHook(hookOf(root, '1', 'Read', 'a.ts'), 1);
  await app.onHook(hookOf(root, '2', 'Edit', 'a.ts', { agent: 'x', agentType: 'Explore' }), 1);
  await app.onHook(hookOf(root, '3', 'Edit', 'a.ts', { session: 's2' }), 1);
  assert.deepEqual(events(c, 'activity').map((a) => [a.entry.agent, a.agents[0].name, a.agents[0].parent, a.agents[0].lastPath]),
    [['s1', 'Session 1', null, 'a.ts'], ['s1/x', 'Explore', 's1', 'a.ts'], ['s2', 'Session 2', null, 'a.ts']]);
  assert.deepEqual(events(c, 'activity')[1].agents.map((a) => a.key), ['s1/x', 's1'], 'with whoever started it');
  assert.ok(events(c, 'activity').every((a) => a.event.agent === a.entry.agent));
  const found = events(c, 'overlap').map((o) => [o.severity, ...o.agents]);
  assert.deepEqual(found, [['note', 's2', 's1'], ['warning', 's2', 's1/x']], 's1 only read what its subagent wrote');
  const snap = app.snapshot();
  assert.deepEqual(snap.agents.map((a) => a.index), [0, 1, 2]);
  assert.equal(snap.overlaps.length, 2);
});

test('repeated and late events add no agent activity', async (t) => {
  const { app, root } = await setup(t);
  await app.onHook(hookOf(root, '1', 'Read', 'a.ts'), 1);
  const c = client();
  app.clients.add(c);
  await app.onHook(hookOf(root, '1', 'Read', 'a.ts'), 1);
  await app.onHook(hookOf(root, '1', 'Read', 'a.ts', { event: 'PreToolUse' }), 1);
  assert.equal(c.writes.length, 0);
});

test('an import added after both edits is found once it is indexed', async (t) => {
  const { app, root } = await setup(t, { 'a.ts': 'x\n', 'b.ts': 'export const b = 1;\n' });
  await indexed(app);
  const c = client();
  app.clients.add(c);
  await app.onHook(hookOf(root, '1', 'Edit', 'b.ts'), 1);
  fs.writeFileSync(path.join(root, 'a.ts'), "import { b } from './b';\n");
  await app.onHook(hookOf(root, '2', 'Edit', 'a.ts', { session: 's2' }), 1);
  assert.equal(events(c, 'overlap').length, 0);
  while (!events(c, 'index').length) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events(c, 'overlap').map((o) => [o.kind, o.agents, o.files]), [['depends', ['s1', 's2'], ['b.ts', 'a.ts']]]);
});

test('what a scan finds is credited to nobody when commands of two agents ended', async (t) => {
  const { app, root } = await setup(t);
  const bash = (id, session) => app.onHook({ event: 'PostToolUse', tool: 'Bash', id, session, cwd: root, command: 'make' }, 1);
  await bash('1', 's1');
  await bash('2', 's2');
  fs.writeFileSync(path.join(root, 'a.ts'), 'by either');
  await app.rescan();
  assert.equal(app.state.stats('a.ts'), undefined);
  await bash('3', 's2');
  fs.writeFileSync(path.join(root, 'a.ts'), 'by the second one');
  await app.rescan();
  assert.equal(app.state.stats('a.ts').edits, 1);
  assert.equal(app.agents.byKey.get('s2').lastPath, 'a.ts');
});

const command = (root, id, session, commandKind, event = 'PostToolUse') => ({ event, tool: 'Bash', id, session, cwd: root, command: 'x', commandKind });

test('what Git brings in is no edit that overlaps with another agent', async (t) => {
  const { app, root } = await setup(t);
  await app.onHook(hookOf(root, '1', 'Edit', 'a.ts', { session: 's2' }), 1);
  await app.onHook(command(root, '2', 's1', 'git'), 1);
  fs.writeFileSync(path.join(root, 'a.ts'), 'merged');
  await app.rescan();
  assert.equal(app.state.stats('a.ts').edits, 2, 'the feed still says which files the command changed');
  assert.deepEqual(app.overlaps.list(), []);
  await app.onHook({ ...command(root, '3', 's1', 'git'), changed: { files: ['a.ts'], created: [] } }, 1);
  assert.deepEqual(app.overlaps.list(), [], 'also when the tool itself lists the files');
  await app.rescan();
  await app.onHook(command(root, '4', 's1', 'change'), 1);
  fs.writeFileSync(path.join(root, 'a.ts'), 'edited by a script');
  await app.rescan();
  assert.deepEqual(app.overlaps.list().map((o) => o.severity), ['warning']);
});

test('ls gets no credit for what a command still running wrote', async (t) => {
  const { app, root } = await setup(t);
  await app.onHook(command(root, '1', 's1', 'change', 'PreToolUse'), 1);
  await app.onHook(command(root, '2', 's2', 'read', 'PreToolUse'), 1);
  await app.onHook(command(root, '2', 's2', 'read'), 1);
  fs.writeFileSync(path.join(root, 'a.ts'), 'by the first');
  await app.rescan();
  assert.equal(app.state.stats('a.ts'), undefined);
  await app.onHook(command(root, '1', 's1', 'change'), 1);
  fs.writeFileSync(path.join(root, 'b.ts'), 'by the first');
  await app.rescan();
  assert.equal(app.state.stats('b.ts').edits, 1);
});

test('a summary covers a session with its subagents, or the agents asked for', async (t) => {
  const { app, root } = await setup(t);
  await app.onHook(hookOf(root, '1', 'Read', 'a.ts'), 1);
  await app.onHook(hookOf(root, '2', 'Read', 'b.ts', { agent: 'x' }), 1);
  await app.onHook(hookOf(root, '3', 'Read', 'b.ts', { session: 's2' }), 1);
  await app.onHook(hookOf(root, '4', 'Read', 'b.ts', { session: 'kid', parentSession: 's2' }), 1);
  const calls = (...args) => app.summary(...args).calls;
  assert.deepEqual([calls(null), calls('s1'), calls('s2'), calls(null, ['s2']), calls('s1', ['s1/x', 's2'])], [4, 2, 2, 1, 1]);
});

// Worktrees ---------------------------------------------------------------
const { execFileSync } = require('node:child_process');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString().trim();

// A repository with the worktrees one and two beside it, and a page that listens.
async function withWorktrees(t, files) {
  const { app, root } = await setup(t, files);
  const trees = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-app-trees-')));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'one');
  for (const name of ['one', 'two']) git(root, 'worktree', 'add', '-q', '-b', name, path.join(trees, name));
  const c = client();
  app.clients.add(c);
  return { app, root, one: path.join(trees, 'one'), two: path.join(trees, 'two'), c };
}

test('a file an agent creates in a worktree is created in the feed and the summary, and has no node', async (t) => {
  const { app, one, c } = await withWorktrees(t);
  fs.writeFileSync(path.join(one, 'new.ts'), 'n');
  await app.onHook(hookOf(one, '1', 'Write', 'new.ts', { created: true }), 1);
  await app.onHook(hookOf(one, '2', 'Edit', 'new.ts'), 1);
  const rows = events(c, 'activity').map(({ entry }) => [entry.verb, entry.status, entry.label]);
  assert.deepEqual(rows, [['Created', 'created', 'new.ts'], ['Edited', 'editing', 'new.ts']]);
  const { created, edited, counts, editedWithoutRead } = app.summary(null);
  assert.deepEqual([created, edited, counts.created, editedWithoutRead], [['new.ts'], [], 1, []]);
  assert.ok(!app.index.files.has('new.ts'));
});

test('a file that the map leaves out is created in the feed only, in a worktree too', async (t) => {
  const { app, root, one, c } = await withWorktrees(t, { 'a.ts': 'a', '.gitignore': 'secret.ts\n' });
  for (const [id, dir] of [['1', root], ['2', one]]) {
    fs.writeFileSync(path.join(dir, 'secret.ts'), 'x');
    await app.onHook(hookOf(dir, id, 'Write', 'secret.ts', { created: true }), 1);
  }
  assert.deepEqual(events(c, 'activity').map((a) => [a.entry.verb, a.pulses]), [['Created', []], ['Created', []]]);
  assert.deepEqual(app.summary(null).created, []);
});

const both = async ({ app, one, two }) => {
  fs.writeFileSync(path.join(one, 'a.ts'), 'one\na');
  fs.writeFileSync(path.join(two, 'a.ts'), 'a\ntwo');
  await app.onHook(hookOf(one, '1', 'Edit', 'a.ts'), 1);
  await app.onHook(hookOf(two, '2', 'Edit', 'a.ts', { session: 's2' }), 1);
};

test('an overlap of two worktrees is over when one of them is merged', async (t) => {
  const r = await withWorktrees(t);
  const { app, root, one, c } = r;
  await both(r);
  const state = async () => { await app.checkMerged(); return app.overlaps.list().map((o) => Boolean(o.endedAt)); };
  assert.deepEqual(await state(), [false], 'uncommitted');
  git(one, 'commit', '-qam', 'by one');
  assert.deepEqual(await state(), [false], 'unmerged');
  git(root, 'merge', '-q', 'one');
  assert.deepEqual(await state(), [true]);
  const told = events(c, 'overlap');
  assert.deepEqual([told.length, told[0].endedAt, typeof told[1].endedAt], [2, undefined, 'number']);
});

test('many calls cost few looks at Git', async (t) => {
  const r = await withWorktrees(t);
  const { app, one, two } = r;
  let looks = 0;
  const { traces } = app.merges;
  app.merges.traces = function counted(...args) { looks++; return traces.apply(this, args); };
  for (let i = 0; i < 20; i++) await app.onHook(command(one, `quiet${i}`, 's1', 'change'), 1);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(looks, 0, 'none without an overlap');
  await both(r);
  for (let i = 0; i < 40; i++) await app.onHook(command(i % 2 ? one : two, `b${i}`, i % 2 ? 's1' : 's2', 'change'), 1);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(looks, 1);
});

test('the file panel names the worktrees whose edits are not merged, and shows their changes', async (t) => {
  const r = await withWorktrees(t);
  const { app, root, one, two } = r;
  await both(r);
  const names = async (id) => (await app.fileSource(id)).worktrees.map((w) => [w.name, w.agents, w.readable]);
  assert.deepEqual(await names('a.ts'), [['one', ['s1'], true], ['two', ['s2'], true]]);
  assert.deepEqual(app.fileDetail('a.ts').worktrees.map((w) => w.name), ['one', 'two']);
  assert.deepEqual(await names('b.ts'), []);
  git(one, 'commit', '-qam', 'by one');
  const { text, diff } = await app.fileSource('a.ts', 'one');
  assert.equal(text, 'one\na');
  assert.deepEqual(diff.hunks[0].lines.map((l) => l.op + l.text), ['+one', ' a'], 'committed changes too');
  git(root, 'merge', '-q', 'one');
  assert.deepEqual(await names('a.ts'), [['two', ['s2'], true]]);
  for (const bad of ['nope', '../two', 'main checkout']) assert.equal(await app.fileSource('a.ts', bad), null);
  assert.equal(await app.fileSource('b.ts', 'one'), null, 'nobody changed it there');
});

test('a file that only a worktree has can be opened there', async (t) => {
  const { app, one } = await withWorktrees(t);
  fs.writeFileSync(path.join(one, 'new.ts'), 'n');
  await app.onHook(hookOf(one, '1', 'Write', 'new.ts', { created: true }), 1);
  assert.deepEqual([app.fileDetail('new.ts').missing, app.fileDetail('new.ts').worktrees.map((w) => w.name)], [true, ['one']]);
  const here = await app.fileSource('new.ts');
  assert.deepEqual([here.missing, here.worktrees.map((w) => w.name)], [true, ['one']]);
  assert.deepEqual([(await app.fileSource('new.ts', 'one')).text, (await app.fileSource('new.ts', 'one')).diff.untracked], ['n', true]);
  assert.equal(app.fileDetail('other.ts'), null);
});

test('an overlap is over when the edits of one side are thrown away, with their worktree or without', async (t) => {
  for (const discard of [(root, one) => git(root, 'worktree', 'remove', '--force', one), (root, one) => git(one, 'checkout', '-q', 'a.ts')]) {
    const r = await withWorktrees(t);
    await both(r);
    await r.app.checkMerged();
    discard(r.root, r.one);
    await r.app.checkMerged();
    assert.ok(r.app.overlaps.list()[0].endedAt);
  }
});

test("the contents of a file that the map leaves out aren't shown from a worktree either", async (t) => {
  const { app, one } = await withWorktrees(t, { 'a.ts': 'a', '.gitignore': '.env\n' });
  fs.writeFileSync(path.join(one, '.env'), 'KEY=1');
  await app.onHook(hookOf(one, '1', 'Write', '.env', { created: true }), 1);
  assert.equal(await app.fileSource('.env', 'one'), null);
  assert.equal(app.fileDetail('.env'), null);
});
