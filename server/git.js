'use strict';
// The only place that runs Git. A repository's own config can name programs for
// Git to run, and looking at a project must never start one: each is turned off
// here, on the command line, which goes before every config file.
const os = require('node:os');
const { execFile, execFileSync } = require('node:child_process');

const OFF = Object.entries({
  'core.fsmonitor': 'false',
  'core.hooksPath': os.devNull,
  'log.showSignature': 'false', // gpg.program
}).flatMap(([key, value]) => ['-c', `${key}=${value}`]);
// Objects that a partial clone lacks would be fetched, by the remote's own programs.
const ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
const NO_DIFF_PROGRAMS = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];

const command = (args) => [...OFF, '--literal-pathspecs', ...args];
const options = (cwd, more) => ({ cwd, windowsHide: true, env: { ...process.env, ...ENV }, ...more });

// Rejects when Git fails.
function git(root, args, more) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', command(args), options(root, more), (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin?.end();
  });
}

function gitSync(cwd, args) {
  return execFileSync('git', command(args), options(cwd, { stdio: ['ignore', 'pipe', 'ignore'] })).toString();
}

// Comparing a file with a commit first passes it through the filters that
// attributes name, from any config file: one of the user's, such as Git LFS, may
// itself run what the project's config says.
async function filtersOff(root, more) {
  let keys;
  try {
    keys = (await git(root, ['config', '-z', '--name-only', '--get-regexp', '^filter\\.'], more)).split('\0').filter(Boolean);
  } catch (err) {
    if (err.code === 1) return []; // There are none.
    throw err;
  }
  const names = new Set(keys.map((key) => key.slice('filter.'.length, key.lastIndexOf('.'))));
  // -c ends the key at its first "=".
  if ([...names].some((name) => name.includes('='))) throw new Error('a Git filter that cannot be turned off');
  return [...names].flatMap((name) => ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((set) => ['-c', `filter.${name}.${set}`]));
}

async function gitDiff(root, args, more) {
  return git(root, [...await filtersOff(root, more), 'diff', ...NO_DIFF_PROGRAMS, ...args], more);
}

async function gitStatus(root, args, more) {
  return git(root, [...await filtersOff(root, more), 'status', '--ignore-submodules=all', ...args], more);
}

module.exports = { git, gitSync, gitDiff, gitStatus };
