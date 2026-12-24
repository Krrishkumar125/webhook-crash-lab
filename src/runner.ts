import { isDeepStrictEqual } from 'node:util';
import { SCENARIOS, type ScenarioDef } from './scenarios.js';
import { providerOf } from './providers.js';
import { nowSeconds } from './signing.js';
import type {
  CheckResult,
  CrashLabConfig,
  CrashLabResult,
  ScenarioResult,
  State,
  Status,
  WebhookEvent,
} from './types.js';

type SignMode = 'valid' | 'invalid' | 'missing' | 'stale';

async function deliver(
  config: CrashLabConfig,
  body: string,
  mode: SignMode,
  eventId: string = config.event.id,
): Promise<number> {
  const provider = providerOf(config.provider);
  const header = config.signatureHeader ?? provider.signatureHeader;
  const age = mode === 'stale' ? (config.staleSeconds ?? 600) : 0;
  const secret = mode === 'invalid' ? provider.wrongSecret(config.secret) : config.secret;
  const signed = provider.headers({ body, secret, eventId, timestamp: nowSeconds() - age });
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const [k, v] of Object.entries(signed))
    if (k !== provider.signatureHeader) headers.set(k, v);
  if (mode !== 'missing') headers.set(header, signed[provider.signatureHeader] as string);
  const url = typeof config.target === 'string' ? config.target : 'http://crash-lab.local/webhook';
  const controller = new AbortController();
  const req = new Request(url, { method: 'POST', headers, body, signal: controller.signal });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(TIMED_OUT);
    }, timeoutOf(config));
  });
  const attempt = (async () => {
    try {
      const res = typeof config.target === 'string' ? await fetch(req) : await config.target(req);
      await res.arrayBuffer().catch(() => undefined);
      return res.status;
    } catch {
      // A thrown handler is what a framework would turn into a 500; an unreachable URL is 0.
      return typeof config.target === 'string' ? 0 : 500;
    }
  })();
  try {
    return await Promise.race([attempt, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Status code used internally for a delivery that got no response within `timeoutMs`. */
const TIMED_OUT = -1;
const DEFAULT_TIMEOUT_MS = 10_000;
const timeoutOf = (config: CrashLabConfig) => config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

const pick = (state: State, keys: string[]): State =>
  Object.fromEntries(keys.map((k) => [k, state[k]]));

function diff(expected: State, actual: State): string {
  return Object.keys(expected)
    .filter((k) => !isDeepStrictEqual(expected[k], actual[k]))
    .map((k) => `${k}: expected ${JSON.stringify(expected[k])}, got ${JSON.stringify(actual[k])}`)
    .join('; ');
}

function retryStatusCheck(codes: number[]): CheckResult {
  const name = 'http status';
  const [first, retry] = codes as [number, number];
  if (first >= 200 && first < 300)
    return {
      name,
      status: 'fail',
      detail: `The failed delivery returned ${first}. A 2xx tells the provider the event was handled, so it never retries and the work is lost.`,
    };
  if (retry < 200 || retry >= 300)
    return {
      name,
      status: 'fail',
      detail: `The retry after the failure returned ${retry}, expected 2xx.`,
    };
  return {
    name,
    status: 'pass',
    detail: `Failed delivery returned ${first} (the provider retries), the retry returned ${retry}.`,
  };
}

function statusCheck(def: ScenarioDef, codes: number[], timeoutMs: number): CheckResult {
  const name = 'http status';
  const timeouts = codes.filter((c) => c === TIMED_OUT).length;
  if (timeouts)
    return {
      name,
      status: 'fail',
      detail: `Handler did not respond within ${timeoutMs}ms (${timeouts}/${codes.length} requests). Providers treat a slow response as a failed delivery and retry it, so acknowledge quickly and do slow work in a queue.`,
    };
  if (codes.includes(0))
    return { name, status: 'fail', detail: 'Could not reach the target URL (connection failed).' };
  if (def.expectation === 'retry') return retryStatusCheck(codes);
  const crashed = codes.filter((c) => c >= 500);
  if (crashed.length)
    return {
      name,
      status: 'fail',
      detail: `Handler crashed with ${crashed[0]} (${crashed.length}/${codes.length} requests).`,
    };
  if (def.expectation === 'accept-once') {
    const bad = codes.filter((c) => c < 200 || c >= 300);
    return bad.length
      ? {
          name,
          status: 'fail',
          detail: `Expected 2xx for every delivery, got ${codes.join(', ')}.`,
        }
      : { name, status: 'pass', detail: `All ${codes.length} deliveries returned 2xx.` };
  }
  if (def.expectation === 'reject') {
    const c = codes[0] as number;
    return c >= 400 && c < 500
      ? { name, status: 'pass', detail: `Rejected with ${c}.` }
      : {
          name,
          status: 'fail',
          detail: `Expected a 4xx rejection, got ${c} (the event was accepted).`,
        };
  }
  return { name, status: 'pass', detail: `Responses: ${codes.join(', ')} (no crashes).` };
}

async function observe(config: CrashLabConfig): Promise<State> {
  await config.adapter?.settle?.();
  return (await config.adapter?.observe()) ?? {};
}

async function runScenario(def: ScenarioDef, config: CrashLabConfig): Promise<ScenarioResult> {
  const started = Date.now();
  const adapter = config.adapter;
  const once = config.expect?.once;
  const body = JSON.stringify(config.event);
  let codes: number[] = [];
  let state: CheckResult;

  if (def.id === 'stale-timestamp' && !providerOf(config.provider).timestamped) {
    const scheme = config.provider ?? 'stripe';
    return notTested(
      def,
      started,
      `${scheme} signatures carry no timestamp.`,
      `Not applicable to the ${scheme} scheme.`,
    );
  }
  if (def.id === 'retry-after-failure' && !adapter?.failNextEffect) {
    return notTested(
      def,
      started,
      'No `adapter.failNextEffect` configured.',
      'Add `failNextEffect()` to your adapter: make the next business write throw once.',
    );
  }
  if (def.expectation === 'sequence' && !config.sequence) {
    return finish(
      def,
      started,
      [],
      [
        { name: 'http status', status: 'not-tested', detail: 'No `sequence` configured.' },
        {
          name: 'business state',
          status: 'not-tested',
          detail: 'Add `sequence: { events, expected }` to test ordering.',
        },
      ],
    );
  }

  await adapter?.reset();
  const baseline = await observe(config);

  if (def.id === 'single-valid') codes = [await deliver(config, body, 'valid')];
  if (def.id === 'duplicate-sequential')
    for (let i = 0; i < (config.duplicates ?? 3); i++)
      codes.push(await deliver(config, body, 'valid'));
  if (def.id === 'duplicate-concurrent')
    codes = await Promise.all(
      Array.from({ length: config.concurrency ?? 5 }, () => deliver(config, body, 'valid')),
    );
  if (def.id === 'invalid-signature') codes = [await deliver(config, body, 'invalid')];
  if (def.id === 'missing-signature') codes = [await deliver(config, body, 'missing')];
  if (def.id === 'stale-timestamp') codes = [await deliver(config, body, 'stale')];
  if (def.id === 'malformed-json') codes = [await deliver(config, body.slice(0, -3), 'valid')];
  if (def.id === 'out-of-order')
    for (const e of [...(config.sequence?.events as WebhookEvent[])].reverse())
      codes.push(await deliver(config, JSON.stringify(e), 'valid', e.id));
  if (def.id === 'retry-after-failure') {
    await adapter?.failNextEffect?.();
    codes.push(await deliver(config, body, 'valid'));
    codes.push(await deliver(config, body, 'valid'));
  }

  const after = await observe(config);
  const name = 'business state';
  if (!adapter) {
    state = {
      name,
      status: 'not-tested',
      detail: 'No adapter configured, so business state was not checked.',
    };
  } else if (def.expectation === 'sequence') {
    const d = diff(config.sequence?.expected as State, after);
    state = d
      ? { name, status: 'fail', detail: `Final state is wrong after out-of-order delivery: ${d}.` }
      : { name, status: 'pass', detail: 'Final state matches the expected outcome.' };
  } else if (def.expectation === 'accept-once' || def.expectation === 'retry') {
    if (!once) {
      state = { name, status: 'not-tested', detail: 'No `expect.once` configured.' };
    } else {
      const d = diff(once, after);
      state = d
        ? {
            name,
            status: 'fail',
            detail: `The effect was applied more than once or not at all: ${d}.`,
          }
        : {
            name,
            status: 'pass',
            detail: `Applied exactly once (${JSON.stringify(pick(after, Object.keys(once)))}).`,
          };
    }
  } else {
    const keys = once ? Object.keys(once) : Object.keys(baseline);
    const d = diff(pick(baseline, keys), after);
    state = d
      ? { name, status: 'fail', detail: `A rejected delivery still changed state: ${d}.` }
      : { name, status: 'pass', detail: 'State unchanged.' };
  }
  return finish(def, started, codes, [statusCheck(def, codes, timeoutOf(config)), state]);
}

function notTested(def: ScenarioDef, started: number, http: string, state: string): ScenarioResult {
  return finish(
    def,
    started,
    [],
    [
      { name: 'http status', status: 'not-tested', detail: http },
      { name: 'business state', status: 'not-tested', detail: state },
    ],
  );
}

function finish(
  def: ScenarioDef,
  started: number,
  codes: number[],
  checks: CheckResult[],
): ScenarioResult {
  const statuses = checks.map((c) => c.status);
  const status: Status = statuses.includes('fail')
    ? 'fail'
    : statuses.every((s) => s === 'not-tested')
      ? 'not-tested'
      : 'pass';
  return {
    id: def.id,
    title: def.title,
    what: def.what,
    why: def.why,
    fix: def.fix,
    status,
    checks,
    responses: codes,
    durationMs: Date.now() - started,
  };
}

/** Run every (or the selected) crash scenario against your handler, one at a time. */
export async function runCrashLab(config: CrashLabConfig): Promise<CrashLabResult> {
  providerOf(config.provider); // fail fast on an unknown provider
  if (
    config.timeoutMs !== undefined &&
    !(Number.isFinite(config.timeoutMs) && config.timeoutMs > 0)
  )
    throw new Error(`timeoutMs must be a positive number of milliseconds, got ${config.timeoutMs}`);
  if (config.scenarios) {
    const known = SCENARIOS.map((s) => s.id);
    for (const id of config.scenarios) {
      if (!known.includes(id)) {
        throw new Error(`Unknown scenario "${id}". Known: ${known.join(', ')}`);
      }
    }
  }
  const startedAt = new Date().toISOString();
  const defs = SCENARIOS.filter((s) => !config.scenarios || config.scenarios.includes(s.id));
  const scenarios: ScenarioResult[] = [];
  for (const def of defs) scenarios.push(await runScenario(def, config));
  const count = (s: Status) => scenarios.filter((x) => x.status === s).length;
  const summary = { pass: count('pass'), fail: count('fail'), notTested: count('not-tested') };
  return {
    name: config.name ?? config.event.type,
    startedAt,
    ok: summary.fail === 0,
    summary,
    scenarios,
  };
}
