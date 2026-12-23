#!/usr/bin/env node
'use strict';
// Installs the Ana plugin into $ANA_HOME/plugins/node-code (default ~/.ana).
// command.json records absolute paths to node and the hook, because Ana.app
// starts its backend with the bare macOS PATH, where neither may be found, and
// the hashes of that command and the plugin, by which uninstall-ana knows them again.
const fs = require('node:fs');
const path = require('node:path');
const { SOURCE, pluginDir, sha256 } = require('./ana-plugin');

const dir = pluginDir();
fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(SOURCE, path.join(dir, '__init__.py'));
const command = [process.execPath, path.join(__dirname, 'hook.js'), '--agent', 'ana'];
const note = { command, command_sha256: sha256(JSON.stringify(command)), plugin_sha256: sha256(fs.readFileSync(SOURCE)) };
fs.writeFileSync(path.join(dir, 'command.json'), `${JSON.stringify(note, null, 2)}\n`);
console.log(`Installed the node-code plugin in ${dir}. Restart Ana's backend to load it.
To remove it again: node-code uninstall-ana`);
