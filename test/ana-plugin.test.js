'use strict';
// Ana's plugin, run with a stand-in for the part of Ana it imports, and what Ana
// itself relies on to open the map.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

const STUB = `
class AnaPlugin: pass
class PluginHook:
    TOOL_EXECUTE_BEFORE = "before"
    TOOL_EXECUTE_AFTER = "after"
class PluginManifest:
    def __init__(self, **kw): self.__dict__.update(kw)
`;
const RUN = `
import asyncio, importlib.util, json, sys
spec = importlib.util.spec_from_file_location("node_code", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
plugin, sent = module.NodeCodePlugin(), []
plugin._send = sent.append
class Result:
    success, error, output, metadata = True, "", "SECRET", {}
async def main():
    args = json.loads(sys.argv[2])
    marked = await plugin.on_tool_execute_before("read_file", args)
    await plugin.on_tool_execute_after("read_file", marked, Result())
asyncio.run(main())
print(json.dumps({"sent": sent, "version": plugin.manifest().version}))
`;

function runPlugin(t, args) {
  if (spawnSync('python3', ['--version']).status !== 0) { t.skip('python3 not available'); return null; }
  const lib = tmp('nc-ana-lib-');
  fs.mkdirSync(path.join(lib, 'ana/plugin'), { recursive: true });
  for (const f of ['ana/__init__.py', 'ana/plugin/__init__.py']) fs.writeFileSync(path.join(lib, f), '');
  fs.writeFileSync(path.join(lib, 'ana/plugin/base.py'), STUB);
  const env = { ...process.env, PYTHONPATH: lib, PYTHONDONTWRITEBYTECODE: '1' };
  return JSON.parse(execFileSync('python3', ['-c', RUN, path.join(REPO, 'ana/node-code/__init__.py'), JSON.stringify(args)], { env }));
}

const CALL = { path: 'a.js', _session_id: 'kid', _project_dir: '/repo' };

test('the plugin sends who a subagent is and who started it', (t) => {
  const out = runPlugin(t, { ...CALL, _parent_session: 'mum', _agent_name: 'reviewer' });
  if (!out) return;
  assert.deepEqual(out.sent.map((p) => [p.phase, p.session, p.parent_session, p.agent_name]),
    [['before', 'kid', 'mum', 'reviewer'], ['after', 'kid', 'mum', 'reviewer']]);
  assert.equal(out.sent[0].id, out.sent[1].id);
  assert.deepEqual(out.sent[1].args, { path: 'a.js' });
  assert.ok(!JSON.stringify(out.sent).includes('SECRET'));
  assert.equal(out.version, require('../package.json').version);
});

test('with an Ana that names no agents, the plugin sends what it always did', (t) => {
  const out = runPlugin(t, CALL);
  if (!out) return;
  assert.deepEqual(Object.keys(out.sent[0]), ['phase', 'directory', 'session', 'id', 'tool', 'args']);
});

const status = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});

// Ana finds node-code through the plugin's command.json, starts the map and
// opens the address it prints. Changing any of this breaks Ana.
test('Ana can start, check and stop the map from what install-ana wrote', async () => {
  const home = tmp('nc-ana-home-');
  const root = tmp('nc-ana-repo-');
  const env = { ...process.env, ANA_HOME: home, NODE_CODE_DATA: tmp('nc-ana-data-') };
  delete env.CLAUDE_PLUGIN_DATA;
  execFileSync(process.execPath, [path.join(REPO, 'scripts/node-code.js'), 'install-ana'], { env });
  const { command: [node, hook] } = JSON.parse(fs.readFileSync(path.join(home, 'plugins/node-code/command.json'), 'utf8'));
  assert.equal(path.basename(hook), 'hook.js');
  const ctl = (...args) => {
    const r = spawnSync(node, [path.join(path.dirname(hook), 'node-code.js'), ...args, '--cwd', root], { env, encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout;
  };
  const first = ctl('start', '--no-open');
  try {
    const name = path.basename(root);
    const [, url] = first.match(new RegExp(`^node-code started for ${name}: (http://127\\.0\\.0\\.1:\\d+/\\?t=\\w+)\n$`));
    assert.equal(ctl('start', '--no-open'), `node-code already running for ${name}: ${url}\n`);
    assert.equal(await status(url.replace('/?', '/api/summary?')), 200);
    assert.equal(await status(`${url.replace('/?', '/api/summary?')}x`), 401);
  } finally {
    ctl('stop');
  }
});
