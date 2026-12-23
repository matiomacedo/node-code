'use strict';
// Who is working: one agent per session, and one per subagent inside a session.
// Claude Code runs subagents inside the session (agent_id); Ana gives each its
// own session and names the parent's.

const MAX_ID = 200;
const MAX_NAME = 60;
// Control characters and the ones that reorder text, which could make a name
// look like something else in the page.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g;

const id = (v) => (typeof v === 'string' ? v.replaceAll('\0', '').slice(0, MAX_ID) : '');
const cleanName = (v) => (typeof v === 'string' ? v.replace(UNPRINTABLE, ' ').trim().slice(0, MAX_NAME) : '');

// {key, session, agent, name, parent}; an empty name means the tool gave none.
function identify(msg) {
  const session = id(msg.session);
  const agent = id(msg.agent);
  if (agent) {
    const by = id(msg.parentAgent);
    return { key: `${session}/${agent}`, session, agent, name: cleanName(msg.agentType), parent: by && by !== agent ? `${session}/${by}` : session };
  }
  const parent = id(msg.parentSession);
  return { key: session, session, agent: null, name: cleanName(msg.agentName), parent: parent && parent !== session ? parent : null };
}

class Agents {
  constructor() {
    this.byKey = new Map();
    this.sessions = 0;
    this.names = new Map(); // name -> how many agents have it
  }

  // The record for an identity, made on first sight. index decides the colour,
  // so it never changes.
  see(who) {
    const known = this.byKey.get(who.key);
    if (known) {
      if (who.name && !known.named) Object.assign(known, { name: this.unique(who.name), named: true });
      // Its session is only where a subagent runs, until an event names who started it.
      const vague = !known.parent || (known.agent && known.parent === known.session);
      if (who.parent && vague && who.parent !== known.parent && !this.isAncestor(who.key, who.parent)) known.parent = this.see(this.bare(who)).key;
      return known;
    }
    const parent = who.parent === null ? null : this.see(this.bare(who)).key;
    const record = {
      key: who.key, session: who.session, agent: who.agent, parent,
      name: who.name || who.agent ? this.unique(who.name || 'Subagent') : `Session ${++this.sessions}`,
      named: Boolean(who.name),
      index: this.byKey.size,
      worktree: null,
      lastPath: null,
      lastAt: null,
    };
    this.byKey.set(who.key, record);
    return record;
  }

  // What is known of an agent's parent when only the agent's own event was seen.
  bare({ session, parent }) {
    const agent = parent.startsWith(`${session}/`) ? parent.slice(session.length + 1) : null;
    return agent ? { key: parent, session, agent, name: '', parent: session } : { key: parent, session: parent, agent: null, name: '', parent: null };
  }

  // Two subagents of one type would otherwise look the same in the list.
  unique(name) {
    const n = (this.names.get(name) || 0) + 1;
    this.names.set(name, n);
    return n === 1 ? name : `${name} ${n}`;
  }

  // Notes what an agent did last.
  worked(key, { path, worktree }, now) {
    const a = this.byKey.get(key);
    if (!a) return;
    if (path) a.lastPath = path;
    a.worktree = worktree;
    a.lastAt = now;
  }

  // An agent, the one that started it, and so on up.
  lineage(key) {
    const out = [];
    for (let a = this.byKey.get(key); a; a = this.byKey.get(a.parent)) out.push(a);
    return out;
  }

  isAncestor(ancestor, key) {
    return this.lineage(key).slice(1).some((a) => a.key === ancestor);
  }

  // An agent and every agent under it.
  family(key) {
    return new Set([key, ...[...this.byKey.keys()].filter((k) => this.isAncestor(key, k))]);
  }

  list() {
    return [...this.byKey.values()];
  }
}

module.exports = { Agents, identify };
