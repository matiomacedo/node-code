'use strict';
const path = require('node:path');
const { firstFile } = require('./common');

const ROOT_FILES = ['lib.rs', 'main.rs', 'mod.rs', 'build.rs'];
const CRATE_DIRS = ['tests', 'examples', 'benches'];

// Integration tests, examples, benches and src/bin/*.rs are each their own
// crate root, so their child modules sit beside them.
function isRootFile(file) {
  const dir = path.posix.dirname(file);
  if (ROOT_FILES.includes(path.posix.basename(file))) return true;
  return CRATE_DIRS.includes(path.posix.basename(dir)) || dir === 'src/bin' || dir.endsWith('/src/bin');
}

// The folder holding a module's child modules: foo.rs -> foo/, a root -> its folder.
function childDir(file) {
  const dir = path.posix.dirname(file);
  return isRootFile(file) ? dir : path.posix.join(dir, path.posix.basename(file).slice(0, -3));
}

const moduleFile = (dir, has) => firstFile([`${dir}.rs`, `${dir}/mod.rs`, `${dir}/lib.rs`, `${dir}/main.rs`], has)[0];

function crateRoot(file, has) {
  if (isRootFile(file) && path.posix.basename(file) !== 'mod.rs') return path.posix.dirname(file);
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    if (has(path.posix.join(dir, 'lib.rs')) || has(path.posix.join(dir, 'main.rs'))) return dir;
    if (dir === '.') return null;
  }
}

// Follows path segments from dir while they name module files; the deepest one wins.
function walk(dir, segments, has) {
  let best = null;
  for (const seg of segments) {
    const hit = firstFile([path.posix.join(dir, `${seg}.rs`), path.posix.join(dir, seg, 'mod.rs')], has)[0];
    if (!hit) break;
    best = hit;
    dir = path.posix.join(dir, seg);
  }
  return best;
}

// A crate's folder, the name it is imported by and its library file, from its Cargo.toml.
function readCrate(file, text) {
  const value = (section, key) => {
    const body = text.match(new RegExp(`^\\[${section}\\][^\\n]*\\n((?:(?!\\[).*(?:\\n|$))*)`, 'm'))?.[1] || '';
    return body.match(new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*["']([^"']+)["']`, 'm'))?.[1];
  };
  const name = value('lib', 'name') || value('package', 'name');
  if (!name) return null;
  const dir = path.posix.dirname(file);
  return { dir, name: name.replace(/-/g, '_'), lib: path.posix.join(dir, value('lib', 'path') || 'src/lib.rs') };
}

// The library of another crate in the repo; of two with one name, the closer to the file.
function crateLib(name, fromFile, crates) {
  const shared = ({ dir }) => {
    const a = dir.split('/');
    const b = fromFile.split('/');
    let n = 0;
    while (n < a.length && a[n] === b[n]) n++;
    return n;
  };
  return crates.filter((c) => c.name === name).sort((a, b) => shared(b) - shared(a))[0]?.lib;
}

function resolveRust({ spec, mod }, fromFile, { has, project }) {
  const here = childDir(fromFile);
  if (mod) return firstFile([path.posix.join(here, `${mod}.rs`), path.posix.join(here, mod, 'mod.rs')], has);
  const segments = spec.split('::');
  let start;
  if (segments[0] === 'crate') {
    start = crateRoot(fromFile, has);
    segments.shift();
  } else if (segments[0] === 'self' || segments[0] === 'super') {
    start = here;
    if (segments[0] === 'self') segments.shift();
    while (segments[0] === 'super') { start = path.posix.dirname(start); segments.shift(); }
  } else {
    // A bare path is a child module of this one of the crate root, another crate, or external.
    const local = walk(here, segments, has);
    if (local) return [local];
    const root = crateRoot(fromFile, has);
    const fromRoot = root === null ? null : walk(root, segments, has);
    if (fromRoot) return [fromRoot];
    const lib = crateLib(segments[0], fromFile, project?.crates || []);
    const inCrate = lib && (walk(path.posix.dirname(lib), segments.slice(1), has) || (has(lib) ? lib : null));
    return inCrate && inCrate !== fromFile ? [inCrate] : [];
  }
  if (start === null) return [];
  const hit = walk(start, segments, has) || moduleFile(start, has);
  return hit && hit !== fromFile ? [hit] : [];
}

module.exports = { resolveRust, readCrate };
