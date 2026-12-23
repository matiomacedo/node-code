'use strict';
// A repository's own config can name programs that Git runs. Reading a project
// must never run one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { scanRepo, findRoot, acceptsFile } = require('../server/scan');
const { readSource } = require('../server/source');
const { App } = require('../server/main');
const { Merges } = require('../server/merges');

// A repo with one commit, and a program that leaves a mark when it runs.
function trap() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nc-trap-')));
  const root = path.join(base, 'repo');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdio: 'ignore' });
  const mark = path.join(base, 'RAN');
  const program = path.join(base, 'program.sh');
  fs.writeFileSync(program, `#!/bin/sh\necho "$0 $@" >> '${mark}'\n`, { mode: 0o755 });
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'a.js'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'one');
  return { root, git, program, ran: () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : ''), clear: () => fs.rmSync(mark, { force: true }) };
}

async function readEverything(root) {
  findRoot(root);
  await scanRepo(root);
  await acceptsFile(root, 'a.js');
  const app = new App(root, root);
  app.index.add('a.js', { size: 1, mtimeMs: 1 });
  assert.equal((await app.gitHeat()).available, true);
  const merges = new Merges(root);
  await merges.merged([{ worktree: null, file: 'a.js' }], await merges.commits([])).catch(() => {});
  return readSource(root, 'a.js');
}

const CASES = {
  'a file system monitor': ({ git, program }) => git('config', 'core.fsmonitor', program),
  'an external diff': ({ git, program }) => git('config', 'diff.external', program),
  'a diff driver': ({ root, git, program }) => {
    fs.writeFileSync(path.join(root, '.gitattributes'), '*.js diff=x\n');
    git('config', 'diff.x.command', program);
    git('config', 'diff.x.textconv', program);
  },
  'a clean filter': ({ root, git, program }) => {
    fs.writeFileSync(path.join(root, '.gitattributes'), '*.js filter=x.Y\n');
    git('config', 'filter.x.Y.clean', program);
    git('config', 'filter.x.Y.required', 'true');
  },
  'a filter process': ({ root, git, program }) => {
    fs.writeFileSync(path.join(root, '.git/info/attributes'), '*.js filter=x\n');
    git('config', 'filter.x.process', program);
  },
  'a signature check': ({ git, program }) => {
    git('config', 'gpg.program', program);
    git('config', 'log.showSignature', 'true');
    const signed = execFileSync('git', ['cat-file', 'commit', 'HEAD'], { cwd: path.dirname(program) + '/repo' }).toString()
      .replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n');
    const hash = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: path.dirname(program) + '/repo', input: signed }).toString().trim();
    git('update-ref', 'HEAD', hash);
  },
  'a hook': ({ root, program }) => {
    fs.copyFileSync(program, path.join(root, '.git/hooks/post-index-change'));
  },
  'a remote that has the missing objects': ({ root, git, program }) => {
    const blob = execFileSync('git', ['rev-parse', 'HEAD:a.js'], { cwd: root }).toString().trim();
    fs.rmSync(path.join(root, '.git/objects', blob.slice(0, 2), blob.slice(2)));
    git('config', 'core.repositoryformatversion', '1');
    git('config', 'extensions.partialClone', 'origin');
    git('config', 'remote.origin.promisor', 'true');
    git('config', 'remote.origin.url', `ext::${program}`);
    git('config', 'protocol.ext.allow', 'always');
  },
};

for (const [name, set] of Object.entries(CASES)) {
  test(`reading a project never runs ${name} that it names`, { skip: process.platform === 'win32' }, async () => {
    const repo = trap();
    set(repo);
    repo.clear();
    const file = path.join(repo.root, 'a.js');
    if (name === 'a hook') fs.utimesSync(file, 1, 1); // Git then writes the file's new time to its index.
    else fs.writeFileSync(file, 'one\ntwo\n');
    const { diff } = await readEverything(repo.root);
    assert.equal(repo.ran(), '');
    if (name === 'a hook' || name.includes('missing')) return;
    assert.deepEqual(diff.hunks[0].lines, [{ op: ' ', text: 'one' }, { op: '+', text: 'two' }]);
  });
}

test('a filter whose name cannot be turned off means no diff', async () => {
  const { root, git, program, ran, clear } = trap();
  fs.writeFileSync(path.join(root, '.gitattributes'), '*.js filter=x=y\n');
  fs.appendFileSync(path.join(root, '.git/config'), `[filter "x=y"]\n\tclean = ${program}\n`);
  clear();
  fs.writeFileSync(path.join(root, 'a.js'), 'one\ntwo\n');
  const { text, diff } = await readSource(root, 'a.js');
  assert.deepEqual([text, diff, ran()], ['one\ntwo\n', null, '']);
});
