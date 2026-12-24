import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CrashLabConfig } from './types.js';

/** Default config file names, in lookup order. */
export const CONFIG_FILES = [
  'crash-lab.config.mjs',
  'crash-lab.config.js',
  'crash-lab.config.ts',
  'crash-lab.config.mts',
  'crash-lab.config.cjs',
  'crash-lab.config.cts',
];

const TS_EXTENSIONS = new Set(['.ts', '.mts', '.cts']);

/** The first default config file that exists in `dir`. */
export function findConfig(dir = process.cwd()): string | undefined {
  return CONFIG_FILES.map((f) => join(dir, f)).find((f) => existsSync(f));
}

async function importTs(path: string, prefer: 'auto' | 'native'): Promise<unknown> {
  if (prefer === 'auto') {
    let jiti: typeof import('jiti') | undefined;
    try {
      jiti = await import('jiti');
    } catch {
      // optional peer dependency not installed: fall back to Node's own type stripping
    }
    if (jiti) {
      return jiti
        .createJiti(pathToFileURL(path).href, { moduleCache: false, fsCache: false })
        .import(path);
    }
  }
  try {
    return await import(`${pathToFileURL(path).href}?t=${Date.now()}`);
  } catch (err) {
    throw new Error(
      `Could not load TypeScript config ${path}: ${(err as Error).message}\n` +
        'Install jiti (npm i -D jiti) to load .ts configs on any Node version, use Node 22.18+ ' +
        '(built-in type stripping), or rename the config to .mjs.',
      { cause: err },
    );
  }
}

/**
 * Load and validate a crash-lab config. JavaScript configs are imported natively. TypeScript
 * configs (.ts/.mts/.cts) use jiti when it is installed (optional peer dependency, handles
 * extensionless imports of your app), otherwise Node's built-in type stripping (Node 22.18+).
 * Every call re-reads the file, so edits are picked up.
 */
export async function loadConfig(
  file: string,
  cwd = process.cwd(),
  options: { typescript?: 'auto' | 'native' } = {},
): Promise<CrashLabConfig> {
  const path = resolve(cwd, file);
  if (!existsSync(path)) throw new Error(`Config not found: ${path}`);
  const mod = TS_EXTENSIONS.has(extname(path))
    ? await importTs(path, options.typescript ?? 'auto')
    : await import(`${pathToFileURL(path).href}?t=${Date.now()}`);
  const config = ((mod as { default?: unknown }).default ?? mod) as CrashLabConfig;
  if (!config || !config.target || typeof config.secret !== 'string' || !config.event?.id) {
    throw new Error(`Invalid config ${path}: must export default { target, secret, event }`);
  }
  return config;
}

/** Commented starter config written by `webhook-crash-lab init`. */
export const STARTER_CONFIG = `// webhook-crash-lab config. Docs: https://github.com/Krrishkumar125/webhook-crash-lab
import { defineConfig } from 'webhook-crash-lab';

export default defineConfig({
  // Your running dev server (or import your app and pass (req) => app.fetch(req)).
  target: 'http://localhost:3000/api/webhooks/stripe',
  // The signing secret your handler verifies with in this environment.
  secret: process.env.STRIPE_WEBHOOK_SECRET ?? 'whsec_test_secret',
  event: {
    id: 'evt_crashlab_1',
    type: 'checkout.session.completed',
    data: { object: { id: 'cs_test_1', metadata: { userId: 'user_1' } } },
  },
  // Point these at a TEST database only. reset() runs before every scenario.
  adapter: {
    async reset() {
      // e.g. await prisma.creditLedger.deleteMany();
    },
    async observe() {
      // e.g. return { credits: (await prisma.user.findUnique({ where: { id: 'user_1' } }))?.credits ?? 0 };
      return {};
    },
  },
  // State after exactly ONE delivery. Keys you leave out are reported as "not tested".
  expect: { once: {} },
});
`;

/** Write the starter config to disk without overwriting an existing file. Returns the resolved path. */
export function writeStarterConfig(file = 'crash-lab.config.mjs', cwd = process.cwd()): string {
  const path = resolve(cwd, file);
  if (existsSync(path)) throw new Error(`Refusing to overwrite ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, STARTER_CONFIG);
  return path;
}
