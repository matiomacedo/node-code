'use strict';
const path = require('node:path');

const PROJECT_FILE = /(?:^|\/)(?:pyproject\.toml|setup\.py|setup\.cfg)$/;

function moduleFile(base, has) {
  for (const f of [`${base}.py`, `${base}.pyi`, `${base}/__init__.py`]) if (has(f)) return f;
  return null;
}

function resolveIn(dir, dotted, names, has) {
  const base = path.posix.join(dir, ...(dotted ? dotted.split('.') : []));
  const out = [];
  const own = dotted ? moduleFile(base, has) : null;
  if (own) out.push(own);
  for (const name of names) {
    const sub = moduleFile(path.posix.join(base, name), has);
    if (sub && !out.includes(sub)) out.push(sub);
  }
  return out;
}

const withParents = (dir) => {
  const out = [dir];
  while (dir !== '.') out.push(dir = path.posix.dirname(dir));
  return out;
};

// The folders holding a Python project's packages: dirs has each project's folder, and
// packages maps a top-level package to the folders (the project's or its src/) it is in.
function pythonProjects(files) {
  const dirs = new Set(files.filter((f) => PROJECT_FILE.test(f)).map((f) => path.posix.dirname(f)));
  const packages = new Map();
  for (const f of files) {
    if (!/\.pyi?$/.test(f)) continue;
    const parents = withParents(path.posix.dirname(f));
    for (let i = 1; i < parents.length; i++) {
      const root = parents[i];
      if (!dirs.has(root) && !(path.posix.basename(root) === 'src' && dirs.has(path.posix.dirname(root)))) continue;
      const name = path.posix.basename(parents[i - 1]);
      if (!packages.has(name)) packages.set(name, new Set());
      packages.get(name).add(root);
    }
  }
  return { dirs, packages };
}

function resolvePython({ spec, names = [] }, fromFile, { has, pythonProjects: projects }) {
  const here = path.posix.dirname(fromFile);
  const dots = spec.match(/^\.*/)[0].length;
  if (dots) {
    let dir = here;
    for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir);
    return resolveIn(dir, spec.slice(dots), names, has);
  }
  // Absolute imports start at a folder around the file, the nearest first. A folder inside
  // a package is not one, or `import types` would find the package's own types.py.
  const around = withParents(here)
    .filter((d) => d === '.' || projects?.dirs.has(d) || !has(`${d}/__init__.py`))
    .flatMap((d) => [d, path.posix.join(d, 'src')]);
  // Another project of the repo has it only when no two do: then it is unclear which.
  const elsewhere = [...(projects?.packages.get(spec.split('.')[0]) || [])];
  for (const root of elsewhere.length === 1 ? [...around, ...elsewhere] : around) {
    const hit = resolveIn(root, spec, names, has);
    if (hit.length) return hit;
  }
  return [];
}

module.exports = { resolvePython, pythonProjects };
