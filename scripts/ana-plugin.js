'use strict';
// Where Ana's plugin goes, and which copies of it node-code itself wrote.
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const SOURCE = path.join(__dirname, '..', 'ana', 'node-code', '__init__.py');
const pluginDir = () => path.join(process.env.ANA_HOME || path.join(os.homedir(), '.ana'), 'plugins', 'node-code');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

module.exports = { SOURCE, pluginDir, sha256 };
