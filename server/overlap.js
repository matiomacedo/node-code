'use strict';
// Finds agents that get in each other's way. Pure: the caller gives the time,
// the import graph and who is whose parent.
// - same_file: two agents edited one file (a warning), or one edited a file the
//   other read (a note).
// - depends: an agent edited a file, and another one a file that imports it
//   directly (a note).
// A parent that only reads what its own subagent wrote is just doing its job.
// Between worktrees an overlap is over once the edits of one side are merged; the
// caller finds that out for what unmerged() lists. It stays listed, with endedAt.

const WINDOW_MS = 10 * 60 * 1000;
const MAX_OVERLAPS = 300;
const MAX_SHOWN = 20000;

class Overlaps {
  // imports(path) and importedBy(path) return the direct ones, isAncestor(a, b)
  // whether agent b was started by a.
  constructor({ imports, importedBy, isAncestor }) {
    this.imports = imports;
    this.importedBy = importedBy;
    this.isAncestor = isAncestor;
    this.files = new Map(); // path -> agent -> {edit, read}, each {ts, worktree}
    this.found = new Map(); // id -> overlap
    this.shown = new Map(); // id -> severity it was reported with, so each is reported once
    this.settled = new Map(); // id -> {agent, at}: this agent's edits until then are merged
  }

  // Records that an agent read or edited a file; returns the overlaps to report.
  touch({ agent, path, action, worktree = null }, now) {
    this.forget(now);
    if (!this.files.has(path)) this.files.set(path, new Map());
    const agents = this.files.get(path);
    if (!agents.has(agent)) agents.set(agent, {});
    const mine = { ts: now, worktree };
    agents.get(agent)[action] = mine;
    const out = [];
    for (const [other, theirs] of agents) {
      if (other !== agent) out.push(this.sameFile(path, { agent, action, ...mine }, other, theirs, now));
    }
    if (action === 'edit') out.push(...this.dependsOn(path, now));
    return out.filter(Boolean);
  }

  // The import graph changed, so files already edited may now depend on each other.
  recheck(now) {
    this.forget(now);
    return [...this.files.keys()].flatMap((path) => this.dependsOn(path, now, { importers: false }));
  }

  sameFile(path, mine, other, theirs, now) {
    const both = mine.action === 'edit' && theirs.edit;
    if (both) return this.report('same_file', 'warning', [mine, { agent: other, ...theirs.edit }], [path], now);
    const editor = mine.action === 'edit' ? mine : theirs.edit && { agent: other, ...theirs.edit };
    const reader = mine.action === 'edit' ? theirs.read && { agent: other, ...theirs.read } : mine;
    if (!editor || !reader || this.isAncestor(reader.agent, editor.agent)) return null;
    return this.report('same_file', 'note', [editor, reader], [path], now);
  }

  // files is [the imported one, the one importing it], agents their editors.
  dependsOn(path, now, { importers = true } = {}) {
    const out = [];
    const pair = (imported, importer) => {
      if (imported === importer) return;
      for (const a of this.editors(imported)) {
        for (const b of this.editors(importer)) {
          if (a.agent !== b.agent) out.push(this.report('depends', 'note', [a, b], [imported, importer], now));
        }
      }
    };
    const imports = this.imports(path);
    const importedBy = importers ? this.importedBy(path) : new Set();
    // The recent files are few, while a hub may have thousands of importers.
    for (const other of this.files.keys()) {
      if (imports.has(other)) pair(other, path);
      if (importedBy.has(other)) pair(path, other);
    }
    return out.filter(Boolean);
  }

  editors(path) {
    return [...(this.files.get(path) || [])].filter(([, t]) => t.edit).map(([agent, t]) => ({ agent, ...t.edit }));
  }

  report(kind, severity, [a, b], files, now) {
    // Agents and files are joined with a character neither can hold.
    const id = [kind, ...[a.agent, b.agent].sort(), ...(kind === 'depends' ? [...files].sort() : files)].join('\0');
    const done = this.settled.get(id);
    if (done && [a, b].some((x) => x.agent === done.agent && x.ts <= done.at)) return null;
    const before = this.shown.get(id);
    if (before === severity) this.moved(this.found.get(id), a, b);
    if (before === severity || before === 'warning') return null;
    this.shown.set(id, severity);
    if (this.shown.size > MAX_SHOWN) this.shown.delete(this.shown.keys().next().value);
    const overlap = { id, kind, severity, agents: [a.agent, b.agent], files, worktrees: [a.worktree, b.worktree], separate: a.worktree !== b.worktree, ts: now };
    this.found.delete(id); // A note that became a warning moves to the end.
    this.found.set(id, overlap);
    if (this.found.size > MAX_OVERLAPS) this.found.delete(this.oldest());
    return overlap;
  }

  // The agents of a known overlap may have gone on in other worktrees.
  moved(overlap, a, b) {
    if (!overlap) return;
    overlap.worktrees = overlap.agents.map((agent) => (agent === a.agent ? a : b).worktree);
    overlap.separate = a.worktree !== b.worktree;
  }

  // The edits of each side of the overlaps between worktrees, any of which ends
  // the overlap when it is merged: {id, agent, worktree, file, others}.
  unmerged() {
    return this.list().filter((o) => o.separate && !o.endedAt).flatMap((o) => {
      const editors = o.kind === 'same_file' && o.severity === 'note' ? [0] : [0, 1];
      return editors.map((i) => ({ id: o.id, agent: o.agents[i], worktree: o.worktrees[i], file: o.files[i] ?? o.files[0], others: [o.worktrees[1 - i]] }));
    });
  }

  // Takes what unmerged() gave at the time at, with merged added to each; returns
  // the overlaps that are over.
  merged(sides, at) {
    const out = [];
    for (const { id, agent, merged } of sides) {
      const overlap = this.found.get(id);
      if (!merged || !overlap || overlap.endedAt) continue;
      overlap.endedAt = at;
      this.shown.delete(id);
      this.settled.delete(id);
      this.settled.set(id, { agent, at });
      if (this.settled.size > MAX_SHOWN) this.settled.delete(this.settled.keys().next().value);
      out.push(overlap);
    }
    return out;
  }

  oldest() {
    for (const o of this.found.values()) if (o.endedAt) return o.id;
    for (const o of this.found.values()) if (o.severity === 'note') return o.id;
    return this.found.keys().next().value;
  }

  forget(now) {
    for (const [path, agents] of this.files) {
      for (const [agent, t] of agents) {
        for (const action of ['edit', 'read']) if (t[action] && now - t[action].ts > WINDOW_MS) delete t[action];
        if (!t.edit && !t.read) agents.delete(agent);
      }
      if (!agents.size) this.files.delete(path);
    }
  }

  list() {
    return [...this.found.values()];
  }
}

module.exports = { Overlaps, WINDOW_MS };
