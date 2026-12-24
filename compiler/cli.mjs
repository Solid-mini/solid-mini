#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { buildApp, watchApp } from './app.mjs';
import { loadConfig } from './config.mjs';

const USAGE = 'Usage: solid-mini build|watch [config.mjs]';

function formatCliError(error) {
  if (error && typeof error === 'object') {
    const base = error.message || String(error);
    if (Array.isArray(error.errors) && error.errors.length) {
      const details = error.errors.map(e => (e && typeof e === 'object' ? e.message || e.text || String(e) : String(e))).join('\n');
      return details && !base.includes(details) ? `${base}\n${details}` : base;
    }
    return base;
  }
  return String(error);
}

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log(`${USAGE}\n\nCommands:\n  build [config.mjs]  Build the Mini Program once\n  watch [config.mjs]  Watch source files and rebuild on changes\n\nOptions:\n  -h, --help          Show this help message\n  -v, --version       Show version`);
  process.exit(0);
}
if (args.includes('-v') || args.includes('--version')) {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(pkg.version);
  process.exit(0);
}

const [command, filename = 'solid-mini.config.mjs', ...extra] = args;
if (!['build', 'watch'].includes(command) || extra.length > 0) {
  console.error(USAGE);
  process.exit(1);
}

const configFile = path.resolve(filename);
const load = () => loadConfig(configFile);
const report = result => console.log(`Built ${Object.keys(result.entries).length} entries -> ${result.outdir}`);

try {
  if (command === 'build') {
    report(await buildApp(await load()));
  } else {
    const watcher = await watchApp(load, {
      watchFiles: [configFile],
      onBuild: report,
      onError: error => console.error(formatCliError(error)),
    });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, async () => { await watcher.close(); process.exit(0); });
    }
  }
} catch (error) {
  console.error(formatCliError(error));
  process.exit(1);
}
