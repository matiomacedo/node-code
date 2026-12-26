#!/usr/bin/env node
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const registry = require('./registry');
const { RepoIndex } = require('./repo-index');
const { normalize } = require('./normalize');
const { ActivityState } = require('./state');
const { Agents } = require('./agents');
const { Commands } = require('./commands');
const { Overlaps } = require('./overlap');
const { listWorktrees } = require('./worktrees');
const { Merges } = require('./merges');
const { scanRepo, diffScans, acceptsFile, statFile } = require('./scan');
const { createHandler } = require('./routes');
const { relatedTests } = require('./related');
const { readSource, git } = require('./source');
const { canon } = require('./names');
const graph = require('./graph');
const { languageOf } = require('../parsers/registry');
const { version } = require('../package.json');

const HEARTBEAT_MS = 15000;
const SWEEP_MS = 5000;
const POLL_MS = 30000;
const RESCAN_DEBOUNCE_MS = 150;
const INDEX_DEBOUNCE_MS = 100;
const IDLE_CHECK_MS = 60000;
const IDLE_EXIT_MS = 30 * 60 * 1000;
const HISTORY_PAGE = 2000;
const STUCK_MS = 30000; // How long a page may leave what it was sent unread.
const MERGE_DEBOUNCE_MS = 500;
const MERGE_EVERY_MS = 5000; // At most one look at what is merged per this long.
const BULK_CHANGE = 200; // Above this (a branch switch, say) send a fresh snapshot, not deltas.
const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const GIT_HEAT_TIMEOUT_MS = 15000;
const GIT_HEAT_MAX_BUFFER = 32 * 1024 * 1024;
const GIT_HEAT_ARGS = ['-c', 'core.quotepath=false', 'log', '--no-ext-diff', '--no-textconv', '--since=90.days', '--max-count=500', '--name-only', '--relative', '--format='];

class App {
  constructor(root, dataDir) {
    this.root = root;
    this.dataDir = dataDir;
    this.index = new RepoIndex(root);
    this.state = new ActivityState();
    this.agents = new Agents();
    this.clients = new Set();
    this.startedAt = Date.now();
    this.lastActivity = Date.now();
    this.sniffed = new Map();
    this.deps = new Map();
    this.importedBy = new Map();
    this.overlaps = new Overlaps({
      imports: (rel) => graph.importsOf(this.deps, rel),
      importedBy: (rel) => this.importedBy.get(rel) || new Set(),
      isAncestor: (a, b) => this.agents.isAncestor(a, b),
    });
    this.merges = new Merges(root);
    this.changedIn = new Map(); // path -> worktree -> {agents, at}, of agents' edits there
    this.mergedAt = ''; // What the last look at Git was about, to skip one that can't differ.
    this.lastMergeCheck = 0;
    this.indexing = true;
    this.pendingSync = { added: [], removed: [], changed: [] };
    this.scanning = false;
    this.scanAgain = false;
    this.commands = new Commands();
    this.truncated = false;
    this.ready = false;
    this.changedDuringScan = new Set();
    this.scan = (opts) => scanRepo(root, opts);
  }

  // The server is already listening while this runs, so a slow first scan never
  // looks like a dead server to /codebase-map.
  async init() {
    this.worker = new Worker(path.join(__dirname, 'indexer.worker.js'), { workerData: { root: this.root } });
    this.worker.on('message', (records) => this.onIndexed(records));
    this.worker.on('error', (err) => console.error('indexer', err));
    const { files, truncated } = await this.scan({ sniffed: this.sniffed });
    this.truncated = truncated;
    for (const [rel, meta] of files) this.index.add(rel, meta);
    this.worker.postMessage({ added: [...files.keys()] });
    this.ready = true;
    this.commands.scanStarts(); // What ended until now is part of the first scan.
    this.broadcast('snapshot', this.snapshot());
  }

  // Adds or updates a file in the index outside a scan. A scan already running
  // will not see the change, so applyScan must leave this path alone.
  indexFile(rel, meta) {
    if (this.scanning) this.changedDuringScan.add(rel);
    return this.index.add(rel, meta);
  }

  onIndexed(records) {
    this.deps = new Map(Object.entries(records));
    const importedBy = new Map();
    for (const [rel, rec] of this.deps) {
      for (const { targets } of rec.imports) {
        for (const t of targets) {
          if (!importedBy.has(t)) importedBy.set(t, new Set());
          importedBy.get(t).add(rel);
        }
      }
    }
    this.importedBy = importedBy;
    this.insightsCache = null;
    this.indexing = false;
    this.broadcast('index', { ready: true });
    this.reportOverlaps(this.overlaps.recheck(Date.now()));
  }

  queueSync(kind, rel) {
    this.pendingSync[kind].push(rel);
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      const work = this.pendingSync;
      this.pendingSync = { added: [], removed: [], changed: [] };
      this.worker.postMessage(work);
    }, INDEX_DEBOUNCE_MS);
  }

  async onHook(msg, hookAt) {
    this.lastActivity = Date.now();
    this.index.worktrees = listWorktrees(this.root);
    const finished = msg.event === 'PostToolUse';
    if (finished && msg.filePath) await this.noteElsewhere(msg.filePath, msg.cwd);
    if (finished && FILE_TOOLS.has(msg.tool) && msg.filePath) await this.refreshFile(msg.filePath, msg.cwd);
    if (finished && msg.changed) {
      for (const f of msg.changed.files) {
        await this.noteElsewhere(f, msg.cwd);
        await this.refreshFile(f, msg.cwd);
      }
    }
    const ev = normalize(msg, this.index);
    const now = Date.now();
    const out = this.state.apply(ev, now);
    if (!out) return; // A repeated or late event.
    this.agents.see(ev.who);
    // A search's folder isn't a file the agent is at.
    this.agents.worked(ev.agent, { path: ev.kind === 'search' ? null : ev.touches[0]?.path ?? ev.targets[0]?.path, worktree: ev.worktree }, now);
    this.publish(out, hookAt);
    this.touchFiles(ev.agent, ev.touches, now);
    if (finished && ev.worktree) this.merges.see(ev.worktree);
    if (finished && msg.tool === 'Bash' && msg.commandKind !== 'read') this.scheduleMergeCheck();
    // What a command changed in a worktree isn't in this checkout to be found.
    if (msg.tool !== 'Bash' || ev.worktree) return;
    const command = { id: msg.id, agent: ev.agent, kind: msg.commandKind };
    if (msg.event === 'PreToolUse') this.commands.starts(command, now);
    else {
      this.commands.ends(command);
      if (this.ready) this.scheduleRescan();
    }
  }

  touchFiles(agent, touches, now) {
    for (const t of touches) {
      // The panel shows the contents, so never those of a file that the map leaves out.
      const mapped = this.index.files.has(t.path) || this.index.elsewhere.has(t.path);
      if (mapped && t.worktree && t.action === 'edit') this.noteChange(agent, t, now);
      this.reportOverlaps(this.overlaps.touch({ agent, ...t }, now));
    }
  }

  noteChange(agent, { path: rel, worktree }, now) {
    if (!this.changedIn.has(rel)) this.changedIn.set(rel, new Map());
    const places = this.changedIn.get(rel);
    if (!places.has(worktree)) places.set(worktree, { agents: new Set() });
    places.get(worktree).agents.add(agent);
    places.get(worktree).at = now;
  }

  // The worktrees where agents changed a file, merged since or not.
  worktreesOf(rel) {
    return [...(this.changedIn.get(rel) || [])].map(([name, { agents, at }]) => ({ name, agents: [...agents], at }));
  }

  reportOverlaps(overlaps) {
    for (const o of overlaps) this.broadcast('overlap', o);
    if (overlaps.some((o) => o.separate)) this.scheduleMergeCheck();
  }

  scheduleMergeCheck() {
    if (this.mergeTimer || !this.overlaps.unmerged().length) return;
    const wait = Math.max(MERGE_DEBOUNCE_MS, this.lastMergeCheck + MERGE_EVERY_MS - Date.now());
    this.mergeTimer = setTimeout(() => this.checkMerged().finally(() => { this.mergeTimer = null; }), wait);
    this.mergeTimer.unref();
  }

  // Ends the overlaps between worktrees that merging has settled.
  async checkMerged() {
    const at = Date.now();
    this.lastMergeCheck = at;
    const sides = this.overlaps.unmerged();
    if (!sides.length) return;
    try {
      const commits = await this.merges.commits(sides.map((s) => s.worktree).filter(Boolean));
      const about = JSON.stringify([[...commits], await this.merges.traces(sides), sides]);
      if (about === this.mergedAt) return;
      const merged = await this.merges.merged(sides);
      this.mergedAt = about;
      for (const o of this.overlaps.merged(sides.map((s, i) => ({ ...s, merged: merged[i] })), at)) this.broadcast('overlap', o);
    } catch { /* Git can't tell now; the overlaps stay. */ }
  }

  publish({ entry, pulses, touched, event, alerts = [] }, hookAt) {
    const stats = {};
    for (const p of touched) stats[p] = this.state.stats(p);
    // Before the first index the dependents would all read as zero.
    // Counted for the file this call changed, not whatever it listed first:
    // a Bash call may have read one file and edited another.
    const changed = pulses.find((p) => p.status === 'editing' || p.status === 'created');
    if (!this.indexing && changed) entry.impact = graph.dependents(changed.path, this.importedBy).dependents.length;
    // event is the history record, so pages extend their copy without refetching it.
    // A parent may not have done anything itself, so pages learn of it from its subagent.
    this.broadcast('activity', { entry, pulses, stats, hookAt, event, agents: this.agents.lineage(entry.agent) });
    for (const a of alerts) this.broadcast('alert', a);
  }

  // A file that only a worktree has, unless the map would leave it out there too.
  async noteElsewhere(file, cwd) {
    const { rel, kind, worktree } = this.index.resolve(file, cwd);
    if (kind || !worktree || this.index.elsewhere.has(rel)) return;
    const { dir } = this.index.worktrees.find((w) => w.name === worktree);
    if (await acceptsFile(dir, rel)) this.index.elsewhere.add(rel);
  }

  // Keeps the node for a file Claude just changed in sync, creating it if needed.
  async refreshFile(file, cwd) {
    const { rel, kind, worktree } = this.index.resolve(file, cwd);
    if (rel === null || worktree) return; // This checkout's own file did not change.
    if (kind === 'file') {
      const meta = await statFile(this.root, rel, this.sniffed);
      if (meta) {
        this.indexFile(rel, meta);
        this.queueSync('changed', rel);
      }
      return;
    }
    if (kind === 'dir' || !(await acceptsFile(this.root, rel))) return;
    const meta = await statFile(this.root, rel, this.sniffed);
    if (meta && this.indexFile(rel, meta)) {
      this.queueSync('added', rel);
      if (this.ready) this.broadcast('tree', { added: [[rel, meta.size]], removed: [] });
    }
  }

  scheduleRescan() {
    clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(() => this.rescan(), RESCAN_DEBOUNCE_MS);
  }

  async rescan() {
    if (!this.ready) return; // The first scan is still running and covers this.
    if (this.scanning) { this.scanAgain = true; return; }
    this.scanning = true;
    this.changedDuringScan.clear();
    this.commands.scanStarts();
    try {
      const { files, truncated } = await this.scan({ sniffed: this.sniffed });
      this.truncated = truncated;
      this.applyScan(files, this.commands.credit(Date.now()), truncated);
    } catch (err) {
      console.error('rescan', err);
    } finally {
      this.scanning = false;
      if (this.scanAgain) { this.scanAgain = false; this.scheduleRescan(); }
    }
  }

  // credit is from Commands: which one gets the changes, if any.
  applyScan(files, credit, truncated = false) {
    const fresh = (rel) => !this.changedDuringScan.has(rel);
    // A capped scan omits files past the cap, so absence alone does not mean deleted.
    const gone = (rel) => !truncated || !fs.existsSync(path.join(this.root, rel));
    const diff = diffScans(this.index.files, files);
    const added = diff.added.filter(fresh);
    const removed = diff.removed.filter(fresh).filter(gone);
    const modified = diff.modified.filter(fresh);
    if (!added.length && !removed.length && !modified.length) return;
    for (const rel of removed) {
      this.index.remove(rel);
      this.sniffed.delete(rel);
      this.queueSync('removed', rel);
    }
    for (const rel of [...added, ...modified]) this.index.add(rel, files.get(rel));
    for (const rel of added) this.queueSync('added', rel);
    for (const rel of modified) this.queueSync('changed', rel);

    // A branch switch can modify thousands of files without adding any; that is
    // not Claude editing them, so large changes are never credited to a call.
    const treeChanges = added.length + removed.length;
    if (treeChanges > BULK_CHANGE) this.broadcast('snapshot', this.snapshot());
    else if (treeChanges) {
      this.broadcast('tree', { added: added.map((rel) => [rel, files.get(rel).size]), removed });
    }
    if (credit && treeChanges + modified.length <= BULK_CHANGE) {
      const out = this.state.attribute(credit.id, { edited: modified, created: added }, Date.now());
      if (out) {
        this.agents.worked(out.entry.agent, { path: out.touched[0], worktree: null }, Date.now());
        this.publish(out);
        // What Git brought in is somebody's earlier work, not an edit of this agent's.
        if (!credit.git) this.touchFiles(out.entry.agent, out.touched.map((p) => ({ path: p, action: 'edit' })), Date.now());
      }
    }
  }

  snapshot() {
    return {
      repo: path.basename(this.root),
      startedAt: this.startedAt,
      now: Date.now(),
      files: [...this.index.files].map(([rel, m]) => [rel, m.size]),
      indexing: this.indexing,
      truncated: this.truncated,
      ...this.state.snapshot(),
      agents: this.agents.list(),
      overlaps: this.overlaps.list(),
    };
  }

  // id is looked up in the index and never used to build a filesystem path.
  fileDetail(id) {
    const meta = this.index.files.get(id);
    const worktrees = this.worktreesOf(id);
    if (!meta) return worktrees.length ? { path: id, missing: true, worktrees } : null;
    const dep = this.deps.get(id);
    return {
      path: id,
      size: meta.size,
      mtimeMs: meta.mtimeMs,
      language: languageOf(id),
      imports: dep?.imports || [],
      importedBy: [...(this.importedBy.get(id) || [])].sort(),
      exports: dep?.exports || [],
      symbols: dep?.symbols || [],
      tests: relatedTests(id, this.index.files.keys()),
      stats: this.state.stats(id) || null,
      worktrees,
      indexing: this.indexing,
    };
  }

  // Same rule as fileDetail: id must be a known file; the path comes from the index.
  // With a worktree, which must be one where an agent changed the file, it's the
  // file there with its changes since that branch left this one.
  async fileSource(id, worktree = null) {
    const changed = this.worktreesOf(id);
    const inTree = changed.some((w) => w.name === worktree);
    if (worktree ? !inTree : !this.index.files.has(id) && !changed.length) return null;
    try {
      if (worktree) return await readSource(this.worktreeDir(worktree), id, await this.merges.baseOf(worktree));
      const worktrees = await this.unmergedIn(id, changed);
      return this.index.files.has(id) ? { ...await readSource(this.root, id), worktrees } : { missing: true, worktrees };
    } catch { return null; }
  }

  worktreeDir(name) {
    return this.index.worktrees.find((w) => w.name === name)?.dir;
  }

  // Leaves out the worktrees whose edits of the file are in this checkout's branch.
  async unmergedIn(file, worktrees) {
    if (!worktrees.length) return [];
    let merged = [];
    try {
      merged = await this.merges.merged(worktrees.map((w) => ({ worktree: w.name, file })));
    } catch { /* Git can't tell: name them all. */ }
    return worktrees.filter((w, i) => !merged[i])
      .map((w) => ({ ...w, readable: fs.existsSync(path.join(this.worktreeDir(w.name) ?? path.sep, file)) }));
  }

  history(from) {
    return { startedAt: this.startedAt, ...this.state.historyFrom(from || 0, HISTORY_PAGE) };
  }

  // Ids below are looked up in the index and never used to build a path.
  blast(id) {
    if (!this.index.files.has(id)) return null;
    return { path: id, ...graph.dependents(id, this.importedBy) };
  }

  pathBetween(from, to) {
    if (!this.index.files.has(from) || !this.index.files.has(to)) return null;
    return { path: graph.shortestPath(from, to, this.deps, this.importedBy) };
  }

  insights() {
    this.insightsCache ??= graph.insights(this.deps, this.importedBy, this.index.files);
    return { ...this.insightsCache, indexing: this.indexing };
  }

  // Of a session with its subagents, of the agents listed, of what is in both, or of all.
  summary(session, agents = [], until = null) {
    let keys = agents.length ? new Set(agents) : null;
    if (session) {
      const family = this.agents.family(session);
      keys = keys ? new Set([...keys].filter((k) => family.has(k))) : family;
    }
    return this.state.summary(keys, this.importedBy, until);
  }

  // Commit counts per indexed file over recent history; unavailable outside git.
  async gitHeat() {
    // A busy repo's log of names can pass the panel's diff limits, so it gets its own.
    const out = await git(this.root, GIT_HEAT_ARGS, { timeout: GIT_HEAT_TIMEOUT_MS, maxBuffer: GIT_HEAT_MAX_BUFFER });
    if (out === null) return { available: false, since: '90 days', counts: {} };
    const counts = {};
    for (const line of out.split('\n').map(canon)) {
      if (this.index.files.has(line)) counts[line] = (counts[line] || 0) + 1;
    }
    return { available: true, since: '90 days', counts };
  }

  resetHeat() {
    this.state.resetHeat();
    this.broadcast('heat-reset', {});
  }

  restoreHeat() {
    const heat = this.state.restoreHeat();
    if (heat) this.broadcast('heat-restored', { heat });
    return heat !== null;
  }

  addClient(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    this.clients.add(res);
    res.on('drain', () => { res.unreadSince = null; });
    req.on('close', () => { this.clients.delete(res); this.lastActivity = Date.now(); });
    if (this.ready) this.sendTo(res, 'snapshot', this.snapshot()); // Otherwise init sends it.
    this.scheduleMergeCheck();
  }

  sendTo(res, event, data) {
    this.write(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  write(res, text) {
    if (!res.write(text)) res.unreadSince ??= Date.now();
  }

  // What a page doesn't read piles up here. One that wakes up connects again by itself.
  dropStuckClients(now) {
    for (const res of this.clients) {
      if (!res.unreadSince || now - res.unreadSince < STUCK_MS) continue;
      this.clients.delete(res);
      res.destroy();
    }
  }

  broadcast(event, data) {
    for (const res of this.clients) this.sendTo(res, event, data);
  }

  health() {
    return { root: this.root, version, clients: this.clients.size, pid: process.pid, files: this.index.files.size, ready: this.ready };
  }

  startTimers() {
    const every = (ms, fn) => setInterval(fn, ms).unref();
    every(HEARTBEAT_MS, () => {
      this.dropStuckClients(Date.now());
      for (const res of this.clients) this.write(res, ': ping\n\n');
    });
    every(SWEEP_MS, () => {
      for (const entry of this.state.sweep(Date.now())) this.broadcast('activity', { entry, pulses: [], stats: {} });
    });
    // Catches background Bash work and changes made outside Claude.
    every(POLL_MS, () => { if (this.clients.size) { this.rescan(); this.scheduleMergeCheck(); } });
    every(IDLE_CHECK_MS, () => {
      // A newer server took over this repo, so no hooks will reach this one.
      if (registry.read(this.dataDir, this.root)?.pid !== process.pid) this.shutdown();
      else if (!this.clients.size && Date.now() - this.lastActivity > IDLE_EXIT_MS) this.shutdown();
    });
  }

  shutdown() {
    registry.removeOwned(this.dataDir, this.root, process.pid);
    for (const res of this.clients) res.end();
    process.exit(0);
  }
}

async function main() {
  const argv = process.argv;
  const flag = (name) => argv[argv.indexOf(name) + 1];
  const root = flag('--root');
  const dataDir = flag('--data');
  const app = new App(root, dataDir);
  const tokens = { hookToken: crypto.randomBytes(24).toString('hex'), viewerToken: crypto.randomBytes(24).toString('hex') };
  const server = http.createServer(createHandler(app, tokens, path.join(__dirname, '../web')));
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => app.shutdown());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  registry.write(dataDir, { root, port: server.address().port, pid: process.pid, version, ...tokens });
  app.startTimers();
  try {
    await app.init();
  } catch (err) {
    console.error('initial scan', err);
    app.shutdown();
  }
}

if (require.main === module) main().catch((err) => {
  console.error(err);
  process.exit(1);
});
module.exports = { App };
