// Regenerates contributes.languageModelTools / languageModelToolSets in package.json
// from src/bridge/tool-schemas.ts. Run with `npm run sync:tools`; `--check` exits 1 if stale.
import * as fs from 'fs';
import * as path from 'path';
import { toPackageJsonTools, toPackageJsonToolSets } from '../src/bridge/tool-schemas';

const file = path.join(__dirname, '..', 'package.json');
const original = fs.readFileSync(file, 'utf8');
const pkg = JSON.parse(original);
pkg.contributes.languageModelTools = toPackageJsonTools();
pkg.contributes.languageModelToolSets = toPackageJsonToolSets();
const next = JSON.stringify(pkg, null, 2) + '\n';

if (process.argv.includes('--check')) {
    if (next !== original) {
        console.error('package.json tool schemas are stale. Run `npm run sync:tools`.');
        process.exit(1);
    }
    console.log('package.json tool schemas are up to date.');
} else if (next !== original) {
    fs.writeFileSync(file, next);
    console.log(`Wrote ${pkg.contributes.languageModelTools.length} tools and ${pkg.contributes.languageModelToolSets.length} tool sets.`);
} else {
    console.log('package.json already up to date.');
}
