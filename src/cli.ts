import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILES, findConfig, loadConfig, writeStarterConfig } from './config.js';
import { demoConfig, type DemoMode } from './demo/app.js';
import { toHtml } from './report/html.js';
import { toJson, toText } from './report/text.js';
import { runCrashLab } from './runner.js';
import type { CrashLabConfig, CrashLabResult } from './types.js';

declare const __VERSION__: string | undefined;
export interface Io {
  log(s: string): void;
  error(s: string): void;
}

const HELP = `webhook-crash-lab: crash-test your webhook handler

Usage:
  webhook-crash-lab demo [--mode broken|fixed] [--html file] [--json file]
  webhook-crash-lab init [file]            Write a starter crash-lab.config.mjs
  webhook-crash-lab run [config] [--html file] [--json file] [--quiet]

  config     A .mjs/.js/.ts/.mts/.cjs/.cts file exporting a config (default: crash-lab.config.*)
  --html     Write a plain-English HTML report
  --json     Write a JSON report
  --quiet    Only print the summary line

Exit codes: 0 no failures, 1 failures found, 2 usage or config error.`;

const version = () => (typeof __VERSION__ === 'string' ? __VERSION__ : '0.2.0');

function write(result: CrashLabResult, html?: string, json?: string) {
  if (html) writeFileSync(html, toHtml(result));
  if (json) writeFileSync(json, toJson(result));
}

export async function main(argv: string[], io: Io = console): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        quiet: { type: 'boolean', short: 'q' },
        html: { type: 'string' },
        json: { type: 'string' },
        mode: { type: 'string' },
      },
    });
  } catch (e) {
    io.error((e as Error).message);
    return 2;
  }
  const { values, positionals } = parsed;
  const [cmd, file] = positionals;
  if (values.version) return (io.log(version()), 0);
  if (values.help || !cmd) return (io.log(HELP), 0);

  if (cmd === 'init') {
    let path: string;
    try {
      path = writeStarterConfig(file);
    } catch (e) {
      io.error((e as Error).message);
      return 2;
    }
    io.log(
      `Wrote ${path}. Edit target, event and adapter, then: npx webhook-crash-lab run ${file ?? ''}`.trim(),
    );
    return 0;
  }

  if (cmd === 'demo') {
    if (values.mode && values.mode !== 'broken' && values.mode !== 'fixed')
      return (io.error('--mode must be "broken" or "fixed"'), 2);
    const modes: DemoMode[] = values.mode ? [values.mode as DemoMode] : ['broken', 'fixed'];
    let last: CrashLabResult | undefined;
    for (const mode of modes) {
      last = await runCrashLab(demoConfig(mode));
      io.log(`\n=== ${mode === 'broken' ? 'BROKEN handler' : 'FIXED handler'} ===`);
      io.log(toText(last));
    }
    write(last as CrashLabResult, values.html, values.json);
    return values.mode === 'broken' ? 1 : 0;
  }

  if (cmd === 'run') {
    const path = file ? resolve(file) : findConfig();
    if (!path)
      return (
        io.error(`Config not found: none of ${CONFIG_FILES.join(', ')} in ${process.cwd()}`),
        2
      );
    let config: CrashLabConfig;
    try {
      config = await loadConfig(path);
    } catch (e) {
      io.error((e as Error).message);
      return 2;
    }
    const result = await runCrashLab(config);
    const text = toText(result);
    io.log(values.quiet ? (text.split('\n').pop() as string) : text);
    write(result, values.html, values.json);
    return result.ok ? 0 : 1;
  }

  io.error(`Unknown command "${cmd}".\n\n${HELP}`);
  return 2;
}
