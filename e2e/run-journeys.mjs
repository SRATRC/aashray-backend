// npm run test:journeys             every journey
// npm run test:journeys -- travel   only files with "travel" in their name
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mysqlServer } from './mysql.mjs';
import { nodeForBackend } from './stack.mjs';

await mysqlServer(); // once, before the files all ask for it at the same moment
const here = path.resolve(import.meta.dirname, 'journeys');
const wanted = process.argv.slice(2);
const files = fs.readdirSync(here).filter((f) => f.endsWith('.test.mjs') && (!wanted.length || wanted.some((w) => f.includes(w)))).map((f) => path.join(here, f));
if (!files.length) throw new Error(`No journey file matches ${wanted.join(', ')}`);
const { status } = spawnSync(nodeForBackend(), ['--test', `--test-concurrency=${process.env.E2E_WORKERS || Math.min(4, os.availableParallelism())}`, ...files], { stdio: 'inherit' });
process.exit(status);
