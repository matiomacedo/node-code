#!/usr/bin/env node
'use strict';
// The global command for agents other than Claude Code. scripts/help.js tells its
// commands; `hook --agent <name>`, which reads the agent's hook payload on stdin,
// is for the agents' plugins only.
const COMMANDS = {
  start: './ctl', stop: './ctl', hook: './hook', 'install-ana': './install-ana', 'uninstall-ana': './uninstall-ana',
};
const [name = 'help', ...rest] = process.argv.slice(2);
const wantsHelp = ['help', '--help', '-h'].includes(name) || (name !== 'hook' && (rest.includes('--help') || rest.includes('-h')));
if (wantsHelp) console.log(require('./help'));
else if (Object.hasOwn(COMMANDS, name)) require(COMMANDS[name]);
else {
  console.error(`node-code: there is no command "${name}".\n\n${require('./help')}`);
  process.exitCode = 1;
}
