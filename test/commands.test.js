'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { commandKind, Commands, RUNNING_MS } = require('../server/commands');
const { extract } = require('../server/hook-payload');

test('a command that only reads is known as one', () => {
  for (const c of ['ls', 'ls -la src', 'cat a.js | grep "=>" | head -5', 'cd src && ls; pwd', 'rg foo 2>/dev/null', 'git status', 'git -C sub log --oneline -5',
    'git diff | cat', "sed -n '1,20p' a.js", 'wc -l a.js 2>&1', '/bin/ls', 'find . -name "*.js"', 'LC_ALL=C ls\n']) assert.equal(commandKind(c), 'read', c);
});

test('a command that may change files is not', () => {
  for (const c of ['make', 'npm test', 'cat a > b', 'echo x >> a', 'ls && make', 'echo $(make)', 'echo "`make`"', 'cat a | tee b', 'find . -delete', 'find . -exec rm {} +',
    'sed -i s/a/b/ a.js', "sed -n 'w out' a.js", 'sort -o a a', 'ls & make', 'git commit -m x', 'git apply x.patch', '', undefined, 'git diff --output=x', 'ls\nmake']) {
    assert.equal(commandKind(c), 'change', String(c));
  }
});

test("Git commands that bring in another version of files are Git's", () => {
  for (const c of ['git merge main', 'git pull', 'git checkout -b x', 'git switch main', 'git stash pop', 'git rebase --continue', 'git -C sub -c a.b=c pull --rebase', 'cd x && git reset --hard',
    'GIT_EDITOR=true git rebase main', '/usr/bin/git restore .', 'git fetch && git merge origin/main && npm install', 'bash -c "git pull"', 'git cherry-pick abc', 'git co main', 'gh pr checkout 5',
    'if true; then git pull; fi', 'git --no-pager stash']) assert.equal(commandKind(c), 'git', c);
  for (const c of ['git status && make', 'cat git merge > x', 'git add . && git commit -m "merge"', 'git push > log', 'npm run git']) assert.equal(commandKind(c), 'change', c);
});

test('the whole command decides, though only its start is sent', () => {
  const msg = extract({ tool_name: 'Bash', tool_input: { command: `echo ${'x'.repeat(400)} && git merge main` } });
  assert.deepEqual([msg.command.length, msg.commandKind], [300, 'git']);
  assert.equal(extract({ tool_name: 'Read', tool_input: { file_path: 'a' } }).commandKind, undefined);
});

// What a scan finds is credited to the command that credit() returns.
const run = (steps) => {
  const c = new Commands();
  for (const [what, id, agent, kind, now = 0] of steps) {
    if (what === 'scan') c.scanStarts();
    else c[what]({ id, agent, kind }, now);
  }
  return c.credit(steps.at(-1)[4] ?? 0);
};

test('the last command that could have changed files is credited', () => {
  assert.deepEqual(run([['starts', 1, 'a', 'change'], ['ends', 1, 'a', 'change'], ['scan']]), { id: 1, git: false });
  assert.deepEqual(run([['ends', 1, 'a', 'change'], ['ends', 2, 'a', 'read'], ['scan']]), { id: 1, git: false });
  assert.deepEqual(run([['ends', 1, 'a', 'git'], ['ends', 2, 'a', 'change'], ['scan']]), { id: 2, git: true });
});

test('nobody is credited when another agent may have done it, or only reads ended', () => {
  assert.equal(run([['ends', 2, 'a', 'read'], ['scan']]), null);
  assert.equal(run([['ends', 1, 'a', 'change'], ['ends', 2, 'b', 'change'], ['scan']]), null);
  assert.equal(run([['starts', 1, 'b', 'change'], ['ends', 2, 'a', 'change'], ['scan']]), null);
  assert.equal(run([['ends', 2, 'a', 'change'], ['scan'], ['starts', 1, 'b', 'change'], ['ends', 1, 'b', 'change']]), null, 'while the scan ran');
  assert.equal(run([['ends', 2, 'a', 'change'], ['scan'], ['ends', 1, 'b', 'change'], ['scan']]).id, 1);
});

test("another agent's read, one's own second command and one that never ended block nothing", () => {
  assert.equal(run([['starts', 1, 'b', 'read'], ['ends', 2, 'a', 'change'], ['scan']]).id, 2);
  assert.equal(run([['starts', 1, 'a', 'change'], ['ends', 2, 'a', 'change'], ['scan']]).id, 2);
  assert.deepEqual(run([['starts', 1, 'a', 'git'], ['ends', 2, 'a', 'change'], ['scan']]), { id: 2, git: true });
  assert.equal(run([['starts', 1, 'b', 'change', 0], ['ends', 2, 'a', 'change', RUNNING_MS + 1], ['scan', 0, 0, 0, RUNNING_MS + 1]]).id, 2);
});
