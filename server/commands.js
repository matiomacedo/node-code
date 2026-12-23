'use strict';
// Shell commands say nothing about the files they change, which a scan finds
// afterwards. This decides which command a change may be credited to.
const path = require('node:path');

const RUNNING_MS = 10 * 60 * 1000; // One without an end, such as a denied one, counts as running this long.
const MAX_COMMAND = 20000;
const READERS = new Set(('ls cat head tail less more wc nl bat pwd cd echo printf grep egrep fgrep rg ag find tree stat file du df which ' +
  'type whoami date ps uname hostname sort uniq cut tr diff cmp basename dirname realpath readlink jq true false test [ sleep sed git').split(' '));
const GIT_READS = new Set(('status diff log show blame grep describe shortlog rev-parse rev-list ls-files ls-tree ls-remote cat-file merge-base ' +
  'name-rev show-ref for-each-ref check-ignore whatchanged range-diff var version help').split(' '));
// Git commands that leave the files alone, or change them as an editor would. Any
// other, an alias too, may bring in another version of them.
const GIT_OTHER = new Set(('add commit push fetch branch tag remote config notes reflog symbolic-ref update-ref init clone worktree gc fsck archive ' +
  'bundle format-patch hash-object write-tree apply mv rm').split(' '));
const GIT_CALL = new RegExp('(?:^|[;&|({\\n"\'`]|\\b(?:then|do|else|sudo|time|env|exec|command|nohup|xargs)\\s)\\s*(?:\\w+=\\S*\\s+)*(?:[\\w./~-]*/)?git' +
  '((?:\\s+(?:-[Cc]\\s+\\S+|--(?:git-dir|work-tree|namespace)\\s+\\S+|-\\S+))*)\\s+([\\w-]+)', 'g');
const GH_CHECKOUT = /\bgh\s+(?:pr\s+checkout|repo\s+sync)\b/;

// What only prints or drops output is left out; quotes become part of a word.
function plainText(command) {
  return command
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => (q[0] === '"' && /`|\$\(/.test(q) ? '`' : q.slice(1, -1).replace(/[^\w,$.=-]/g, '_')))
    .replace(/\d?>&\d|[&\d]?>\s*\/dev\/null/g, ' ');
}

function readsOnly(part) {
  const words = part.trim().split(/\s+/);
  while (/^\w+=/.test(words[0])) words.shift();
  const name = path.posix.basename(words[0] || '');
  const args = words.slice(1);
  if (!READERS.has(name)) return false;
  if (name === 'git') return GIT_READS.has([...part.matchAll(GIT_CALL)][0]?.[2]) && !args.some((a) => a.startsWith('--output'));
  if (name === 'sed') return args[0] === '-n' && /^[\d,$;p]+$/.test(args[1] || '');
  if (name === 'find') return !args.some((a) => /^-(delete|exec|ok|fprint|fls)/.test(a));
  if (name === 'sort' || name === 'tree') return !args.some((a) => /^-\w*o|^--output/.test(a));
  return true;
}

// 'read' for a command known to change no file, 'git' for one with which Git may
// bring in other versions of files, else 'change'.
function commandKind(command) {
  const text = typeof command === 'string' ? command.slice(0, MAX_COMMAND) : '';
  const plain = plainText(text);
  const parts = plain.split(/&&|\|\||[;|&\n]/).filter((p) => p.trim());
  if (parts.length && text === command && !/[>`]|[$<]\(/.test(plain) && parts.every(readsOnly)) return 'read';
  const byGit = [...text.matchAll(GIT_CALL)].some(([, , sub]) => !GIT_READS.has(sub) && !GIT_OTHER.has(sub));
  return byGit || GH_CHECKOUT.test(text) ? 'git' : 'change';
}

class Commands {
  constructor() {
    this.running = new Map(); // id -> {id, agent, kind, at}
    this.ended = []; // Since the last scan started.
    this.scanned = []; // Those that the scan now running covers.
  }

  starts(command, now) {
    if (command.kind !== 'read') this.running.set(command.id, { ...command, at: now });
  }

  ends(command) {
    this.running.delete(command.id);
    if (command.kind !== 'read') this.ended.push(command);
  }

  scanStarts() {
    this.scanned = this.ended;
    this.ended = [];
  }

  // The command to credit with what the scan found, and whether Git may have
  // brought it in. Null when none ended or another agent's may have done it.
  credit(now) {
    const last = this.scanned.at(-1);
    if (!last) return null;
    for (const [id, { at }] of this.running) if (now - at > RUNNING_MS) this.running.delete(id);
    const all = [...this.scanned, ...this.ended, ...this.running.values()];
    if (all.some((c) => c.agent !== last.agent)) return null;
    return { id: last.id, git: all.some((c) => c.kind === 'git') };
  }
}

module.exports = { commandKind, Commands, RUNNING_MS };
