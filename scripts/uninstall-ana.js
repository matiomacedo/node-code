#!/usr/bin/env node
'use strict';
// Removes what install-ana wrote. Everything in the folder is checked before
// anything goes: one file that node-code didn't write, and nothing is removed.
const fs = require('node:fs');
const path = require('node:path');
const { SOURCE, pluginDir, sha256 } = require('./ana-plugin');

// The plugins of the versions that didn't note their hash in command.json.
const EARLIER = [
  '02fc78179e902c734beb3a9e3b4ff0fce9832cf70ea5cb75c8323ccdab0d98d3',
  '41d40998a4455659f223a7b45b9fcd98f77818d7bdce15b9a20f27179ae68e21',
  'd1afe18aa1269565d6a904fe3cb73c19f3b48ed121ce9f905f5132912f2c28cf',
];
const PYTHON_CACHE = /^__init__\.[\w-]+(?:\.opt-\d)?\.pyc$/;

const dir = pluginDir();
const has = (type, ...at) => Boolean(fs.lstatSync(path.join(dir, ...at), { throwIfNoEntry: false })?.[type]());

function readNote() {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'command.json'), 'utf8')); } catch { return null; }
}

function isOwnNote(note) {
  const c = note?.command;
  const known = note && Object.keys(note).every((key) => ['command', 'command_sha256', 'plugin_sha256'].includes(key));
  if (note?.command_sha256 !== undefined && note.command_sha256 !== sha256(JSON.stringify(c))) return false;
  return known && Array.isArray(c) && c.length === 4 && c.every((part) => typeof part === 'string')
    && /[\\/]hook\.js$/.test(c[1]) && c[2] === '--agent' && c[3] === 'ana';
}

// The names in the folder that install-ana, or Python running the plugin, didn't make.
function strangers() {
  const note = readNote();
  const hashes = [sha256(fs.readFileSync(SOURCE)), ...EARLIER, ...(isOwnNote(note) ? [note.plugin_sha256] : [])];
  const isOwn = {
    '__init__.py': () => has('isFile', '__init__.py') && hashes.includes(sha256(fs.readFileSync(path.join(dir, '__init__.py')))),
    'command.json': () => has('isFile', 'command.json') && isOwnNote(note),
    __pycache__: () => has('isDirectory', '__pycache__')
      && fs.readdirSync(path.join(dir, '__pycache__')).every((f) => PYTHON_CACHE.test(f) && has('isFile', '__pycache__', f)),
  };
  return fs.readdirSync(dir).filter((name) => !(Object.hasOwn(isOwn, name) && isOwn[name]()));
}

function refuse(why) {
  console.error(`node-code: ${why} Nothing was removed.`);
  process.exitCode = 1;
}

function removeAll() {
  for (const name of fs.readdirSync(dir)) {
    if (name !== '__pycache__') { fs.unlinkSync(path.join(dir, name)); continue; }
    for (const f of fs.readdirSync(path.join(dir, name))) fs.unlinkSync(path.join(dir, name, f));
    fs.rmdirSync(path.join(dir, name));
  }
  fs.rmdirSync(dir);
}

function main() {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    console.log(`The node-code plugin is not installed in ${dir}.`);
    return;
  }
  if (!has('isDirectory')) return refuse(`${dir} is a link or a file, which install-ana doesn't make.`);
  const others = strangers();
  if (others.length) return refuse(`${dir} holds what install-ana didn't write: ${others.join(', ')}. Move it away or remove the folder yourself.`);
  removeAll();
  console.log(`Removed the node-code plugin from ${dir}. Restart Ana's backend to unload it.`);
}

main();
