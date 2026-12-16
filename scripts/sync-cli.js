// Copies src/bridge/cli-template.js to a .webcure/cli.js (default: ../.webcure/cli.js,
// or the path given as the first argument). `--check` only reports drift.
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const check = args.includes('--check');
const target = path.resolve(args.find(a => !a.startsWith('--')) || path.join(__dirname, '..', '..', '.webcure', 'cli.js'));
const source = path.join(__dirname, '..', 'src', 'bridge', 'cli-template.js');
const src = fs.readFileSync(source, 'utf8');
const cur = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;

if (cur === src) {
    console.log(`${target} is up to date.`);
} else if (check) {
    console.error(`${target} differs from cli-template.js. Run \`npm run sync:cli\`.`);
    process.exit(1);
} else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, src, { mode: 0o755 });
    console.log(`Wrote ${target}`);
}
