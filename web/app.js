import { Tree, posixDir, visibleIn } from '/tree.js';
import { Renderer } from '/render.js';
import { Feed, MAX_ROWS as MAX_FEED_ROWS } from '/feed.js';
import { Panel } from '/panel.js';
import { SearchBox, fileFilter, topExtensions } from '/search.js';
import { Timeline, readHistory, heatAt, eventsBetween, statsFrom, trailPaths } from '/timeline.js';
import { THEMES } from '/theme.js';
import { AgentList, agentStyle, familyOf, lastWorkAt, overlapText, workAt } from '/agents.js';

const $ = (id) => document.getElementById(id);
const token = new URLSearchParams(location.search).get('t');
const api = (p) => `${p}${p.includes('?') ? '&' : '?'}t=${encodeURIComponent(token)}`;

const tree = new Tree();
const canvas = $('graph');
const renderer = new Renderer(canvas);
renderer.heatOf = (id) => tree.heatOf(id);
const worker = new Worker('/sim.worker.js');

let gen = 0;
let graph = { nodes: [], links: [] };
const generations = new Map();
let selected = null;
let truncated = false;
let clockOffset = 0;
let startedAt = Date.now();
const known = new Set();

const baseRadius = (n) => {
  if (n.kind === 'more') return 3;
  if (n.kind === 'file') return 2.6;
  if (n.parent === null) return 7.5;
  return n.expanded ? 4.6 : Math.min(11, 4.6 + 0.85 * Math.log2(1 + n.count));
};

// Rebuilds the visible graph and hands it to the layout worker.
function rebuildGraph() {
  const { nodes, links } = tree.visible();
  const fan = new Array(nodes.length).fill(0);
  for (const [s] of links) fan[s]++;
  nodes.forEach((n, i) => { n.r = baseRadius(n); n.fan = fan[i]; });
  graph = { nodes, links };
  const isFirst = known.size === 0;
  gen++;
  generations.set(gen, graph);
  worker.postMessage({
    type: 'graph',
    gen,
    first: isFirst,
    nodes: nodes.map((n) => ({ id: n.id, kind: n.kind, r: n.r, fan: n.fan, parent: n.parent })),
    links,
  });
  for (const n of nodes) {
    if (known.has(n.id)) continue;
    known.add(n.id);
    if (!isFirst) renderer.markBorn(n.id);
  }
  updateHeader();
  refreshDeps();
  refreshOverlays();
  refreshAgents();
}

worker.onmessage = ({ data }) => {
  const g = generations.get(data.gen);
  if (!g) return;
  for (const old of generations.keys()) if (old < data.gen) generations.delete(old);
  renderer.applyPositions(g, data.pos, data.idle, data.alpha);
  pendingPulses.splice(0).forEach(([path, status]) => pulsePath(path, status));
};

const pendingPulses = [];
function pulsePath(path, status) {
  const id = tree.nearestVisible(path);
  if (!renderer.pulse(id, status)) pendingPulses.push([path, status]);
  if (pendingPulses.length > 200) pendingPulses.length = 0;
}

function updateHeader() {
  const nodeCount = graph.nodes.length;
  const files = tree.files.size;
  const shown = graph.nodes.filter((n) => n.kind === 'file').length;
  const note = truncated ? ', first 100,000 files only'
    : shown < files ? `, ${files.toLocaleString()} files in repo` : '';
  metaCounts = `${nodeCount.toLocaleString()} nodes${note}`;
  renderMeta();
}
let metaCounts = '';

function renderMeta() {
  const s = Math.max(0, Math.floor((Date.now() + clockOffset - startedAt) / 1000));
  const hh = Math.floor(s / 3600);
  const mm = String(Math.floor(s / 60) % 60).padStart(hh ? 2 : 1, '0');
  const ss = String(s % 60).padStart(2, '0');
  $('meta').textContent = `${metaCounts}, session ${hh ? `${hh}:` : ''}${mm}:${ss}`;
}
setInterval(() => { renderMeta(); refreshAgents(); }, 1000);

// Feed ------------------------------------------------------------------
const feed = new Feed($('feed-list'), $('feed-empty'), {
  onFocus: (path) => jumpTo(path),
  // With one agent there is nobody to tell it from.
  agentOf: (key) => (agents.size > 1 && agents.get(key)) || null,
});

// Agents ----------------------------------------------------------------
const agents = new Map(); // key -> the server's record
const running = new Map(); // id of a call that has not ended -> {agent, paths}
let overlaps = [];
let ringsShown = '';

const nameOf = (key) => agents.get(key)?.name ?? 'An agent';

const agentList = new AgentList({
  section: $('agents'), list: $('agent-list'), title: $('agents-title'), more: $('agents-more'),
  overlaps: $('overlaps'), overlapTitle: $('overlaps-title'), overlapList: $('overlap-list'),
}, {
  onToggle: (key) => {
    if (!filters.agents.delete(key)) filters.agents.add(key);
    onFiltersChanged();
  },
  onJump: (path) => jumpTo(path),
});
if (innerWidth <= 720) $('agents-title').click(); // Too narrow to have it open over the graph.

function setAgent(record) {
  const known = agents.get(record.key);
  agents.set(record.key, record);
  if (known && known.name === record.name && known.parent === record.parent) return;
  renderSessions();
  feed.refresh();
}

// The rings and the list, for now or for the time being replayed.
function refreshAgents() {
  const t = timeline.live ? Date.now() + clockOffset : timeline.t;
  const only = chosenAgents();
  const rings = new Map(); // node id -> agent keys, as several paths can share a closed folder
  for (const [path, keys] of workAt(history.events, t, timeline.live ? running.values() : [])) {
    const id = tree.nearestVisible(path);
    for (const key of keys) {
      if (!agents.has(key) || (only && !only.has(key))) continue;
      if (!rings.has(id)) rings.set(id, new Set());
      rings.get(id).add(key);
    }
  }
  const content = JSON.stringify([...rings].map(([id, keys]) => [id, [...keys]]));
  if (content !== ringsShown) {
    ringsShown = content;
    atWork = new Map([...rings].map(([id, keys]) => [id, [...keys].map((k) => agents.get(k)).sort((a, b) => a.index - b.index)]));
    renderer.setRings(new Map([...atWork].map(([id, list]) => [id, list.map((a) => agentStyle(a.index))])));
  }
  const last = timeline.live
    ? new Map([...agents.values()].filter((a) => a.lastAt).map((a) => [a.key, { path: a.lastPath, ts: a.lastAt }]))
    : lastWorkAt(history.events, t);
  const family = filters.session ? familyOf([...agents.values()], filters.session) : null;
  agentList.render({
    agents: [...agents.values()].filter((a) => !family || family.has(a.key)),
    last, now: t, selected: filters.agents, nameOf,
    overlaps: overlaps.filter((o) => o.ts <= t && !(o.endedAt <= t) && (!only || o.agents.some((k) => only.has(k)))),
  });
}
let atWork = new Map(); // node id -> the agents whose rings it has

// Detail panel ----------------------------------------------------------
const panel = new Panel($('panel'), $('panel-body'), $('panel-close'), {
  onJump: (path) => jumpTo(path),
  onClose: () => select(null),
  onFindPath: (path) => search.open('path', `Path from ${path.slice(path.lastIndexOf('/') + 1)} to…`),
  onBlastHighlight: (on) => {
    if (panel.extras.blast) panel.extras.blast.on = on;
    rerenderPanel();
    refreshOverlays();
  },
  onClearPath: () => clearPath(),
  onWorktree: (name) => {
    worktree = name;
    if (!detail) return;
    loadSource(detail.path, stampOf(detail));
    rerenderPanel();
  },
  nameOf,
});
let worktree = null; // Where the panel's contents are from; null for this checkout.
let detail = null;
let summaryOpen = false;

async function getJSON(p) {
  try {
    const res = await fetch(api(p));
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function rerenderPanel() {
  if (!detail || detail.path !== selected) return;
  panel.render(detail, source && source.id === selected ? source.data : undefined, worktree);
}

// Dependents change only when the index does, so they are fetched once per
// selection and again after each index.
let blastStale = false;
async function loadBlast(id) {
  const keep = panel.extras.blast && panel.extras.blast.id === id ? panel.extras.blast : null;
  if (keep && !blastStale) return;
  blastStale = false;
  if (!keep) panel.extras.blast = { id, loading: true, on: false, expanded: false };
  const data = await getJSON(`/api/blast?id=${encodeURIComponent(id)}`);
  if (selected !== id || !panel.extras.blast || panel.extras.blast.id !== id) return;
  panel.extras.blast = data ? { id, data, on: panel.extras.blast.on, expanded: panel.extras.blast.expanded } : null;
  rerenderPanel();
  refreshOverlays();
}

async function showPath(from, to) {
  const res = await getJSON(`/api/path?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  if (selected !== from || !res) return;
  panel.extras.path = { to, steps: res.path };
  rerenderPanel();
  refreshOverlays();
}

function clearPath() {
  if (!panel.extras.path) return;
  panel.extras.path = null;
  rerenderPanel();
  refreshOverlays();
}

function openSummary() {
  if (selected) select(null);
  summaryOpen = true;
  panel.open();
  panel.renderSummary(null);
  loadSummary();
}

// Of the time being replayed. One request at a time: while one is out, the next
// waits, and asks for what is shown by then.
let summaryAsked = null; // 'out', or 'again' when it is out of date already.
let pressing = false; // In the panel: redrawing it now would lose the click.
let summaryWaits = false;
async function loadSummary() {
  if (pressing) { summaryWaits = true; return; }
  if (summaryAsked) { summaryAsked = 'again'; return; }
  summaryAsked = 'out';
  const query = summaryScope();
  const scope = String(query);
  if (!timeline.live) query.set('until', Math.floor(timeline.t));
  const who = filters.agents.size ? [...filters.agents].map(nameOf).join(', ')
    : filters.session ? `${nameOf(filters.session)} and its subagents` : 'All agents';
  const data = await getJSON(`/api/summary?${query}`);
  const again = summaryAsked === 'again';
  summaryAsked = null;
  if (!summaryOpen || selected) return;
  if (pressing) { summaryWaits = true; return; }
  // Another time is near enough to show meanwhile; other agents are not.
  if (!again || (data && scope === String(summaryScope()))) panel.renderSummary(data, who, !data);
  if (again) loadSummary();
}

function summaryScope() {
  const query = new URLSearchParams([...filters.agents].map((k) => ['agent', k]));
  if (filters.session) query.set('session', filters.session);
  return query;
}

$('panel-body').addEventListener('pointerdown', () => { pressing = true; });
for (const end of ['pointerup', 'pointercancel']) {
  // After the click, which comes right after the button goes up.
  addEventListener(end, () => setTimeout(() => {
    pressing = false;
    if (!summaryWaits) return;
    summaryWaits = false;
    if (summaryOpen && !selected) loadSummary();
  }), true);
}

async function loadDetail(id) {
  let res;
  try { res = await fetch(api(`/api/file?id=${encodeURIComponent(id)}`)); } catch { return; }
  if (selected !== id) return;
  if (!res.ok) { panel.showGone(id); detail = null; refreshDeps(); return; }
  detail = await res.json();
  if (selected !== id) return;
  if (!detail.indexing && !detail.missing) loadBlast(id);
  // Contents and diff cost a disk read and git runs, so they are fetched only
  // when the file is opened or its size or mtime moved, whoever changed it.
  const stamp = stampOf(detail);
  const fresh = source && source.id === id && source.stamp === stamp;
  panel.render(detail, fresh ? source.data : undefined, worktree);
  refreshDeps();
  if (!fresh) loadSource(id, stamp);
}

let source = null; // {id, stamp, data}; data is undefined while loading.
const stampOf = (d) => `${d.mtimeMs}:${d.size}:${JSON.stringify(d.worktrees)}`;

async function loadSource(id, stamp) {
  const mine = { id, stamp, data: undefined };
  source = mine;
  try {
    const res = await fetch(api(`/api/source?id=${encodeURIComponent(id)}${worktree ? `&worktree=${encodeURIComponent(worktree)}` : ''}`));
    mine.data = res.ok ? await res.json() : null;
  } catch {
    mine.data = null;
  }
  if (source !== mine || selected !== id || !detail || detail.path !== id) return;
  panel.render(detail, mine.data, worktree);
}

function refreshDeps() {
  if (!selected) return;
  const targets = detail && detail.path === selected && !detail.missing ? detail : null;
  const out = targets ? targets.imports.flatMap((i) => i.targets).map((t) => tree.nearestVisible(t)) : [];
  const incoming = targets ? targets.importedBy.map((t) => tree.nearestVisible(t)) : [];
  renderer.setSelection(selected, { out, in: incoming });
}

function select(id) {
  if (id !== selected) {
    panel.extras = { blast: null, path: null };
    if (search.isOpen && search.mode === 'path') search.close();
  }
  selected = id;
  if (worktree) source = null; // Else the same file, opened again, would show the worktree's.
  worktree = null;
  detail = null;
  summaryOpen = false;
  refreshOverlays();
  if (id) {
    panel.open();
    renderer.setSelection(id);
    loadDetail(id);
  } else {
    panel.close();
    renderer.setSelection(null);
  }
}

const PANEL_WIDTH = 520; // As in style.css.
function jumpTo(path) {
  // One without a node may be in a worktree, or gone; the panel says which.
  if (!tree.files.has(path) && !tree.folders.has(path)) { select(path); return; }
  const before = tree.nearestVisible(path);
  tree.reveal(path);
  if (before !== path) rebuildGraph();
  renderer.focusOn(path, tree.files.has(path) && innerWidth > 720 ? PANEL_WIDTH : 0);
  if (tree.files.has(path)) select(path);
  else if (selected) select(null);
}

// Server stream ---------------------------------------------------------
const stream = new EventSource(api('/api/events'));
const notice = (text) => {
  $('notice').hidden = !text;
  $('notice').textContent = text || '';
};

// A server that was stopped refuses each attempt, which the browser goes on with;
// one started again has another address.
let failures = 0;
stream.addEventListener('open', () => { failures = 0; notice(''); });
stream.addEventListener('error', () => {
  failures++;
  notice(stream.readyState === EventSource.CLOSED || failures > 2
    ? 'The server has stopped. Run node-code start, or /node-code:codebase-map in Claude Code, and use the page that opens.'
    : 'Lost connection to the server. Retrying.');
});

// Heat, history and replay ------------------------------------------------
// Session stats per file are kept here, so the heat source can switch back to
// them and the status filter can read them.
const sessionStats = new Map();
let heatSource = 'session'; // or 'git'
let gitHeat = null;
let history = { startedAt: Date.now(), events: [] };
// While replaying, live changes wait here and are applied on return to Live.
// They are coalesced so a long pause stays small: the latest snapshot, then
// the latest version of each feed entry and of each file's stats. Pulses are
// dropped, since they would be stale by then.
const MAX_HISTORY = 20000; // Matches the server's cap.
let pending = null;
const newPending = (snapshot = null) => ({ snapshot, entries: new Map(), stats: new Map(), heatReset: false, heat: null });

function bufferActivity({ entry, stats }) {
  pending ??= newPending();
  pending.entries.delete(entry.id); // Re-insert, so the order stays oldest first.
  pending.entries.set(entry.id, entry);
  if (pending.entries.size > MAX_FEED_ROWS) pending.entries.delete(pending.entries.keys().next().value);
  for (const [p, st] of Object.entries(stats)) pending.stats.set(p, st);
}

function bufferHeatReset() {
  pending ??= newPending();
  pending.heatReset = true;
  pending.heat = null;
  for (const [p, st] of pending.stats) pending.stats.set(p, { ...st, heat: 0 });
}

function bufferHeatRestored(heat) {
  pending ??= newPending();
  pending.heat = heat;
  for (const [p, st] of pending.stats) pending.stats.set(p, { ...st, heat: heat[p] ?? st.heat });
}

function flushPending() {
  const b = pending;
  pending = null;
  if (!b) return;
  if (b.snapshot) applySnapshotActivity(b.snapshot);
  if (b.heatReset) for (const st of sessionStats.values()) st.heat = 0;
  if (b.heat) setHeats(b.heat);
  for (const e of b.entries.values()) feed.upsert(e);
  for (const [p, st] of b.stats) sessionStats.set(p, st);
  if (selected) loadDetail(selected);
}

// Keeps the page's history current from activity messages, so it is fetched
// only on connect and when replay starts.
function addHistoryEvent(ev) {
  const h = history.events;
  h.push(ev);
  if (h.length >= 2 * MAX_HISTORY) h.splice(0, h.length - MAX_HISTORY);
  scopedCache = null;
}

function setHeats(heat) {
  for (const [p, h] of Object.entries(heat)) if (sessionStats.has(p)) sessionStats.get(p).heat = h;
}

function setStats(stats) {
  for (const [p, s] of Object.entries(stats)) {
    sessionStats.set(p, s);
    if (heatSource === 'session' && timeline.live) tree.setHeat(p, s.heat);
  }
}

// Puts the heat of the current source into the tree: the replay at the
// scrubbed time, git history, or this server run's session stats.
function applyHeat() {
  tree.clearHeat();
  if (!timeline.live) for (const [p, n] of heatAt(history.events, timeline.t)) tree.setHeat(p, n);
  else if (heatSource === 'git' && gitHeat) for (const [p, n] of Object.entries(gitHeat)) tree.setHeat(p, n);
  else for (const [p, s] of sessionStats) tree.setHeat(p, s.heat);
  renderer.invalidate();
}

async function loadHistory() {
  const h = await readHistory((from) => getJSON(`/api/history?from=${from}`));
  if (!h) return;
  history = h;
  scopedCache = null;
  timeline.setStart(h.startedAt);
  if (chosenAgents()) { refreshFeedFilter(); refreshOverlays(); }
  refreshAgents();
}

function onTimeline({ live, t, prev, playing }) {
  if (live) {
    replaying = false;
    flushPending();
    applyHeat();
    refreshFeedFilter();
    refreshOverlays();
    refreshAgents();
    if (summaryOpen) loadSummary();
    return;
  }
  if (!replaying) {
    replaying = true;
    // The page's copy may lag the server; replay what the server has now.
    loadHistory().then(() => {
      if (timeline.live) return;
      applyHeat();
      refreshFeedFilter();
      if (trailOn) refreshOverlays();
    });
  }
  const crossed = playing && t > prev ? eventsBetween(history.events, prev, t) : null;
  if (crossed) {
    if (!crossed.length) return;
    for (const ev of crossed) {
      for (const p of ev.touched || []) tree.setHeat(p, (tree.heat.get(p) || 0) + 1);
      for (const p of ev.pulses || []) pulsePath(p.path, p.status);
    }
    renderer.invalidate();
    // Playback calls this every frame; the feed and overlays need only a few
    // updates a second. Pausing or going Live refreshes them fully.
    const now = performance.now();
    if (now - lastReplayRefresh < REPLAY_REFRESH_MS) return;
    lastReplayRefresh = now;
  } else applyHeat();
  refreshAgents();
  refreshFeedFilter();
  if (trailOn) refreshOverlays();
  if (summaryOpen) loadSummary();
}
let replaying = false;
let lastReplayRefresh = 0;
const REPLAY_REFRESH_MS = 250;

const timeline = new Timeline(
  { live: $('tl-live'), play: $('tl-play'), speed: $('tl-speed'), slider: $('tl-slider'), label: $('tl-label') },
  { now: () => Date.now() + clockOffset, onChange: onTimeline },
);

// Filters ---------------------------------------------------------------
const filters = { exts: new Set(), status: 'all', session: '', agents: new Set() };
let scopedCache = null;

const filterActive = () => filters.exts.size > 0 || filters.status !== 'all' || !!filters.session || filters.agents.size > 0;

// The agents the filters leave, or null for all: those picked in the list, else
// the chosen session with its subagents.
function chosenAgents() {
  if (filters.agents.size) return filters.agents;
  return filters.session ? familyOf([...agents.values()], filters.session) : null;
}

// A path predicate for the extension and status filters. With agents chosen,
// stats come from that slice of the history; scoped also keeps
// only files that slice touched (the graph wants that, the feed does not).
function pathFilter(scoped) {
  const chosen = chosenAgents();
  let stats = sessionStats;
  if (chosen) {
    const key = JSON.stringify([...chosen]);
    if (!scopedCache || scopedCache.key !== key) scopedCache = { key, stats: statsFrom(history.events, chosen) };
    stats = scopedCache.stats;
  }
  return fileFilter({ exts: filters.exts, status: filters.status, stats, scoped: scoped && !!chosen });
}

function refreshFeedFilter() {
  const match = pathFilter(false);
  const chosen = chosenAgents();
  const { live, t } = timeline;
  if (!match && !chosen && live) { feed.setFilter(null); return; }
  feed.setFilter((e) => (!chosen || chosen.has(e.agent))
    && (live || e.ts <= t) && (!match || e.paths.some(match)));
}

function onFiltersChanged() {
  $('f-clear').hidden = !filterActive();
  refreshFeedFilter();
  refreshOverlays();
  refreshAgents();
  if (summaryOpen) openSummary();
}

function renderChips() {
  const exts = topExtensions(tree.files.keys());
  for (const e of filters.exts) if (!exts.includes(e)) exts.push(e);
  const box = $('ext-chips');
  if (box.dataset.exts === exts.join(' ')) return;
  box.dataset.exts = exts.join(' ');
  box.replaceChildren(...exts.map((ext) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = `.${ext}`;
    b.setAttribute('aria-pressed', String(filters.exts.has(ext)));
    b.addEventListener('click', () => {
      if (filters.exts.has(ext)) filters.exts.delete(ext);
      else filters.exts.add(ext);
      b.setAttribute('aria-pressed', String(filters.exts.has(ext)));
      onFiltersChanged();
    });
    return b;
  }));
}

// The sessions nobody else started; choosing one takes its subagents along.
function renderSessions() {
  const roots = [...agents.values()].filter((a) => a.parent === null);
  $('f-session').replaceChildren(new Option('All sessions', ''), ...roots.map((a) => new Option(a.name, a.key)));
  $('f-session').value = filters.session;
  $('f-session').hidden = roots.length < 2 && !filters.session;
}

$('f-status').addEventListener('change', (e) => { filters.status = e.target.value; onFiltersChanged(); });
$('f-session').addEventListener('change', (e) => {
  filters.session = e.target.value;
  filters.agents.clear(); // They may not be of this session.
  onFiltersChanged();
});
$('f-clear').addEventListener('click', () => {
  Object.assign(filters, { exts: new Set(), status: 'all', session: '', agents: new Set() });
  $('f-status').value = 'all';
  renderSessions();
  $('ext-chips').dataset.exts = '';
  renderChips();
  onFiltersChanged();
});

// Overlays --------------------------------------------------------------
let insightsOn = false;
let insights = null;
let trailOn = false;

// Highlights, trail and dimming all hold node ids, which change whenever the
// visible tree does, so they are all recomputed here from their paths.
function refreshOverlays() {
  const shown = new Set(graph.nodes.map((n) => n.id));
  const bright = new Set(selected ? [visibleIn(selected, shown)] : []);
  const unique = (paths) => [...new Set(paths.map((p) => visibleIn(p, shown)))];
  const chain = (paths) => paths.map((p) => visibleIn(p, shown)).filter((id, i, a) => id !== a[i - 1]);
  const set = (name, ids) => {
    renderer.setHighlight(name, ids);
    if (ids) for (const id of ids) bright.add(id);
  };
  const { blast, path } = panel.extras;
  set('blast', blast && blast.on && blast.data ? unique(blast.data.dependents.map((d) => d.path)) : null);
  set('path', path && path.steps ? chain(path.steps.map((s) => s.path)) : null);
  set('cycles', insights ? unique(insights.cycles.flat()) : null);
  set('later', insights ? unique(insights.laterCycles.flat()) : null);
  set('hubs', insights ? unique(insights.hubs.map((h) => h.path)) : null);
  set('orphans', insights ? unique(insights.orphans) : null);
  const trail = trailOn ? chain(trailPaths(feed.visibleEntries(), (p) => tree.files.has(p))) : null;
  renderer.setTrail(trail && trail.length ? trail : null);
  if (trail) for (const id of trail) bright.add(id);

  const match = pathFilter(true);
  if (!match) { renderer.setDim(null); return; }
  // A folder stays bright when anything under it matches.
  for (const p of tree.files.keys()) {
    if (!match(p)) continue;
    let id = visibleIn(p, shown);
    while (!bright.has(id)) {
      bright.add(id);
      if (id === '.') break;
      id = posixDir(id);
    }
  }
  renderer.setDim(bright);
}

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const cyclesText = (groups) => (groups.length
  ? `${count(groups.flat().length, 'file')} in ${count(groups.length, 'import cycle')}`
  : 'No import cycles');

async function loadInsights() {
  const d = await getJSON('/api/insights');
  if (!insightsOn) return;
  insights = d;
  const legend = $('insights-legend');
  legend.hidden = !d;
  if (d) {
    $('ins-cycles').textContent = cyclesText(d.cycles);
    $('ins-later-row').hidden = !d.laterCycles.length;
    $('ins-later').textContent = `${cyclesText(d.laterCycles)} only through later imports`;
    $('ins-hubs').textContent = `Most imported (${d.hubs.length})`;
    $('ins-orphans').textContent = `Unconnected (${d.orphans.length})`;
    legend.title = d.indexing ? 'Still indexing, so this may be incomplete.' : '';
  }
  refreshOverlays();
}

// Server stream handlers --------------------------------------------------
function applySnapshotActivity(d) {
  sessionStats.clear();
  for (const [p, s] of Object.entries(d.touches)) sessionStats.set(p, s);
  feed.reset(d.feed);
  for (const a of d.alerts || []) feed.mark(a.entryId, alertText(a));
  applyHeat();
}

stream.addEventListener('snapshot', (e) => {
  const d = JSON.parse(e.data);
  clockOffset = d.now - Date.now();
  startedAt = d.startedAt;
  truncated = d.truncated;
  document.title = `${d.repo} graph`;
  $('repo').textContent = d.repo;
  renderer.rootName = d.repo;
  agents.clear();
  for (const a of d.agents) agents.set(a.key, a);
  running.clear();
  overlaps = d.overlaps;
  renderSessions();
  renderer.leftInset = agents.size && innerWidth > 1100 ? 270 : 0;
  tree.setFiles(d.files);
  if (timeline.live) applySnapshotActivity(d);
  else pending = newPending({ touches: d.touches, feed: d.feed, alerts: d.alerts });
  renderChips();
  refreshFeedFilter();
  rebuildGraph();
  if (selected) loadDetail(selected);
  loadHistory();
});

stream.addEventListener('tree', (e) => {
  const { added, removed } = JSON.parse(e.data);
  for (const [p, size] of added) {
    tree.addFile(p, size);
    if (selected === p) loadDetail(p);
  }
  for (const p of removed) {
    tree.removeFile(p);
    if (selected === p) loadDetail(p);
  }
  renderChips();
  rebuildGraph();
});

function applyActivity({ entry, pulses, stats }) {
  feed.upsert(entry);
  setStats(stats);
  for (const p of pulses) pulsePath(p.path, p.status);
  const counted = Object.keys(stats).length > 0;
  if (counted) renderer.invalidate();
  if (trailOn || (counted && (filters.status !== 'all' || chosenAgents()))) refreshOverlays();
  if (selected && (selected in stats || entry.paths.includes(selected))) loadDetail(selected);
}

stream.addEventListener('activity', (e) => {
  const data = JSON.parse(e.data);
  const { entry } = data;
  for (const a of data.agents || []) setAgent(a);
  if (data.event) addHistoryEvent(data.event);
  if (entry.pending && entry.kind !== 'search') running.set(entry.id, { agent: entry.agent, paths: entry.paths });
  else running.delete(entry.id);
  if (timeline.live) applyActivity(data);
  else bufferActivity(data);
  refreshAgents();
  if (window.__ncSeen) window.__ncSeen.push({ id: data.entry.id, verb: data.entry.verb, pulses: data.pulses, at: Date.now(), hookAt: data.hookAt });
});

stream.addEventListener('index', () => {
  blastStale = true;
  if (selected) loadDetail(selected);
  if (insightsOn) loadInsights();
});

function resetSessionHeat() {
  for (const s of sessionStats.values()) s.heat = 0;
  applyHeat();
}

stream.addEventListener('heat-reset', () => {
  if (timeline.live) resetSessionHeat();
  else bufferHeatReset();
  if (selected) loadDetail(selected);
});

stream.addEventListener('heat-restored', (e) => {
  const { heat } = JSON.parse(e.data);
  dropResetNote(); // It may have been undone from another page.
  if (timeline.live) { setHeats(heat); applyHeat(); } else bufferHeatRestored(heat);
  if (selected) loadDetail(selected);
});

function alertText(a) {
  if (a.kind === 'thrash') return `${a.path} edited ${a.count} times in 10 minutes`;
  return `"${a.label}" failed ${a.count} times in a row`;
}

const MAX_TOASTS = 4;
const NOTE_MS = 12000; // A note leaves by itself; it stays in the list.

// path, if any, is where a click on the text goes.
// id, if any, is that of the overlap it tells of.
// action, if any, is a button {label, run} under the text.
function addToast(kind, heading, message, path, id = '', action = null) {
  const box = $('toasts');
  const toast = document.createElement('div');
  toast.className = `toast ${kind}`;
  toast.dataset.overlap = id;
  toast.setAttribute('role', 'status');
  const title = document.createElement('strong');
  title.textContent = heading;
  const text = document.createElement(path ? 'button' : 'p');
  text.className = 'text';
  text.textContent = message;
  if (path) {
    text.type = 'button';
    text.addEventListener('click', () => jumpTo(path));
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'close';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Dismiss');
  close.addEventListener('click', () => toast.remove());
  toast.append(title, text);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'action';
    button.textContent = action.label;
    button.addEventListener('click', () => { toast.remove(); action.run(); });
    toast.append(button);
  }
  toast.append(close);
  box.append(toast);
  if (kind === 'note') setTimeout(() => toast.remove(), NOTE_MS);
  // Notes make way first, so a burst of them can't hide a warning. One that offers
  // something stays on top of the limit: it can't be got back.
  const plain = () => [...box.children].filter((t) => !t.querySelector('.action'));
  for (let all = plain(); all.length > MAX_TOASTS; all = plain()) (all.find((t) => t.matches('.note')) || all[0]).remove();
}

stream.addEventListener('alert', (e) => {
  const a = JSON.parse(e.data);
  feed.mark(a.entryId, alertText(a));
  addToast(a.kind, a.kind === 'thrash' ? 'Same file, many edits' : 'Same command keeps failing', alertText(a), a.path);
});

const MAX_OVERLAPS = 300; // Matches the server's cap.
const OVERLAP_TITLES = {
  warning: 'Two agents edited the same file',
  note: 'An agent edited what another read',
  depends: 'Two agents edited files that depend on each other',
};
stream.addEventListener('overlap', (e) => {
  const o = JSON.parse(e.data);
  overlaps = [...overlaps.filter((x) => x.id !== o.id), o].slice(-MAX_OVERLAPS);
  refreshAgents();
  for (const toast of [...$('toasts').children]) if (toast.dataset.overlap === o.id) toast.remove();
  if (o.endedAt) return;
  const { title, what } = overlapText(o, nameOf);
  addToast(o.severity, OVERLAP_TITLES[o.kind === 'depends' ? 'depends' : o.severity], `${title}: ${what}`,
    o.files[0], o.id);
});

// Controls --------------------------------------------------------------
$('heat-toggle').addEventListener('click', (e) => {
  renderer.heatVisible = !renderer.heatVisible;
  e.target.textContent = renderer.heatVisible ? 'Hide heat' : 'Show heat';
  renderer.invalidate();
});
const post = (p) => fetch(api(p), { method: 'POST' }).catch(() => null);
$('heat-reset').addEventListener('click', async () => {
  const res = await post('/api/heat/reset');
  if (!res?.ok) return;
  dropResetNote();
  addToast('note', 'Heat was reset', 'Counts in the details panel stay.', null, 'heat-reset',
    { label: 'Undo', run: undoReset });
});
function dropResetNote() {
  for (const old of [...$('toasts').children]) if (old.dataset.overlap === 'heat-reset') old.remove();
}
async function undoReset() {
  const res = await post('/api/heat/restore');
  if (res?.ok) return;
  addToast('note', 'Heat was not restored', res ? 'It was already undone.' : 'The server did not answer.', null);
}
$('heat-source').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  if (heatSource === 'git') heatSource = 'session';
  else {
    const g = await getJSON('/api/git-heat');
    if (!g || !g.available) {
      btn.textContent = 'No git history';
      return;
    }
    gitHeat = g.counts;
    heatSource = 'git';
  }
  btn.textContent = heatSource === 'git' ? 'Heat: git, 90 days' : 'Heat: this session';
  btn.setAttribute('aria-pressed', String(heatSource === 'git'));
  applyHeat();
});
$('feed-toggle').addEventListener('click', (e) => {
  const closed = $('feed').classList.toggle('closed');
  e.target.textContent = closed ? 'Show activity' : 'Hide activity';
  e.target.setAttribute('aria-expanded', String(!closed));
});
$('insights-toggle').addEventListener('click', (e) => {
  insightsOn = !insightsOn;
  e.currentTarget.setAttribute('aria-pressed', String(insightsOn));
  if (insightsOn) loadInsights();
  else {
    insights = null;
    $('insights-legend').hidden = true;
    refreshOverlays();
  }
});
$('trail-toggle').addEventListener('click', (e) => {
  trailOn = !trailOn;
  e.currentTarget.setAttribute('aria-pressed', String(trailOn));
  refreshOverlays();
});
$('summary-open').addEventListener('click', () => openSummary());
$('search-open').addEventListener('click', () => search.open());

$('export-png').addEventListener('click', async () => {
  let blob;
  try { blob = await renderer.exportPNG(); } catch { return; }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${$('repo').textContent || 'repo'}-graph.png`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

// Theme: auto follows the system, remembered per browser like motion.
const THEME_KEY = 'node-code:theme';
const THEME_MODES = ['auto', 'light', 'dark'];
let themeMode = (() => {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (THEME_MODES.includes(saved)) return saved;
  } catch { /* storage unavailable: use the default */ }
  return 'auto';
})();
const lightQuery = matchMedia('(prefers-color-scheme: light)');

function applyTheme() {
  const resolved = themeMode === 'auto' ? (lightQuery.matches ? 'light' : 'dark') : themeMode;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  renderer.setTheme(resolved);
  // Overlay colors come from the canvas palette so the legend matches the rings.
  for (const k of ['blast', 'path', 'cycles', 'later', 'hubs', 'orphans', 'trail']) root.style.setProperty(`--t-${k}`, THEMES[resolved][k]);
  THEMES[resolved].agents.forEach((c, i) => root.style.setProperty(`--agent-${i}`, c));
  $('theme-toggle').textContent = `Theme: ${themeMode}`;
}
$('theme-toggle').addEventListener('click', () => {
  themeMode = THEME_MODES[(THEME_MODES.indexOf(themeMode) + 1) % THEME_MODES.length];
  try { localStorage.setItem(THEME_KEY, themeMode); } catch { /* not remembered */ }
  applyTheme();
});
lightQuery.addEventListener('change', () => { if (themeMode === 'auto') applyTheme(); });
applyTheme();

// Search ----------------------------------------------------------------
const search = new SearchBox($('search'), $('search-input'), $('search-title'), $('search-results'), $('search-status'), {
  paths: () => tree.files.keys(),
  onPick: (path, mode) => {
    if (mode === 'path' && selected) showPath(selected, path);
    else jumpTo(path);
  },
});

// Ambient motion: on unless paused, remembered per browser. It also stops while
// the tab is hidden so the layout worker isn't computing for nobody.
const MOTION_KEY = 'node-code:motion';
let motionOn = (() => {
  try {
    const saved = localStorage.getItem(MOTION_KEY);
    if (saved !== null) return saved === 'on';
  } catch { /* storage unavailable: use the default */ }
  return !matchMedia('(prefers-reduced-motion: reduce)').matches;
})();

function applyMotion() {
  worker.postMessage({ type: 'motion', on: motionOn && !document.hidden });
  $('motion-toggle').textContent = motionOn ? 'Pause motion' : 'Resume motion';
}
$('motion-toggle').addEventListener('click', () => {
  motionOn = !motionOn;
  try { localStorage.setItem(MOTION_KEY, motionOn ? 'on' : 'off'); } catch { /* not remembered */ }
  applyMotion();
});
document.addEventListener('visibilitychange', applyMotion);
applyMotion();
addEventListener('keydown', (e) => {
  if (search.isOpen) {
    if (e.key === 'Escape') search.close();
    return;
  }
  const typing = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]');
  if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey) && !e.altKey) {
    e.preventDefault();
    search.open();
  } else if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    search.open();
  } else if (e.key === 'Escape' && (selected || summaryOpen)) select(null);
});

// Pointer: pan, zoom, drag, hover, click --------------------------------
const tooltip = $('tooltip');
const CLICK_SLOP = 4;
let drag = null;

function nodeTitle(n) {
  const here = atWork.get(n.id);
  return here ? `${nodeName(n)}\nWorking here: ${here.map((a) => a.name).join(', ')}` : nodeName(n);
}

function nodeName(n) {
  if (n.kind === 'folder') return `${n.id === '.' ? $('repo').textContent : n.id} (${n.count.toLocaleString()} ${n.count === 1 ? 'file' : 'files'})`;
  if (n.kind === 'more') return `Show ${n.count.toLocaleString()} more files`;
  return n.id;
}

function setHover(n, x, y) {
  const id = n ? n.id : null;
  canvas.style.cursor = drag && drag.moved ? 'grabbing' : n ? 'pointer' : 'grab';
  if (renderer.hover !== id) { renderer.hover = id; renderer.invalidate(); }
  if (!n) { tooltip.hidden = true; return; }
  tooltip.hidden = false;
  tooltip.textContent = nodeTitle(n);
  const flip = x > innerWidth - 300;
  tooltip.style.left = flip ? 'auto' : `${x + 12}px`;
  tooltip.style.right = flip ? `${innerWidth - x + 12}px` : 'auto';
  tooltip.style.top = `${y + 12}px`;
}

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  const n = renderer.nodeAt(e.clientX, e.clientY);
  drag = { node: n, startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, moved: false };
});

canvas.addEventListener('pointermove', (e) => {
  if (!drag) {
    setHover(renderer.nodeAt(e.clientX, e.clientY), e.clientX, e.clientY);
    return;
  }
  if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < CLICK_SLOP) return;
  drag.moved = true;
  tooltip.hidden = true;
  canvas.style.cursor = 'grabbing';
  if (drag.node) {
    const w = renderer.toWorld(e.clientX, e.clientY);
    worker.postMessage({ type: 'drag', id: drag.node.id, x: w.x, y: w.y });
    renderer.autoFit = false;
  } else renderer.panBy(e.clientX - drag.x, e.clientY - drag.y);
  drag.x = e.clientX;
  drag.y = e.clientY;
});

canvas.addEventListener('pointerup', () => {
  if (!drag) return;
  const { node, moved } = drag;
  drag = null;
  if (moved) {
    if (node) worker.postMessage({ type: 'release', id: node.id });
    return;
  }
  if (!node) { if (selected) select(null); return; }
  if (node.kind === 'file') {
    select(node.id === selected ? null : node.id);
    if (selected && innerWidth > 720) renderer.keepClear(node.id, PANEL_WIDTH);
  }
  else if (node.kind === 'folder') {
    if (node.id !== '.') { tree.toggle(node.id); rebuildGraph(); }
  } else {
    tree.showMore(node.parent);
    rebuildGraph();
  }
});

// The system can cancel a pointer mid-drag (a gesture, switching apps); without
// this the node would stay pinned and the next move would keep dragging.
function cancelDrag() {
  if (!drag) return;
  if (drag.node && drag.moved) worker.postMessage({ type: 'release', id: drag.node.id });
  drag = null;
  canvas.style.cursor = 'grab';
}
canvas.addEventListener('pointercancel', cancelDrag);
canvas.addEventListener('lostpointercapture', cancelDrag);

canvas.addEventListener('pointerleave', () => setHover(null));

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  // Pinch arrives as ctrl+wheel with small deltas; scale it up to feel the same.
  const speed = e.ctrlKey ? 0.012 : 0.0016;
  renderer.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * speed));
  tooltip.hidden = true;
}, { passive: false });

if (renderer.frameTimes) window.__nc = { renderer, tree, pulsePath, worker, rebuildGraph };
if (new URLSearchParams(location.search).has('perf')) window.__ncSeen = [];
