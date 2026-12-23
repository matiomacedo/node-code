// Agents in the page: their colours, where they are at work, the list that
// filters by them, and the overlaps between them. The functions are pure;
// AgentList only touches the DOM when constructed. Names and paths come from
// outside, so they only ever go through textContent.
import { indexAfter } from './timeline.js';

export const AGENT_COLORS = 6; // As many as each theme has in `agents`.
// Six colours can be told apart by everyone; the seventh agent gets the first one
// again with another line. Dashes are in screen pixels.
export const RING_PATTERNS = [
  { dash: [], width: 2.4 },
  { dash: [5, 3], width: 2.4 },
  { dash: [1.5, 2.5], width: 2.4 },
  { dash: [], width: 1 },
  { dash: [7, 2, 1.5, 2], width: 2.4 },
];
export const WORK_MS = 30000; // How long a file keeps its ring after a call.
const IDLE_MS = 10 * 60 * 1000;
const MAX_LISTED = 12; // Idle agents are folded away only past this many.

export const agentStyle = (index) => ({
  color: index % AGENT_COLORS,
  pattern: RING_PATTERNS[Math.floor(index / AGENT_COLORS) % RING_PATTERNS.length],
});

// Path -> agent keys at work there at time t: what finished shortly before, and
// the calls still running. A search only comes across files, so it doesn't count.
export function workAt(events, t, running = []) {
  const work = new Map();
  const add = (path, key) => {
    if (!work.has(path)) work.set(path, new Set());
    work.get(path).add(key);
  };
  const end = indexAfter(events, t);
  for (let i = indexAfter(events, t - WORK_MS); i < end; i++) {
    if (events[i].kind !== 'search') for (const p of events[i].pulses || []) add(p.path, events[i].agent);
  }
  for (const { paths, agent } of running) for (const p of paths) add(p, agent);
  return work;
}

// Agent key -> {path, ts} of its last call at or before t.
export function lastWorkAt(events, t) {
  const out = new Map();
  for (let i = indexAfter(events, t) - 1; i >= 0; i--) {
    const { agent, ts, kind, paths = [] } = events[i];
    const known = out.get(agent);
    const path = kind === 'search' ? null : paths[0] ?? null;
    if (!known) out.set(agent, { path, ts });
    else known.path ??= path;
  }
  return out;
}

// Each agent followed by its subagents, in the order they were first seen, so
// rows don't jump while everybody works. Returns [{agent, depth}].
export function agentTree(agents) {
  const children = new Map();
  const known = new Set(agents.map((a) => a.key));
  for (const a of agents) {
    const parent = known.has(a.parent) ? a.parent : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(a);
  }
  const out = [];
  const walk = (key, depth) => {
    for (const agent of (children.get(key) || []).sort((a, b) => a.index - b.index)) {
      out.push({ agent, depth });
      walk(agent.key, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

// The key and every agent under it.
export function familyOf(agents, key) {
  const out = new Set();
  let depthOfKey = null;
  for (const { agent, depth } of agentTree(agents)) {
    if (agent.key === key) depthOfKey = depth;
    else if (depthOfKey === null) continue;
    else if (depth <= depthOfKey) break;
    out.add(agent.key);
  }
  return out;
}

export function ago(ms) {
  const min = Math.floor(ms / 60000);
  if (min < 1) return ms < 10000 ? 'now' : `${Math.floor(ms / 1000)} s ago`;
  return min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`;
}

const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

// What an overlap says: {title, what}. nameOf gives an agent's name.
export function overlapText(o, nameOf) {
  const [a, b] = o.agents.map(nameOf);
  const [file, importer] = o.files;
  const merge = !o.separate ? '' : o.severity === 'warning'
    ? ' They are in different worktrees, so this will conflict when merged.'
    : ' They are in different worktrees, so this shows only when merged.';
  if (o.kind === 'depends') {
    return { title: `${importer} imports ${file}`, what: `${a} edited ${baseName(file)} and ${b} edited ${baseName(importer)}.${merge}` };
  }
  return { title: file, what: `${o.severity === 'warning' ? `${a} and ${b} both edited it` : `${a} edited it and ${b} read it`}.${merge}` };
}

const SVG = 'http://www.w3.org/2000/svg';
const MARK_SCALE = 0.8; // The mark is smaller than most rings, so its dashes are too.

// The ring an agent has in the graph, as a small picture.
export function agentMark(agent) {
  const { color, pattern } = agentStyle(agent ? agent.index : 0);
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('class', 'agent-mark');
  svg.setAttribute('aria-hidden', 'true');
  const ring = document.createElementNS(SVG, 'circle');
  for (const [k, v] of Object.entries({ cx: 6, cy: 6, r: 4.4, fill: 'none', 'stroke-width': pattern.width })) ring.setAttribute(k, v);
  if (pattern.dash.length) ring.setAttribute('stroke-dasharray', pattern.dash.map((d) => d * MARK_SCALE).join(' '));
  ring.style.stroke = `var(--agent-${color})`;
  svg.append(ring);
  return svg;
}

function el(tag, className, text = '') {
  const e = document.createElement(tag);
  if (className) e.className = className;
  e.textContent = text;
  return e;
}

const setText = (e, text) => { if (e.textContent !== text) e.textContent = text; };

// The rows are kept and updated in place, so focus and hover survive the
// updates that every call brings.
export class AgentList {
  constructor({ section, list, title, more, overlaps, overlapTitle, overlapList }, { onToggle, onJump, exists }) {
    Object.assign(this, { section, list, title, more, overlaps, overlapTitle, overlapList, onToggle, onJump, exists });
    this.rows = new Map();
    this.showIdle = false;
    this.shownOverlaps = '';
    this.last = null;
    more.addEventListener('click', () => { this.showIdle = !this.showIdle; this.render(this.last); });
    for (const [button, body] of [[title, list.parentElement], [overlapTitle, overlapList]]) {
      button.addEventListener('click', () => {
        body.hidden = !body.hidden;
        button.setAttribute('aria-expanded', String(!body.hidden));
      });
    }
  }

  createRow(agent) {
    const li = document.createElement('li');
    const button = el('button', 'agent');
    button.type = 'button';
    const name = el('span', 'name');
    const where = el('span', 'worktree');
    const file = el('span', 'file');
    const path = document.createElement('bdi');
    file.append(path);
    const time = el('span', 'time');
    button.append(agentMark(agent), name, where, time, file);
    button.addEventListener('click', () => this.onToggle(agent.key));
    li.append(button);
    return { li, button, name, where, path, time };
  }

  // agents: records from the server; last: key -> {path, ts}; now: the time shown.
  render(state) {
    this.last = state;
    const { agents, last, now, selected, overlaps, nameOf } = state;
    // One that has done nothing by now is shown only above its subagents.
    const byKey = new Map(agents.map((a) => [a.key, a]));
    const present = new Set();
    for (const key of last.keys()) for (let a = byKey.get(key); a; a = byKey.get(a.parent)) present.add(a.key);
    const tree = agentTree(agents).filter(({ agent }) => present.has(agent.key));
    const isIdle = ({ agent }) => !(now - (last.get(agent.key)?.ts ?? 0) < IDLE_MS) && !selected.has(agent.key);
    const folded = new Set();
    if (tree.length > MAX_LISTED) {
      // Bottom up, so a parent stays while an agent under it does.
      for (let i = tree.length - 1; i >= 0; i--) {
        const key = tree[i].agent.key;
        if (isIdle(tree[i]) && !tree.some((r) => r.agent.parent === key && !folded.has(r.agent.key))) folded.add(key);
      }
    }
    const shown = this.showIdle ? tree : tree.filter((r) => !folded.has(r.agent.key));
    this.section.hidden = !tree.length;
    setText(this.title, `Agents (${tree.length})`);
    this.more.hidden = !folded.size;
    setText(this.more, this.showIdle ? 'Hide idle agents' : `Show ${folded.size} idle agents`);

    const keys = new Set(shown.map((r) => r.agent.key));
    for (const [key, row] of this.rows) if (!keys.has(key)) { row.li.remove(); this.rows.delete(key); }
    shown.forEach((r, i) => {
      const { agent, depth } = r;
      if (!this.rows.has(agent.key)) this.rows.set(agent.key, this.createRow(agent));
      const row = this.rows.get(agent.key);
      if (this.list.children[i] !== row.li) this.list.insertBefore(row.li, this.list.children[i] || null);
      const { path = null, ts } = last.get(agent.key) || {};
      row.li.style.paddingLeft = `${Math.min(depth, 3) * 12}px`;
      row.button.classList.toggle('idle', isIdle(r));
      row.button.setAttribute('aria-pressed', String(selected.has(agent.key)));
      setText(row.name, agent.name);
      setText(row.where, agent.worktree ? `in ${agent.worktree}` : '');
      row.where.title = agent.worktree ? `Works in the worktree ${agent.worktree}` : '';
      setText(row.path, path ?? (ts ? 'No file yet' : 'Started the agents below'));
      setText(row.time, ts ? ago(now - ts) : '');
      row.button.title = [agent.name, path].filter(Boolean).join('\n');
    });
    this.renderOverlaps(overlaps, nameOf);
  }

  renderOverlaps(overlaps, nameOf) {
    this.overlaps.hidden = !overlaps.length;
    setText(this.overlapTitle, `Overlaps (${overlaps.length})`);
    const texts = overlaps.map((o) => ({ o, ...overlapText(o, nameOf), known: this.exists(o.files[0]) }));
    const content = JSON.stringify(texts);
    if (content === this.shownOverlaps) return;
    this.shownOverlaps = content;
    // Warnings first, then the newest.
    texts.reverse().sort((a, b) => (b.o.severity === 'warning') - (a.o.severity === 'warning'));
    this.overlapList.replaceChildren(...texts.map(({ o, title, what, known }) => {
      const li = el('li', o.severity);
      // A file that is gone, or only in a worktree, has no node to go to.
      const file = el(known ? 'button' : 'span', 'file', title);
      if (known) {
        file.type = 'button';
        file.addEventListener('click', () => this.onJump(o.files[0]));
      }
      li.append(el('strong', '', o.severity === 'warning' ? 'Warning' : 'Note'), file, el('p', '', what));
      return li;
    }));
  }
}
