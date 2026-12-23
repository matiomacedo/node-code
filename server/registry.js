'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listWorktrees, worktreeOf, isInside } = require('./worktrees');
const { canon } = require('./names');

const serversDir = (dataDir) => path.join(dataDir, 'servers');
const entryPath = (dataDir, root) =>
  path.join(serversDir(dataDir), `${crypto.createHash('sha1').update(root).digest('hex').slice(0, 16)}.json`);

function write(dataDir, entry) {
  fs.mkdirSync(serversDir(dataDir), { recursive: true, mode: 0o700 });
  const target = entryPath(dataDir, entry.root);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function read(dataDir, root) {
  try {
    return JSON.parse(fs.readFileSync(entryPath(dataDir, root), 'utf8'));
  } catch {
    return null;
  }
}

function remove(dataDir, root) {
  fs.rmSync(entryPath(dataDir, root), { force: true });
}

// Removes the entry only if this process wrote it, so an orphaned server
// shutting down cannot unregister the live one.
function removeOwned(dataDir, root, pid) {
  if (read(dataDir, root)?.pid === pid) remove(dataDir, root);
}

function list(dataDir) {
  let names;
  try { names = fs.readdirSync(serversDir(dataDir)); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try { out.push(JSON.parse(fs.readFileSync(path.join(serversDir(dataDir), name), 'utf8'))); } catch { /* being replaced */ }
  }
  return out;
}

// The first candidate path inside a registered repo, or inside one of its
// worktrees, decides. The deepest folder wins, so nested repos get their own
// calls, and a worktree with its own server keeps them.
function pickServer(servers, candidates) {
  const repos = servers.map((server) => ({ server, worktrees: listWorktrees(server.root) }));
  for (const p of candidates.map(canon)) {
    let best = null;
    for (const { server, worktrees } of repos) {
      const tree = worktreeOf(worktrees, p);
      const own = isInside(server.root, p) ? server.root.length + 0.5 : 0; // A tie goes to the folder's own server.
      const depth = Math.max(own, tree ? tree.dir.length : 0);
      if (depth && (!best || depth > best.depth)) best = { server, depth };
    }
    if (best) return best.server;
  }
  return null;
}

// Where agents other than Claude Code, which supplies its own, keep the registry.
const defaultDataDir = () => process.env.NODE_CODE_DATA || path.join(os.homedir(), '.node-code');

module.exports = { write, read, remove, removeOwned, list, pickServer, defaultDataDir };
