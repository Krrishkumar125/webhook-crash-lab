import { describe, expect, it, vi } from 'vitest';
import { combineAdapters } from '../src/adapters/bullmq.js';
import { createDemoApp, runCrashLab } from '../src/index.js';

describe('combineAdapters', () => {
  it('forwards failNextEffect so retry-after-failure runs when a combined adapter defines it', async () => {
    const demo = createDemoApp({ mode: 'fixed', secret: 'whsec_combine' });
    const secondary = {
      reset: async () => {},
      observe: async () => ({ jobs: 1 }),
    };
    const result = await runCrashLab({
      target: demo.handler,
      secret: 'whsec_combine',
      event: demo.events.grant,
      adapter: combineAdapters(demo.adapter, secondary),
      expect: { once: { credits: 100, ledgerEntries: 1, jobs: 1 } },
      scenarios: ['retry-after-failure'],
    });
    const retry = result.scenarios.find((s) => s.id === 'retry-after-failure');
    expect(retry?.status).toBe('pass');
    expect(retry?.responses).toEqual([500, 200]);
  });

  it('calls failNextEffect on every combined adapter that defines it', async () => {
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    const combined = combineAdapters(
      { reset: async () => {}, observe: async () => ({}), failNextEffect: first },
      { reset: async () => {}, observe: async () => ({}) },
      { reset: async () => {}, observe: async () => ({}), failNextEffect: second },
    );
    expect(combined.failNextEffect).toBeTypeOf('function');
    await combined.failNextEffect?.();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('omits failNextEffect when no combined adapter defines it', () => {
    const combined = combineAdapters(
      { reset: async () => {}, observe: async () => ({ a: 1 }) },
      { reset: async () => {}, observe: async () => ({ b: 2 }) },
    );
    expect(combined.failNextEffect).toBeUndefined();
  });
});
