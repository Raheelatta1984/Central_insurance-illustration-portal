import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

type ReplayResponse = { status: number; json: () => Promise<unknown> };
type ReplayWindow = {
  location: { href: string };
  fetch: (input: string, init?: { method?: string; body?: string }) => Promise<ReplayResponse>;
  __OFFLINE__?: { endpoints: string[] };
};

describe('standalone offline replay', () => {
  it('applies Fund Management role gates without losing the recorded snapshot', async () => {
    const html = readFileSync(new URL('../../demo/offline.html', import.meta.url), 'utf8');
    const shim = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(shim).toBeTruthy();
    const window = { location: { href: 'file:///demo/offline.html' } } as ReplayWindow;
    runInNewContext(shim!, {
      window,
      document: { addEventListener() {} },
      URL,
      Promise,
      Date,
      console,
    });
    const call = async (path: string, init?: { method?: string; body?: string }) => {
      const response = await window.fetch(path, init);
      return { status: response.status, body: await response.json() as {
        fundManagement?: unknown;
        funds?: unknown[];
        world?: { fundManagement?: unknown };
      } };
    };

    const initial = await call('/api/fund-management');
    expect(initial.status).toBe(200);
    expect(initial.body.funds?.length).toBeGreaterThan(0);

    const customer = await call('/api/security/session', { method: 'POST', body: JSON.stringify({ profileId: 'direct-customer' }) });
    expect(customer.status).toBe(200);
    expect(customer.body.world?.fundManagement).toBeNull();
    expect((await call('/api/fund-management')).status).toBe(403);

    const officer = await call('/api/security/session', { method: 'POST', body: JSON.stringify({ profileId: 'fund-investment-officer' }) });
    expect(officer.status).toBe(200);
    expect(officer.body.world?.fundManagement).not.toBeNull();
    expect((await call('/api/fund-management')).status).toBe(200);
    expect((await call('/api/fund-management/funds/create', { method: 'POST', body: '{}' })).status).toBe(403);
    expect(window.__OFFLINE__?.endpoints).toHaveLength(97);
  });
});
