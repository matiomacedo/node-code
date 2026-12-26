import { THEMES, SPRITE_KEYS } from './theme.js';

// Canvas 2D renderer. Glows are pre-rendered sprites because shadowBlur is far
// too slow at 2,000 nodes; every node is one or two drawImage calls.
const PULSE_MS = 1900;
const BORN_MS = 750;
const MAX_LABELS = 110;
const FONT = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
const SPRITE = 96;
const GLOW_RATIO = 3.2; // Sprite half-size relative to node radius.
const FIT_UNTIL_ALPHA = 0.06; // Stop auto-fitting once the first layout has cooled to this.
const GRID_SPAN = 1 << 16; // Grid cells per row in the numeric hit-grid key.
const DIM_ALPHA = 0.15;
const RING_GAP = 3.5; // Pixels between a node and the ring of the agents working on it.
const MAX_ARCS = 8;

// Indices of the ids present in the graph, in input order; unknown ids are dropped.
export function resolveIds(indexOf, ids) {
  const out = [];
  for (const id of ids) {
    const i = indexOf.get(id);
    if (i !== undefined) out.push(i);
  }
  return Int32Array.from(out);
}

// 1 for nodes in the set, 0 otherwise, so the draw loop never touches the Set.
export function dimMask(nodes, set) {
  const mask = new Uint8Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) if (set.has(nodes[i].id)) mask[i] = 1;
  return mask;
}

// One arc per agent around a circle of radius r, from the top, with gaps between
// them: [start, end] angles. A single agent gets the full circle.
export function ringArcs(count, r, gap) {
  if (count === 1) return [[0, Math.PI * 2]];
  const step = (Math.PI * 2) / count;
  const half = Math.min(gap / r, step / 2) / 2;
  return Array.from({ length: count }, (_, i) => [i * step - Math.PI / 2 + half, (i + 1) * step - Math.PI / 2 - half]);
}

const hexAlpha = (a, glow) => Math.round(a * glow).toString(16).padStart(2, '0');

function makeSprite(color, { core }, glow = 1) {
  const c = document.createElement('canvas');
  c.width = c.height = SPRITE;
  const g = c.getContext('2d');
  const mid = SPRITE / 2;
  const coreR = mid / GLOW_RATIO;
  const grad = g.createRadialGradient(mid, mid, core ? coreR * 0.6 : 0, mid, mid, mid);
  grad.addColorStop(0, `${color}${hexAlpha(core ? 0x55 : 0xcc, glow)}`);
  grad.addColorStop(0.45, `${color}${hexAlpha(core ? 0x16 : 0x44, glow)}`);
  grad.addColorStop(1, `${color}00`);
  g.fillStyle = grad;
  g.fillRect(0, 0, SPRITE, SPRITE);
  if (core) {
    g.fillStyle = color;
    g.beginPath();
    g.arc(mid, mid, coreR, 0, Math.PI * 2);
    g.fill();
  }
  return c;
}

const CLEARANCE = 60; // Pixels between a node and the panel beside it, for its name.

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.nodes = [];
    this.links = [];
    this.indexOf = new Map();
    this.pos = new Float32Array(0);
    this.cam = { x: 0, y: 0, k: 1 };
    this.autoFit = true;
    this.heatVisible = true;
    this.heatOf = () => 0;
    this.pulses = new Map();
    this.born = new Map();
    this.hover = null;
    this.selected = null;
    this.deps = { out: [], in: [] };
    this.neighbours = null;
    this.focus = null;
    this.simActive = false;
    this.dirty = true;
    this.frameRequested = false;
    this.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.dimSet = null;
    this.dimMask = null;
    this.highlights = new Map();
    this.trail = null;
    this.trailIdx = null;
    this.rings = new Map();
    this.leftInset = 0; // Pixels a fitted graph leaves free on the left.
    this.setTheme('dark');
    this.frameTimes = new URLSearchParams(location.search).has('perf') ? [] : null;
    this.resize();
    addEventListener('resize', () => this.resize());
  }

  resize() {
    this.dpr = Math.min(devicePixelRatio || 1, 2);
    this.w = innerWidth;
    this.h = innerHeight;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.invalidate();
  }

  invalidate() {
    this.dirty = true;
    if (!this.frameRequested) {
      this.frameRequested = true;
      requestAnimationFrame((t) => this.frame(t));
    }
  }

  // The node list and its positions change together when the worker confirms
  // the new generation, so indices can never point at the wrong node.
  applyPositions(graph, pos, idle, alpha = 0) {
    if (graph.nodes !== this.nodes) {
      this.nodes = graph.nodes;
      this.links = graph.links;
      this.indexOf = new Map(graph.nodes.map((n, i) => [n.id, i]));
      this.refreshNeighbours();
      this.reindexOverlays();
    }
    this.pos = pos;
    this.simActive = !idle;
    // With ambient motion the layout never fully stops, so the camera must stop
    // following it once it has cooled, or the view would drift forever.
    if (alpha < FIT_UNTIL_ALPHA) this.fitSettled = true;
    this.gridValid = false;
    this.invalidate();
  }

  radius(n) {
    const base = n.r;
    if (!this.heatVisible) return base;
    const h = this.heatOf(n.id);
    return h ? base * Math.min(2.6, 1 + 0.38 * Math.log2(1 + h)) : base;
  }

  setTheme(name) {
    this.themeName = THEMES[name] ? name : 'dark';
    this.theme = THEMES[this.themeName];
    this.sprites = {};
    for (const key of SPRITE_KEYS) {
      const color = this.theme[key];
      this.sprites[key] = {
        core: makeSprite(color, { core: true }, this.theme.glow),
        glow: makeSprite(color, { core: false }, this.theme.glow),
      };
    }
    this.invalidate();
  }

  // Overlays ---------------------------------------------------------------
  setDim(set) {
    this.dimSet = set || null;
    this.dimMask = this.dimSet ? dimMask(this.nodes, this.dimSet) : null;
    this.invalidate();
  }

  setHighlight(name, ids, color) {
    if (!ids) this.highlights.delete(name);
    else this.highlights.set(name, { ids: [...ids], color, idx: resolveIds(this.indexOf, ids) });
    this.invalidate();
  }

  setTrail(ids) {
    this.trail = ids ? [...ids] : null;
    this.trailIdx = this.trail ? resolveIds(this.indexOf, this.trail) : null;
    this.invalidate();
  }

  // rings: node id -> [{color, pattern}], one per agent at work there.
  setRings(rings) {
    this.rings = rings;
    this.invalidate();
  }

  // Overlays hold ids; their indices are only valid for one graph generation.
  reindexOverlays() {
    if (this.dimSet) this.dimMask = dimMask(this.nodes, this.dimSet);
    for (const h of this.highlights.values()) h.idx = resolveIds(this.indexOf, h.ids);
    if (this.trail) this.trailIdx = resolveIds(this.indexOf, this.trail);
  }

  // Renders the current view at 2x into a separate canvas; the live canvas is untouched.
  exportPNG() {
    const off = document.createElement('canvas');
    off.width = Math.round(this.w * 2);
    off.height = Math.round(this.h * 2);
    const saved = { canvas: this.canvas, ctx: this.ctx, dpr: this.dpr };
    try {
      this.canvas = off;
      this.ctx = off.getContext('2d', { alpha: false });
      this.dpr = 2;
      this.draw(performance.now());
    } finally {
      Object.assign(this, saved);
    }
    return new Promise((resolve, reject) => {
      off.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG export failed'))), 'image/png');
    });
  }

  pulse(id, status) {
    if (status === 'idle' || !this.indexOf.has(id)) return false;
    this.pulses.set(id, { status, t0: performance.now() });
    this.invalidate();
    return true;
  }

  markBorn(id) {
    if (!this.reducedMotion) this.born.set(id, performance.now());
  }

  setSelection(id, deps = { out: [], in: [] }) {
    this.selected = id;
    this.deps = deps;
    this.refreshNeighbours();
    this.invalidate();
  }

  refreshNeighbours() {
    if (!this.selected || !this.indexOf.has(this.selected)) { this.neighbours = null; return; }
    const set = new Set([this.selected, ...this.deps.out, ...this.deps.in]);
    const sel = this.indexOf.get(this.selected);
    for (const [s, t] of this.links) {
      if (s === sel) set.add(this.nodes[t].id);
      if (t === sel) set.add(this.nodes[s].id);
    }
    this.neighbours = set;
  }

  // rightInset is how many pixels at the right are covered.
  focusOn(id, rightInset = 0) {
    this.autoFit = false;
    const now = performance.now();
    // The node may not exist until the worker returns the new graph, so wait for
    // it a little before giving up.
    this.focus = { id, rightInset, until: now + (this.reducedMotion ? 0 : 900), giveUpAt: now + 3000 };
    this.invalidate();
  }

  // Moves the view only as far as the node needs not to lie under what covers the
  // right, so that a click doesn't make the whole graph jump.
  keepClear(id, rightInset) {
    const i = this.indexOf.get(id);
    if (i === undefined) return;
    this.autoFit = false; // It would frame the graph as if the panel weren't there.
    if (this.pixelsUnder(i, rightInset) <= 0) return;
    this.focus = { id, clear: rightInset, until: performance.now() + (this.reducedMotion ? 0 : 500) };
    this.invalidate();
  }

  // How far to the left node i has to go to be clear of what covers the right.
  pixelsUnder(i, rightInset) {
    return this.toScreen(this.pos[i * 2], this.pos[i * 2 + 1]).x - (this.w - rightInset - CLEARANCE);
  }

  // Camera ---------------------------------------------------------------
  toWorld(sx, sy) {
    return { x: (sx - this.w / 2) / this.cam.k + this.cam.x, y: (sy - this.h / 2) / this.cam.k + this.cam.y };
  }

  toScreen(x, y) {
    return { x: (x - this.cam.x) * this.cam.k + this.w / 2, y: (y - this.cam.y) * this.cam.k + this.h / 2 };
  }

  panBy(dx, dy) {
    this.autoFit = false;
    this.focus = null;
    this.cam.x -= dx / this.cam.k;
    this.cam.y -= dy / this.cam.k;
    this.invalidate();
  }

  zoomAt(sx, sy, factor) {
    this.autoFit = false;
    this.focus = null;
    const before = this.toWorld(sx, sy);
    this.cam.k = Math.max(0.05, Math.min(8, this.cam.k * factor));
    const after = this.toWorld(sx, sy);
    this.cam.x += before.x - after.x;
    this.cam.y += before.y - after.y;
    this.invalidate();
  }

  // Keeps the settling graph framed until the user takes over the camera.
  fitStep() {
    const n = this.nodes.length;
    if (!n || this.pos.length < n * 2) return;
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = this.pos[i * 2]; const y = this.pos[i * 2 + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const pad = 90;
    const availW = Math.max(100, this.w - 340 - this.leftInset - pad * 2); // Leave the feed clear.
    const availH = Math.max(100, this.h - pad * 2);
    const k = Math.min(1.8, availW / Math.max(1, maxX - minX), availH / Math.max(1, maxY - minY));
    const cx = (minX + maxX) / 2 + (340 - this.leftInset) / 2 / k;
    const cy = (minY + maxY) / 2;
    const ease = this.reducedMotion ? 1 : 0.12;
    this.cam.k += (k - this.cam.k) * ease;
    this.cam.x += (cx - this.cam.x) * ease;
    this.cam.y += (cy - this.cam.y) * ease;
    this.fitting = Math.abs(k - this.cam.k) > 0.002 || Math.abs(cx - this.cam.x) > 0.3 || Math.abs(cy - this.cam.y) > 0.3;
  }

  focusStep(now) {
    const i = this.indexOf.get(this.focus.id);
    if (this.focus.clear !== undefined) {
      const over = now > this.focus.until;
      // From where the node is now: the graph may still be settling.
      if (i !== undefined) this.cam.x += Math.max(0, this.pixelsUnder(i, this.focus.clear)) / this.cam.k * (over ? 1 : 0.2);
      if (over || i === undefined) this.focus = null;
      return;
    }
    if (i === undefined) {
      if (now > this.focus.giveUpAt) this.focus = null;
      return;
    }
    if (now > this.focus.until) {
      this.centerNow(i, this.focus.rightInset);
      this.focus = null;
      return;
    }
    const k = Math.max(this.cam.k, 1.5);
    this.cam.k += (k - this.cam.k) * 0.14;
    this.cam.x += (this.pos[i * 2] + this.focus.rightInset / 2 / this.cam.k - this.cam.x) * 0.14;
    this.cam.y += (this.pos[i * 2 + 1] - this.cam.y) * 0.14;
  }

  centerNow(i, rightInset) {
    this.cam.k = Math.max(this.cam.k, 1.5);
    this.cam.x = this.pos[i * 2] + rightInset / 2 / this.cam.k;
    this.cam.y = this.pos[i * 2 + 1];
  }

  // Hit testing ----------------------------------------------------------
  buildGrid() {
    const CELL = 32;
    this.grid = new Map();
    this.cell = CELL;
    for (let i = 0; i < this.nodes.length; i++) {
      const key = this.cellKey(Math.floor(this.pos[i * 2] / CELL), Math.floor(this.pos[i * 2 + 1] / CELL));
      let bucket = this.grid.get(key);
      if (!bucket) this.grid.set(key, (bucket = []));
      bucket.push(i);
    }
    this.gridValid = true;
  }

  cellKey(gx, gy) {
    return (gx + GRID_SPAN / 2) * GRID_SPAN + (gy + GRID_SPAN / 2);
  }

  nodeAt(sx, sy) {
    if (!this.gridValid) this.buildGrid();
    const { x, y } = this.toWorld(sx, sy);
    const slop = 6 / this.cam.k;
    const reach = Math.ceil((30 + slop) / this.cell);
    const cx = Math.floor(x / this.cell);
    const cy = Math.floor(y / this.cell);
    let best = null;
    let bestD = Infinity;
    for (let gx = cx - reach; gx <= cx + reach; gx++) {
      for (let gy = cy - reach; gy <= cy + reach; gy++) {
        const bucket = this.grid.get(this.cellKey(gx, gy));
        if (!bucket) continue;
        for (const i of bucket) {
          const d = Math.hypot(this.pos[i * 2] - x, this.pos[i * 2 + 1] - y);
          const r = this.radius(this.nodes[i]) + slop;
          if (d < r && d < bestD) { best = this.nodes[i]; bestD = d; }
        }
      }
    }
    return best;
  }

  // Drawing --------------------------------------------------------------
  frame() {
    this.frameRequested = false;
    const started = performance.now();
    this.dirty = false;
    this.pruneBorn(started);
    if (this.focus) this.focusStep(started);
    else if (this.autoFit) {
      this.fitStep();
      if (this.fitSettled) this.autoFit = false;
    }
    this.draw(started);
    if (this.frameTimes) {
      this.frameTimes.push(performance.now() - started);
      if (this.frameTimes.length > 5000) this.frameTimes.shift();
    }
    // Layout updates request their own frame in applyPositions, so a running
    // simulation alone does not keep this loop spinning.
    const moving = this.pulses.size || this.born.size || this.focus || (this.autoFit && this.fitting);
    if (moving || this.dirty) this.invalidate();
  }

  // Runs before drawing, because culled or removed nodes are never drawn and
  // would otherwise keep the render loop alive forever.
  pruneBorn(now) {
    for (const [id, at] of this.born) {
      if (now - at >= BORN_MS || !this.indexOf.has(id)) this.born.delete(id);
    }
  }

  draw(now) {
    const { ctx, dpr, cam } = this;
    const n = this.nodes.length;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = this.theme.bg;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (!n || this.pos.length < n * 2) return;

    const tx = dpr * (this.w / 2 - cam.x * cam.k);
    const ty = dpr * (this.h / 2 - cam.y * cam.k);
    ctx.setTransform(dpr * cam.k, 0, 0, dpr * cam.k, tx, ty);

    const view = this.worldViewport();
    this.drawEdges();
    this.drawDeps();
    this.drawNodes(now, view);
    this.drawHighlights();
    this.drawTrail();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawLabels(now, view);
  }

  worldViewport() {
    const m = 60 / this.cam.k;
    const a = this.toWorld(0, 0);
    const b = this.toWorld(this.w, this.h);
    return { x0: a.x - m, y0: a.y - m, x1: b.x + m, y1: b.y + m };
  }

  drawEdges() {
    const { ctx, pos, links, cam, dimMask: mask } = this;
    ctx.lineWidth = 0.8 / Math.max(cam.k, 0.35);
    ctx.strokeStyle = this.neighbours ? this.theme.edgeDim : this.theme.edge;
    // With dimming, edges touching a dimmed node go in a second, fainter pass.
    for (const bright of mask ? [true, false] : [true]) {
      ctx.globalAlpha = bright ? 1 : DIM_ALPHA;
      ctx.beginPath();
      for (let e = 0; e < links.length; e++) {
        if (mask && (mask[links[e][0]] & mask[links[e][1]]) !== +bright) continue;
        const s = links[e][0] * 2;
        const t = links[e][1] * 2;
        const ax = pos[s]; const ay = pos[s + 1]; const bx = pos[t]; const by = pos[t + 1];
        // A slight bow; the sign alternates so sibling edges fan out rather than stack.
        const bow = e % 2 ? 0.1 : -0.1;
        ctx.moveTo(ax, ay);
        ctx.quadraticCurveTo((ax + bx) / 2 - (by - ay) * bow, (ay + by) / 2 + (bx - ax) * bow, bx, by);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    if (this.neighbours && this.indexOf.has(this.selected)) {
      const sel = this.indexOf.get(this.selected);
      ctx.strokeStyle = this.theme.edgeSelected;
      ctx.beginPath();
      for (let e = 0; e < links.length; e++) {
        const [si, ti] = links[e];
        if (si !== sel && ti !== sel) continue;
        const bow = e % 2 ? 0.1 : -0.1;
        const ax = pos[si * 2]; const ay = pos[si * 2 + 1]; const bx = pos[ti * 2]; const by = pos[ti * 2 + 1];
        ctx.moveTo(ax, ay);
        ctx.quadraticCurveTo((ax + bx) / 2 - (by - ay) * bow, (ay + by) / 2 + (bx - ax) * bow, bx, by);
      }
      ctx.stroke();
    }
  }

  // Dependency edges appear only for the selected node.
  drawDeps() {
    const sel = this.indexOf.get(this.selected);
    if (sel === undefined) return;
    const { ctx, pos, cam } = this;
    const sx = pos[sel * 2]; const sy = pos[sel * 2 + 1];
    ctx.lineWidth = 1.1 / Math.max(cam.k, 0.4);
    const line = (ids, color, bow) => {
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (const id of ids) {
        const i = this.indexOf.get(id);
        if (i === undefined || i === sel) continue;
        const bx = pos[i * 2]; const by = pos[i * 2 + 1];
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo((sx + bx) / 2 - (by - sy) * bow, (sy + by) / 2 + (bx - sx) * bow, bx, by);
      }
      ctx.stroke();
    };
    line(this.deps.out, this.theme.imports, 0.16);
    line(this.deps.in, this.theme.importedBy, -0.16);
  }

  drawNodes(now, view) {
    const { ctx, nodes, pos, sprites } = this;
    const dimmed = this.neighbours;
    const mask = this.dimMask;
    for (let i = 0; i < nodes.length; i++) {
      const x = pos[i * 2]; const y = pos[i * 2 + 1];
      if (x < view.x0 || x > view.x1 || y < view.y0 || y > view.y1) continue;
      const n = nodes[i];
      let r = this.radius(n);
      let alpha = dimmed && !dimmed.has(n.id) ? 0.22 : n.kind === 'folder' ? 0.95 : 0.8;
      const off = mask && !mask[i];
      if (off) alpha = Math.min(alpha, DIM_ALPHA);

      const bornAt = this.born.get(n.id);
      if (bornAt !== undefined) {
        const eased = 1 - (1 - Math.min(1, (now - bornAt) / BORN_MS)) ** 3;
        r *= eased;
        alpha *= eased;
      }

      const set = sprites[n.kind];
      if (this.heatVisible) {
        const h = this.heatOf(n.id);
        if (h) {
          const R = r * GLOW_RATIO * 1.5;
          ctx.globalAlpha = Math.min(0.85, 0.16 + 0.17 * Math.log2(1 + h)) * (dimmed && !dimmed.has(n.id) ? 0.3 : 1) * (off ? DIM_ALPHA : 1);
          ctx.drawImage(set.glow, x - R, y - R, R * 2, R * 2);
        }
      }
      const R = r * GLOW_RATIO;
      ctx.globalAlpha = alpha;
      ctx.drawImage(set.core, x - R, y - R, R * 2, R * 2);
    }
    ctx.globalAlpha = 1;
    this.drawPulses(now);
    this.drawRings(view);
    this.drawMarks();
  }

  drawPulses(now) {
    const { ctx, pos, sprites } = this;
    for (const [id, p] of this.pulses) {
      const i = this.indexOf.get(id);
      const t = (now - p.t0) / PULSE_MS;
      if (i === undefined || t >= 1) { this.pulses.delete(id); continue; }
      const x = pos[i * 2]; const y = pos[i * 2 + 1];
      // Small nodes still need a pulse that can be seen at fit zoom.
      const r = Math.max(this.radius(this.nodes[i]), 4.5 / this.cam.k);
      const rise = Math.min(1, t * 9);
      const fade = (1 - t) ** 2.2;
      const set = sprites[p.status];
      const G = r * GLOW_RATIO * (1.7 + 0.5 * Math.sin(t * Math.PI));
      ctx.globalAlpha = rise * fade;
      ctx.drawImage(set.glow, x - G, y - G, G * 2, G * 2);
      const C = r * GLOW_RATIO * 1.12;
      ctx.drawImage(set.core, x - C, y - C, C * 2, C * 2);
      if (!this.reducedMotion) {
        ctx.globalAlpha = 0.55 * (1 - t) ** 3;
        ctx.strokeStyle = this.theme[p.status];
        ctx.lineWidth = 1 / Math.max(this.cam.k, 0.5);
        ctx.beginPath();
        ctx.arc(x, y, r * (1.3 + t * 5), 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  drawRings(view) {
    const { ctx, pos, cam } = this;
    for (const [id, agents] of this.rings) {
      const i = this.indexOf.get(id);
      if (i === undefined) continue;
      const x = pos[i * 2]; const y = pos[i * 2 + 1];
      if (x < view.x0 || x > view.x1 || y < view.y0 || y > view.y1) continue;
      const shown = agents.slice(0, MAX_ARCS);
      const r = this.radius(this.nodes[i]) + RING_GAP / cam.k;
      ringArcs(shown.length, r, 3 / cam.k).forEach(([from, to], j) => {
        const { color, pattern } = shown[j];
        ctx.strokeStyle = this.theme.agents[color];
        ctx.lineWidth = pattern.width / cam.k;
        ctx.setLineDash(pattern.dash.map((d) => d / cam.k));
        ctx.beginPath();
        ctx.arc(x, y, r, from, to);
        ctx.stroke();
      });
    }
    ctx.setLineDash([]);
  }

  // Other marks go outside the agents' ring.
  ringRoom(id) {
    return this.rings.has(id) ? (RING_GAP + 1) / this.cam.k : 0;
  }

  drawMarks() {
    const { ctx, pos, cam } = this;
    for (const [id, color] of [[this.selected, this.theme.selected], [this.hover, this.theme.hover]]) {
      const i = this.indexOf.get(id);
      if (i === undefined) continue;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1 / Math.max(cam.k, 0.5);
      ctx.beginPath();
      ctx.arc(pos[i * 2], pos[i * 2 + 1], this.radius(this.nodes[i]) + this.ringRoom(id) + 3 / Math.max(cam.k, 0.6), 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Each overlay gets its own ring slot so several can mark the same node.
  drawHighlights() {
    if (!this.highlights.size) return;
    const { ctx, pos, cam } = this;
    let slot = 0;
    ctx.lineWidth = 1.6 / cam.k;
    for (const [name, h] of this.highlights) {
      const { idx } = h;
      const color = h.color || this.theme[name] || this.theme.selected;
      ctx.strokeStyle = color;
      if (name === 'path' && idx.length > 1) {
        ctx.lineWidth = 2.2 / cam.k;
        ctx.beginPath();
        ctx.moveTo(pos[idx[0] * 2], pos[idx[0] * 2 + 1]);
        for (let j = 1; j < idx.length; j++) ctx.lineTo(pos[idx[j] * 2], pos[idx[j] * 2 + 1]);
        ctx.stroke();
        ctx.lineWidth = 1.6 / cam.k;
      }
      const gap = (4.5 + slot * 3) / cam.k;
      ctx.beginPath();
      for (let j = 0; j < idx.length; j++) {
        const i = idx[j];
        const x = pos[i * 2]; const y = pos[i * 2 + 1];
        const r = this.radius(this.nodes[i]) + this.ringRoom(this.nodes[i].id) + gap;
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, Math.PI * 2);
      }
      ctx.stroke();
      slot++;
    }
  }

  // Oldest segments fade out; the newest point gets a dot.
  drawTrail() {
    const idx = this.trailIdx;
    if (!idx || !idx.length) return;
    const { ctx, pos, cam } = this;
    ctx.strokeStyle = ctx.fillStyle = this.theme.trail;
    ctx.lineWidth = 1.5 / cam.k;
    const segs = idx.length - 1;
    for (let j = 0; j < segs; j++) {
      ctx.globalAlpha = 0.1 + 0.75 * ((j + 1) / segs);
      ctx.beginPath();
      ctx.moveTo(pos[idx[j] * 2], pos[idx[j] * 2 + 1]);
      ctx.lineTo(pos[idx[j + 1] * 2], pos[idx[j + 1] * 2 + 1]);
      ctx.stroke();
    }
    ctx.globalAlpha = 0.95;
    const last = idx[segs];
    ctx.beginPath();
    ctx.arc(pos[last * 2], pos[last * 2 + 1], 3.2 / cam.k, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // The zoom at which a node earns a permanent label.
  labelZoom(n) {
    if (n.kind !== 'folder') return 1.9;
    return n.id.includes('/') ? 1.15 : 0.35;
  }

  // Labels stay off until zoomed in, and those that would collide are dropped.
  drawLabels(now, view) {
    const { ctx, nodes, pos, cam } = this;
    const taken = new Set();
    let drawn = 0;
    ctx.font = FONT;
    ctx.textBaseline = 'middle';
    const { theme, dimMask: mask } = this;
    const place = (i, color) => {
      const n = nodes[i];
      const s = this.toScreen(pos[i * 2], pos[i * 2 + 1]);
      const lx = s.x + this.radius(n) * cam.k + 5;
      const key0 = Math.floor(s.y / 13);
      const span = Math.ceil((n.name.length * 6) / 40);
      const col = Math.floor(lx / 40);
      for (let c = col; c <= col + span; c++) {
        if (taken.has(`${c},${key0}`)) return false;
      }
      for (let c = col; c <= col + span; c++) taken.add(`${c},${key0}`);
      ctx.fillStyle = mask && !mask[i] ? theme.labelDim : color;
      ctx.fillText(n.name || this.rootName || '', lx, s.y);
      drawn++;
      return true;
    };
    for (const id of this.pulses.keys()) {
      const i = this.indexOf.get(id);
      if (i !== undefined) place(i, theme.labelPulse);
    }
    for (const id of [this.selected, ...this.deps.out, ...this.deps.in]) {
      const i = this.indexOf.get(id);
      if (i !== undefined && !this.pulses.has(id)) place(i, theme.labelStrong);
    }
    if (this.neighbours) return;
    for (let i = 0; i < nodes.length && drawn < MAX_LABELS; i++) {
      const n = nodes[i];
      if (cam.k < this.labelZoom(n) || this.pulses.has(n.id)) continue;
      const x = pos[i * 2]; const y = pos[i * 2 + 1];
      if (x < view.x0 || x > view.x1 || y < view.y0 || y > view.y1) continue;
      place(i, theme.label);
    }
  }
}
