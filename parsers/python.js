'use strict';

// Blanks comments and string bodies so their text cannot look like code.
function stripNoise(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '#') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '"' || c === "'") {
      const triple = src.startsWith(c.repeat(3), i);
      const q = triple ? c.repeat(3) : c;
      const start = i;
      i += q.length;
      while (i < n && !src.startsWith(q, i) && (triple || src[i] !== '\n')) i += src[i] === '\\' ? 2 : 1;
      i += q.length;
      // Keep strings on one line (needed by __all__); triple-quoted ones go.
      out += triple ? '""' : src.slice(start, i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const IMPORT = /^[ \t]*import[ \t]+([^\n]+)/gm;
const FROM = /^[ \t]*from[ \t]+(\.*[\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n]+)/gm;
const TOP_DEF = /^(?:async[ \t]+def|def|class)[ \t]+([A-Za-z_]\w*)|^([A-Za-z_]\w*)[ \t]*(?::[^=\n]+)?=(?!=)/gm;
const DUNDER_ALL = /^__all__[ \t]*(?::[^=\n]+)?=[ \t]*[[(]([^\])]*)[\])]/m;

const DEFERRING = /^(?:(?:async[ \t]+)?def\b|if[ \t(]+(?:\w+\.)?TYPE_CHECKING\b)/;

// Whether the import on lines[at] is inside a function or `if TYPE_CHECKING:`, so that it
// doesn't run when the file loads. Walks out through the blocks around it.
function isDeferred(lines, at) {
  let indent = lines[at].search(/\S/);
  for (let i = at - 1; i >= 0 && indent > 0; i--) {
    const own = lines[i].search(/\S/);
    if (own < 0 || own >= indent) continue;
    const text = lines[i].slice(own);
    if (DEFERRING.test(text)) return true;
    // `) -> None:` ends a header whose first line has the same indent.
    indent = /^[)\]}]/.test(text) ? own + 1 : own;
  }
  return false;
}

const firstWords = (body) => body.replace(/[()\\]/g, ' ').split(',')
  .map((p) => p.trim().split(/\s+/)[0])
  .filter(Boolean);

function parse(source) {
  const text = stripNoise(source);
  const found = [];
  const lines = text.split('\n');
  let line = 0;
  let upTo = 0;
  const deferred = (m) => {
    if (!/^[ \t]/.test(m[0])) return false;
    for (; ; line++) {
      const end = upTo + lines[line].length;
      if (m.index <= end) return isDeferred(lines, line);
      upTo = end + 1;
    }
  };
  for (const m of text.matchAll(IMPORT)) {
    const later = deferred(m);
    for (const spec of firstWords(m[1])) found.push({ at: m.index, spec, later });
  }
  line = 0;
  upTo = 0;
  for (const m of text.matchAll(FROM)) {
    const names = firstWords(m[2]).filter((n) => n !== '*');
    found.push({ at: m.index, spec: m[1], names, later: deferred(m) });
  }
  found.sort((a, b) => a.at - b.at);
  const bySpec = new Map();
  const atLoad = new Map(); // The names each module is imported for when the file loads.
  for (const { spec, names, later } of found) {
    const record = bySpec.get(spec);
    if (!record) bySpec.set(spec, names ? { spec, names } : { spec });
    else if (names) record.names = [...new Set([...(record.names || []), ...names])];
    if (!later) atLoad.set(spec, new Set([...(atLoad.get(spec) || []), ...(names || [])]));
  }
  const imports = [...bySpec.values()];
  // deferred: no import of it runs at load. loadNames: only these names' imports do.
  for (const record of imports) {
    const names = atLoad.get(record.spec);
    if (!names) record.deferred = true;
    else if (names.size < (record.names || []).length) record.loadNames = [...names];
  }

  const symbols = [...new Set([...text.matchAll(TOP_DEF)].map((m) => m[1] || m[2]))].filter((s) => s !== '__all__');
  const declared = text.match(DUNDER_ALL);
  const exports = declared
    ? [...declared[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
    : symbols.filter((s) => !s.startsWith('_'));
  return { imports, exports, symbols };
}

module.exports = { parse };
