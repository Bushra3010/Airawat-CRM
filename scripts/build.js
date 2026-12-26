'use strict';
// Build step: copy the browser libraries (barcode scanner, Excel reader) into the static site.
const fs = require('fs');
const path = require('path');

const out = path.join(__dirname, '..', 'public', 'vendor');
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(require.resolve('html5-qrcode/html5-qrcode.min.js'), path.join(out, 'html5-qrcode.min.js'));
fs.copyFileSync(path.join(path.dirname(require.resolve('read-excel-file/package.json')), 'bundle', 'read-excel-file.min.js'), path.join(out, 'read-excel-file.min.js'));
console.log('Copied html5-qrcode and read-excel-file to public/vendor');
