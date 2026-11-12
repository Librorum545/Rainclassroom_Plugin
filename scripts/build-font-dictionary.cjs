// Reproducible embedding: userscripts never download executable decoders or dictionaries.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const dictionary = JSON.parse(fs.readFileSync(path.join(__dirname, 'font-data/glyph-map.json'), 'utf8'));
const radicals = JSON.parse(fs.readFileSync(path.join(__dirname, 'font-data/radical-map.json'), 'utf8'));
for (const hash of Object.keys(dictionary)) {
    // Identical radical/ideograph outlines should decode to ordinary Chinese text.
    const code = dictionary[hash];
    dictionary[hash] = radicals[code] ?? String.fromCodePoint(code).normalize('NFKC').codePointAt(0);
}
if (Object.entries(dictionary).some(([hash, code]) => !/^[a-f0-9]{40}$/.test(hash)
    || !Number.isInteger(code) || code < 0 || code > 0x10ffff)) throw new Error('Invalid glyph dictionary');
const file = path.join(root, 'main.js');
const source = fs.readFileSync(file, 'utf8');
const expression = /\/\* GLYPH_DICTIONARY_BEGIN \*\/[\s\S]*?\/\* GLYPH_DICTIONARY_END \*\//;
if (!expression.test(source)) throw new Error('Dictionary markers missing');
const output = source.replace(expression, '/* GLYPH_DICTIONARY_BEGIN */'
    + JSON.stringify(dictionary) + '/* GLYPH_DICTIONARY_END */');
if (process.argv.includes('--check')) {
    if (output !== source) throw new Error('Embedded dictionary is stale');
} else fs.writeFileSync(file, output);
