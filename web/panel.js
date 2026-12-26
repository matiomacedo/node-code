// File detail side panel. All repo text goes through textContent.
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', hour12: false });

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children);
  return e;
}

function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Line numbers on the new side that git reports as added or changed.
function changedLines(hunks) {
  const out = new Set();
  for (const h of hunks) {
    let n = h.newStart;
    for (const l of h.lines) {
      if (l.op === '+') out.add(n);
      if (l.op !== '-') n++;
    }
  }
  return out;
}

function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  if (h) return `${h} h ${m} min`;
  return m ? `${m} min ${s % 60} s` : `${s} s`;
}

function counts(h) {
  const parts = [];
  if (h.reads) parts.push(`${h.reads} read`);
  if (h.edits) parts.push(`${h.edits} edited`);
  if (h.fails) parts.push(`${h.fails} failed`);
  return ` ${parts.join(', ')}`;
}

export class Panel {
  constructor(root, body, close, { onJump, onClose, onFindPath, onBlastHighlight, onClearPath, onWorktree, nameOf }) {
    this.views = new Map(); // path -> 'file' | 'changes', the tab the user picked.
    this.root = root;
    this.body = body;
    this.closeButton = close;
    this.opener = null; // What had the focus before the panel, which gets it back.
    this.onJump = onJump;
    this.onClose = onClose;
    this.onFindPath = onFindPath;
    this.onBlastHighlight = onBlastHighlight;
    this.onClearPath = onClearPath;
    this.onWorktree = onWorktree; // Shows the file as it is in a worktree, or here with null.
    this.nameOf = nameOf;
    // Set by the app for the selected file and drawn by render():
    // blast: null | {loading} | {data, on, expanded}; path: null | {to, steps}.
    this.extras = { blast: null, path: null };
    close.addEventListener('click', () => this.onClose());
    root.addEventListener('transitionend', () => {
      if (!root.classList.contains('open')) root.hidden = true;
    });
  }

  open() {
    this.root.hidden = false; // Before the focus, which can't go to something hidden.
    if (!this.root.contains(document.activeElement)) {
      this.opener = document.activeElement;
      this.closeButton.focus({ preventScroll: true });
    }
    // A frame between unhide and transform, so the slide actually animates.
    requestAnimationFrame(() => this.root.classList.add('open'));
  }

  close() {
    this.root.classList.remove('open');
    if (this.root.contains(document.activeElement)) {
      document.activeElement.blur();
      if (this.opener?.isConnected) this.opener.focus({ preventScroll: true });
    }
  }

  // Every update draws the panel anew: the focus goes to the same button again, or
  // to Close when that is gone.
  show(...parts) {
    const buttons = () => [...this.body.querySelectorAll('button')];
    const at = buttons().indexOf(document.activeElement);
    const label = document.activeElement.textContent;
    this.body.replaceChildren(...parts);
    if (at < 0) return;
    const same = buttons().filter((b) => b.textContent === label);
    (buttons()[at]?.textContent === label ? buttons()[at] : same[0] ?? this.closeButton).focus({ preventScroll: true });
  }

  jump(path) {
    return el('button', { type: 'button', textContent: path, onclick: () => this.onJump(path) });
  }

  section(title, count, content, swatch) {
    const heading = el('h3', {}, title);
    if (swatch) heading.prepend(el('span', { className: 'swatch', style: `background:${swatch}` }));
    if (count !== null) heading.append(el('span', { className: 'n', textContent: String(count) }));
    return el('section', {}, heading, content);
  }

  fileView(text, marked) {
    const pre = el('pre', { className: 'code' });
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    lines.forEach((line, i) => {
      const row = el('div', { className: marked(i + 1) ? 'line add' : 'line', textContent: line || ' ' });
      row.dataset.n = i + 1;
      pre.append(row);
    });
    return pre;
  }

  changesView(hunks) {
    const pre = el('pre', { className: 'code diff' });
    for (const h of hunks) {
      pre.append(el('div', { className: 'hunk', textContent: `Line ${h.newStart}` }));
      let n = h.newStart;
      for (const l of h.lines) {
        const row = el('div', { className: l.op === '+' ? 'line add' : l.op === '-' ? 'line del' : 'line', textContent: l.text || ' ' });
        row.dataset.n = l.op === '-' ? '-' : n;
        if (l.op !== '-') n++;
        pre.append(row);
      }
    }
    return pre;
  }

  // The worktrees where agents changed the file; src is /api/source.
  worktreeNote(src) {
    const names = (w) => `${w.name} (${w.agents.map(this.nameOf).join(', ')})`;
    const list = src.worktrees.flatMap((w, i) => [i ? ', ' : ' ', w.readable
      ? el('button', { type: 'button', className: 'link', textContent: names(w), title: 'Show the changes made there', onclick: () => this.onWorktree(w.name) })
      : names(w)]);
    return el('p', { className: 'note' }, src.worktrees.length === 1 ? 'Agents changed it in another worktree:' : 'Agents changed it in other worktrees:', ...list);
  }

  // A file as it is in a worktree. src is undefined while loading.
  worktreeContents(path, name, src) {
    const back = el('button', { type: 'button', className: 'link', textContent: 'Back to this checkout', onclick: () => this.onWorktree(null) });
    return el('div', {}, el('p', { className: 'note' }, `In the worktree ${name}, compared with where it left the checked-out branch. `, back), this.contents(path, src));
  }

  contents(path, src) {
    if (src === undefined) return el('p', { className: 'note', textContent: 'Loading.' });
    if (!src) return el('p', { className: 'note', textContent: 'Could not read this file.' });
    if (src.worktrees?.length) return el('div', {}, this.worktreeNote(src), this.contents(path, { ...src, worktrees: null, elsewhere: true }));
    if (src.missing) return el('p', { className: 'note', textContent: src.elsewhere ? 'This checkout does not have it.' : 'It is neither in this checkout nor in a worktree any more.' });
    if (src.binary) return el('p', { className: 'note', textContent: 'Binary file, not shown.' });
    const diff = src.diff;
    const hunks = diff?.hunks || [];
    const notes = [];
    if (!diff) notes.push('No git history here, so changes cannot be shown.');
    else if (diff.untracked) notes.push('New file, not tracked by git yet. Every line counts as added.');
    else if (!hunks.length) notes.push(src.elsewhere ? 'No changes in this checkout since the last commit.' : 'No changes since the last commit.');
    if (src.truncated) notes.push('Showing the first 512 KB.');

    const changed = changedLines(hunks);
    const marked = diff?.untracked ? () => true : (n) => changed.has(n);
    let view = this.views.get(path) || (hunks.length ? 'changes' : 'file');
    if (!hunks.length) view = 'file';
    const box = el('div', { className: 'contents' });
    if (hunks.length) {
      const tab = (name, label) => el('button', {
        type: 'button', textContent: label, className: view === name ? 'tab on' : 'tab',
        onclick: () => {
          this.views.set(path, name);
          const next = this.contents(path, src);
          box.replaceWith(next);
          next.querySelector('.tab.on').focus({ preventScroll: true });
        },
      });
      const added = hunks.reduce((k, h) => k + h.lines.filter((l) => l.op === '+').length, 0);
      const removed = hunks.reduce((k, h) => k + h.lines.filter((l) => l.op === '-').length, 0);
      box.append(el('div', { className: 'tabs' }, tab('changes', 'Changes'), tab('file', 'File'),
        el('span', { className: 'stat add', textContent: `+${added}` }), el('span', { className: 'stat del', textContent: `-${removed}` })));
    }
    for (const n of notes) box.append(el('p', { className: 'note', textContent: n }));
    box.append(view === 'changes' ? this.changesView(hunks) : this.fileView(src.text, marked));
    return box;
  }

  // worktree: which one src is from, or null for this checkout.
  render(d, src, worktree = null) {
    const contents = worktree ? this.worktreeContents(d.path, worktree, src) : this.contents(d.path, src);
    const slash = d.path.lastIndexOf('/');
    const head = [el('h2', { textContent: d.path.slice(slash + 1) })];
    if (slash >= 0) head.push(el('p', { className: 'dir', textContent: d.path.slice(0, slash) }));

    if (d.missing) {
      this.show(...head, el('p', { className: 'note', textContent: 'Not on the map, which shows the files of this checkout.' }), this.section('Contents', null, contents));
      return;
    }

    const meta = el('dl');
    const pair = (k, v) => meta.append(el('dt', { textContent: k }), el('dd', { textContent: v }));
    pair('Language', d.language);
    pair('Size', size(d.size));
    pair('Modified', dateFormat.format(d.mtimeMs));

    const s = d.stats || { reads: 0, edits: 0, fails: 0 };
    const session = el('dl');
    const sPair = (k, v) => session.append(el('dt', { textContent: k }), el('dd', { textContent: v }));
    sPair('Read', `${s.reads} ${s.reads === 1 ? 'time' : 'times'}`);
    sPair('Edited', `${s.edits} ${s.edits === 1 ? 'time' : 'times'}`);
    if (s.fails) sPair('Failed', `${s.fails} ${s.fails === 1 ? 'time' : 'times'}`);
    sPair('Last touch', d.stats ? timeFormat.format(d.stats.last) : 'Not touched this session');

    const importList = el('ul');
    for (const imp of d.imports) {
      if (imp.targets.length) for (const t of imp.targets) importList.append(el('li', {}, this.jump(t)));
      else importList.append(el('li', { className: 'external', textContent: imp.spec }));
    }
    const importedList = el('ul');
    for (const p of d.importedBy) importedList.append(el('li', {}, this.jump(p)));

    const waiting = () => el('p', { className: 'note', textContent: 'Indexing the repo.' });
    const none = (text) => el('p', { className: 'note', textContent: text });
    const parts = [
      ...head,
      el('div', { className: 'actions' }, el('button', { type: 'button', textContent: 'Find path to…', onclick: () => this.onFindPath(d.path) })),
      meta,
      this.section('Session', null, session),
    ];
    if (this.extras.path) parts.push(this.pathSection(this.extras.path));
    parts.push(
      this.section('Imports', d.imports.length, d.indexing ? waiting() : d.imports.length ? importList : none('No imports found.'), 'var(--imports)'),
      this.section('Imported by', d.importedBy.length, d.indexing ? waiting() : d.importedBy.length ? importedList : none('Nothing in this repo imports it.'), 'var(--imported-by)'),
    );
    if (d.indexing) parts.push(this.section('Affected if changed', null, waiting()));
    else if (this.extras.blast) parts.push(this.blastSection(d, this.extras.blast));
    const tokens = (list) => el('div', { className: 'tokens' }, ...list.slice(0, 60).map((t) => el('span', { textContent: t })));
    if (d.exports.length) parts.push(this.section('Exports', d.exports.length, tokens(d.exports)));
    const internal = d.symbols.filter((x) => !d.exports.includes(x));
    if (internal.length) parts.push(this.section('Other top-level symbols', internal.length, tokens(internal)));
    if (d.tests.length) {
      parts.push(this.section('Related tests', d.tests.length, el('ul', {}, ...d.tests.map((t) => el('li', {}, this.jump(t))))));
    }
    parts.push(this.section('Contents', null, contents));
    const scroll = this.root.scrollTop;
    this.show(...parts);
    this.root.scrollTop = scroll;
  }

  pathSection({ to, steps }) {
    const clear = el('button', { type: 'button', className: 'aside', textContent: 'Clear', onclick: () => this.onClearPath() });
    let content;
    if (!steps) content = el('p', { className: 'note', textContent: 'No chain of imports connects these files.' });
    else {
      content = el('ol', { className: 'steps' }, ...steps.map((s) => el('li', {},
        s.dir ? el('span', { className: 'dir-label', textContent: s.dir === 'imports' ? 'imports' : 'is imported by' }) : '',
        this.jump(s.path))));
    }
    const section = this.section(`Path to ${to.slice(to.lastIndexOf('/') + 1)}`, steps ? steps.length - 1 : null, content, 'var(--t-path)');
    section.querySelector('h3').append(clear);
    return section;
  }

  blastSection(d, b) {
    const title = 'Affected if changed';
    if (b.loading) return this.section(title, null, el('p', { className: 'note', textContent: 'Loading.' }), 'var(--t-blast)');
    const deps = b.data.dependents;
    if (!deps.length) return this.section(title, 0, el('p', { className: 'note', textContent: 'Nothing depends on this file.' }), 'var(--t-blast)');
    const box = el('div');
    const byDepth = new Map();
    for (const x of deps) {
      if (!byDepth.has(x.depth)) byDepth.set(x.depth, []);
      byDepth.get(x.depth).push(x.path);
    }
    let room = b.expanded ? Infinity : 30;
    let shown = 0;
    for (const depth of [...byDepth.keys()].sort((a, c) => a - c)) {
      if (room <= 0) break;
      const paths = byDepth.get(depth).slice(0, room);
      box.append(el('p', { className: 'depth', textContent: `${depth === 1 ? 'Direct' : `Depth ${depth}`} (${byDepth.get(depth).length})` }));
      box.append(el('ul', {}, ...paths.map((p) => el('li', {}, this.jump(p)))));
      room -= paths.length;
      shown += paths.length;
    }
    const hidden = shown < deps.length;
    if (hidden || b.data.truncated) {
      const more = b.data.truncated ? 'Stopped at 2,000 files.' : '';
      if (hidden) {
        box.append(el('button', {
          type: 'button', className: 'more', textContent: `Show all ${deps.length.toLocaleString()}`,
          onclick: () => { b.expanded = true; box.parentNode.replaceWith(this.blastSection(d, b)); },
        }));
      }
      if (more) box.append(el('p', { className: 'note', textContent: more }));
    }
    const toggle = el('button', {
      type: 'button', className: b.on ? 'aside on' : 'aside', textContent: 'Highlight',
      onclick: () => this.onBlastHighlight(!b.on),
    });
    toggle.setAttribute('aria-pressed', String(!!b.on));
    const section = this.section(title, `${deps.length.toLocaleString()}${b.data.truncated ? '+' : ''}`, box, 'var(--t-blast)');
    section.querySelector('h3').append(toggle);
    return section;
  }

  // The session review. s is /api/summary, or null while loading or on error; who
  // says which agents it covers.
  renderSummary(s, who, failed = false) {
    const head = el('h2', { textContent: 'Session summary' });
    if (!s) {
      this.show(head, el('p', { className: 'note', textContent: failed ? 'Could not load the summary.' : 'Loading.' }));
      return;
    }
    const scope = who + (s.until ? `, up to ${timeFormat.format(s.until)}` : '');
    // While a replay plays, mostly just the time moves on: keep the rest, with its
    // buttons and any selected text.
    const facts = JSON.stringify({ ...s, until: null });
    if (this.scopeLine?.isConnected && this.summaryFacts === facts) {
      this.scopeLine.textContent = scope;
      return;
    }
    this.summaryFacts = facts;
    this.scopeLine = el('p', { className: 'dir', textContent: scope });
    const parts = [head, this.scopeLine];
    const meta = el('dl');
    const pair = (k, v) => meta.append(el('dt', { textContent: k }), el('dd', { textContent: v }));
    pair('Duration', duration(s.durationMs));
    pair('Calls', String(s.calls));
    pair('Read', String(s.counts.read));
    pair('Edited', String(s.counts.edited));
    pair('Created', String(s.counts.created));
    pair('Failed', String(s.counts.failed));
    parts.push(meta);

    const list = (items, row) => el('ul', {}, ...items.map((x) => el('li', {}, ...row(x))));
    const changes = (p) => el('button', {
      type: 'button', textContent: p,
      onclick: () => { this.views.set(p, 'changes'); this.onJump(p); },
    });
    const add = (title, items, row, empty, swatch) => {
      parts.push(this.section(title, items.length, items.length ? list(items, row) : el('p', { className: 'note', textContent: empty }), swatch));
    };
    add('Hotspots', s.hotspots, (h) => [this.jump(h.path), el('span', { className: 'count', textContent: counts(h) })], 'Nothing touched yet.');
    add('Edited', s.edited, (p) => [changes(p)], 'No files edited.', 'var(--editing)');
    if (s.created.length) add('Created', s.created, (p) => [changes(p)], '', 'var(--created)');
    add('Edited without reading first', s.editedWithoutRead, (p) => [changes(p)], 'Every edited file was read first.');
    add('Unread dependents', s.unreadDependents, (u) => [this.jump(u.path), el('span', { className: 'count', textContent: ' of ' }), this.jump(u.of)],
      'Every importer of an edited file was read.');
    add('Failed calls', s.failedCalls, (f) => [
      el('span', { className: 'count', textContent: `${timeFormat.format(f.ts)} ` }),
      el('span', { className: 'failed-label', textContent: f.label }),
      ...(f.error ? [el('p', { className: 'note', textContent: f.error })] : []),
    ], 'No calls failed.', 'var(--failed)');
    this.show(...parts);
  }

  showGone(path) {
    this.show(el('h2', { textContent: path }), el('p', { className: 'note', textContent: 'Not on the map: the file no longer exists, or the map leaves it out.' }));
  }
}
