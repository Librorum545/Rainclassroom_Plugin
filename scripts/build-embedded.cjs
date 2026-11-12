// Keep both installable userscripts on exactly the same tested implementation.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const output = source
    .replace('// @name         Rain Classroom Courseware Plugin', '// @name         Rain Classroom Courseware Plugin Embedded')
    .replace('const EMBEDDED_UI = false;', 'const EMBEDDED_UI = true;');
if (output === source || !output.includes('const EMBEDDED_UI = true;')) throw new Error('Embedded build marker missing');
const target = path.join(root, 'rainclassroom-embedded.user.js');
if (process.argv.includes('--check')) {
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== output) {
        throw new Error('Embedded userscript is stale; run node scripts/build-embedded.cjs');
    }
} else {
    fs.writeFileSync(target, output);
    console.log('Built rainclassroom-embedded.user.js');
}
