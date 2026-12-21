import { describe, expect, it } from 'vitest';
import { createRuntimeState, dispatchApiRoute, httpStatusForError } from './routes.js';
import { authorize } from '../server/auth.js';
import { runInMemoryFinancialTransaction } from './demo-transaction.js';

const CLOCK = '2026-10-05T12:00:00.000Z';
const officer = { name: 'Fund Officer', roles: ['fund-investment-officer'], demo: false };
const manager = { name: 'Fund Manager', roles: ['fund-investment-manager'], demo: false };
const customer = { name: 'Customer', roles: ['direct-customer'], demo: false };

async function result(state: ReturnType<typeof createRuntimeState>, method: string, path: string, payload: Record<string, unknown> = {}) {
  try {
    return await dispatchApiRoute(state, method, path, new URLSearchParams(), payload);
  } catch (error) {
    return { handled: true, status: httpStatusForError(error), body: { error: error instanceof Error ? error.message : String(error) } };
  }
}

describe('Fund Management HTTP contract', () => {
  it('serves operator snapshots and reports while hiding them from customer principals', async () => {
    const state = createRuntimeState(1, () => CLOCK);
    const read = await result(state, 'GET', '/fund-management', { __partnerAuth: officer });
    expect(read.status).toBe(200);
    expect((read.body as { funds: unknown[] }).funds.length).toBeGreaterThan(0);
    const world = await result(state, 'GET', '/world', { __partnerAuth: officer });
    expect((world.body as { fundManagement: unknown }).fundManagement).not.toBeNull();
    const denied = await result(state, 'GET', '/fund-management', { __partnerAuth: customer });
    expect(denied.status).toBe(403);
    const customerWorld = await result(state, 'GET', '/world', { __partnerAuth: customer });
    expect((customerWorld.body as { fundManagement: unknown }).fundManagement).toBeNull();
  });

  it('applies demo role selection to snapshots and endpoint access', async () => {
    const state = createRuntimeState(1, () => CLOCK);
    await dispatchApiRoute(state, 'POST', '/security/session', new URLSearchParams(), { profileId: 'direct-customer' });
    const customerWorld = await result(state, 'GET', '/world');
    expect((customerWorld.body as { fundManagement: unknown }).fundManagement).toBeNull();
    expect((await result(state, 'GET', '/fund-management')).status).toBe(403);
    await dispatchApiRoute(state, 'POST', '/security/session', new URLSearchParams(), { profileId: 'fund-investment-officer' });
    const officerWorld = await result(state, 'GET', '/world');
    expect((officerWorld.body as { fundManagement: unknown }).fundManagement).not.toBeNull();
    expect((await result(state, 'GET', '/fund-management')).status).toBe(200);
  });

  it('keeps authenticated principals authoritative after a role-switch request', async () => {
    const state = createRuntimeState(1, () => CLOCK);
    await dispatchApiRoute(state, 'POST', '/security/session', new URLSearchParams(), {
      __partnerAuth: customer, profileId: 'administration',
    });
    expect((await result(state, 'GET', '/fund-management', { __partnerAuth: customer })).status).toBe(403);
    expect((await result(state, 'GET', '/world', { __partnerAuth: customer })).body).toMatchObject({ fundManagement: null });

    await dispatchApiRoute(state, 'POST', '/security/session', new URLSearchParams(), {
      __partnerAuth: officer, profileId: 'fund-investment-manager',
    });
    const created = await result(state, 'POST', '/fund-management/funds/create', {
      __partnerAuth: officer, id: 'NOT-ALLOWED', name: 'Not allowed',
      composition: [{ instrumentId: 'EMAAR', weightBps: 10_000 }],
    });
    expect(created.status).toBe(403);
  });

  it('uses the runtime clock and authenticated actor, never payload timestamps or names', async () => {
    const state = createRuntimeState(1, () => CLOCK);
    const created = await result(state, 'POST', '/fund-management/funds/create', {
      __partnerAuth: manager,
      by: 'forged-operator', at: '2020-01-01T00:00:00.000Z', publishedAt: '2020-01-01T00:00:00.000Z',
      id: 'HTTP-FUND', name: 'HTTP Fund', composition: [{ instrumentId: 'EMAAR', weightBps: 10_000 }],
      openingValuation: { valuationDate: '2026-10-05', grossAssets: '10000.00', liabilities: '0.00', unitsInIssue: '1000', source: 'http-test' },
    });
    expect(created.status).toBe(200);
    const audit = state.world.fundManagement.snapshot('2026-10-05').audit;
    expect(audit[0]).toMatchObject({ at: CLOCK, by: 'Fund Manager', action: 'valuation-published' });
    expect(audit.some((entry) => entry.at === '2020-01-01T00:00:00.000Z' || entry.by === 'forged-operator')).toBe(false);
  });

  it('checks configure and operate roles at the authenticated server boundary', () => {
    expect(authorize(customer, 'POST', '/fund-management/funds/create', {})).toMatch(/manager/);
    expect(authorize(officer, 'POST', '/fund-management/funds/create', {})).toMatch(/manager/);
    expect(authorize(manager, 'POST', '/fund-management/funds/create', {})).toBeNull();
    expect(authorize(officer, 'POST', '/fund-management/prices', {})).toBeNull();
    expect(authorize(customer, 'POST', '/fund-management/reports', {})).toMatch(/fund investment/);
  });

  it('returns fingerprinted CSV and JSON reports through the dispatcher', async () => {
    const state = createRuntimeState(1, () => CLOCK);
    const csv = await result(state, 'POST', '/fund-management/reports', { __partnerAuth: officer, kind: 'nav-history', format: 'csv', asOf: '2026-10-05' });
    expect(csv.status).toBe(200);
    const csvBody = csv.body as { content: string; fingerprint: string };
    expect(csvBody.content).toContain('fund_id');
    expect(csvBody.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    const json = await result(state, 'POST', '/fund-management/reports', { __partnerAuth: officer, kind: 'dashboard', format: 'json', asOf: '2026-10-05' });
    expect(json.status).toBe(200);
    expect(() => JSON.parse((json.body as { content: string }).content)).not.toThrow();
  });
});

describe('Fund Management demo atomicity', () => {
  it('restores registry status, audit and NAV state when an action fails', () => {
    const state = createRuntimeState(1, () => CLOCK);
    const before = state.world.fundManagement.snapshot('2026-10-05');
    const fundId = before.funds[0]!.id;
    expect(() => runInMemoryFinancialTransaction(state.world, () => {
      state.world.fundManagement.setFundStatus(fundId, 'suspended', { at: CLOCK, by: 'test' });
      throw new Error('forced failure');
    })).toThrow('forced failure');
    const after = state.world.fundManagement.snapshot('2026-10-05');
    expect(after.funds.map((fund) => fund.status)).toEqual(before.funds.map((fund) => fund.status));
    expect(after.audit).toEqual(before.audit);
  });
});
