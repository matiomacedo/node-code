'use strict';
const path = require('node:path');
const { identify } = require('./agents');

const PHASE = { PreToolUse: 'start', PostToolUse: 'end', PostToolUseFailure: 'fail' };
const READ_ONLY = new Set(['cat', 'head', 'tail', 'less', 'more', 'wc', 'nl', 'bat']);
const SHELL_WRITES = /[>;&`]|\$\(/;

function target(index, p, cwd, action, heat) {
  const { kind, rel } = index.resolve(p, cwd);
  return kind ? { path: rel, action, heat } : null;
}

// What a finished call did to a file. One that is only in a worktree has no node,
// but belongs in the feed and the summary like any other.
function finishedTarget(index, p, cwd, action) {
  const { rel, kind } = index.resolve(p, cwd);
  return kind || index.elsewhere.has(rel) ? { path: rel, action, heat: true } : null;
}

// A file that does not exist yet has no node, so show the work on its folder.
function fileEditTargets(msg, index, phase) {
  const { rel, kind } = index.resolve(msg.filePath, msg.cwd);
  if (rel === null) return [];
  if (phase === 'end') return [finishedTarget(index, msg.filePath, msg.cwd, msg.created ? 'create' : 'edit')].filter(Boolean);
  if (kind) return [{ path: rel, action: 'edit', heat: true }];
  if (phase !== 'start') return [];
  const parent = index.kindOf(path.posix.dirname(rel)) ? path.posix.dirname(rel) : null;
  return parent ? [{ path: parent, action: 'edit', heat: false }] : [];
}

function searchTargets(msg, index) {
  const found = [];
  if (msg.searchPath) found.push(target(index, msg.searchPath, msg.cwd, 'read', false));
  for (const f of msg.matched || []) found.push(target(index, f, msg.cwd, 'read', false));
  return found.filter(Boolean);
}

function bashReadFiles(command, cwd, index) {
  if (!command || SHELL_WRITES.test(command)) return [];
  const words = command.split('|')[0].trim().split(/\s+/);
  const isSedPrint = words[0] === 'sed' && words[1] === '-n';
  if (!READ_ONLY.has(words[0]) && !isSedPrint) return [];
  return words.slice(1)
    .filter((w) => !w.startsWith('-'))
    .map((w) => index.resolve(w, cwd))
    .filter((r) => r.kind === 'file');
}

function bashTargets(msg, index) {
  if (!msg.changed) return bashReadFiles(msg.command, msg.cwd, index).map((r) => ({ path: r.rel, action: 'read', heat: false }));
  const created = new Set(msg.changed.created);
  return msg.changed.files
    .map((f) => finishedTarget(index, f, msg.cwd, created.has(f) ? 'create' : 'edit'))
    .filter(Boolean);
}

function fileLabel(msg, index) {
  const { rel } = index.resolve(msg.filePath, msg.cwd);
  return rel ?? msg.filePath;
}

function describe(msg, index) {
  switch (msg.tool) {
    case 'Read': {
      const t = finishedTarget(index, msg.filePath, msg.cwd, 'read');
      return { kind: 'read', targets: t ? [t] : [], label: fileLabel(msg, index) };
    }
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return { kind: 'edit', targets: fileEditTargets(msg, index, PHASE[msg.event]), label: fileLabel(msg, index) };
    case 'Grep':
    case 'Glob': {
      const where = msg.searchPath ? index.resolve(msg.searchPath, msg.cwd).rel ?? msg.searchPath : null;
      return {
        kind: 'search',
        targets: searchTargets(msg, index),
        label: where ? `"${msg.pattern}" in ${where}` : `"${msg.pattern}"`,
      };
    }
    case 'Bash':
      return { kind: 'bash', targets: bashTargets(msg, index), label: msg.command || '' };
    default:
      return { kind: 'other', targets: [], label: msg.tool };
  }
}

// The files a finished call read or edited, for finding overlaps: {path, action,
// worktree}. Unlike targets it holds files that have no node, such as one that is
// new in a worktree, and leaves out what a search only came across.
function fileTouches(msg, index, { kind }) {
  const isEdit = kind === 'edit' || (kind === 'bash' && msg.changed);
  if (!isEdit && kind !== 'read' && kind !== 'bash') return [];
  if (isEdit && msg.commandKind === 'git') return []; // Not this agent's work: Git brought it in.
  const files = kind === 'bash' && !isEdit ? bashReadFiles(msg.command, msg.cwd, index)
    : (isEdit && msg.changed ? msg.changed.files : [msg.filePath]).filter(Boolean).map((f) => index.resolve(f, msg.cwd));
  return files.filter((r) => r.rel !== null && r.kind !== 'dir')
    .map((r) => ({ path: r.rel, action: isEdit ? 'edit' : 'read', worktree: r.worktree }));
}

// Turns an extracted hook message into a repo-relative activity event. agent is
// the key of who, the agent that made the call.
function normalize(msg, index) {
  let phase = PHASE[msg.event];
  if (phase === 'fail' && msg.interrupt) phase = 'interrupt';
  const who = identify(msg);
  const what = describe(msg, index);
  const touches = phase === 'end' ? fileTouches(msg, index, what) : [];
  // A file's own worktree says more than the folder the agent was started in.
  const place = msg.filePath ? index.resolve(msg.filePath, msg.cwd) : index.resolve('.', msg.cwd);
  return {
    id: msg.id,
    phase,
    tool: msg.tool,
    session: msg.session,
    agent: who.key,
    who,
    worktree: place.worktree,
    error: msg.error,
    created: msg.created,
    touches,
    ...what,
  };
}

module.exports = { normalize };
