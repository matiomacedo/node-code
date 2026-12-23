'use strict';
// macOS finds a file by its name with accents composed or decomposed, and tools
// give either, so there every path is kept and compared in the composed form.
// Elsewhere the two are different files.
const canon = process.platform === 'darwin' ? (p) => p.normalize('NFC') : (p) => p;

module.exports = { canon };
