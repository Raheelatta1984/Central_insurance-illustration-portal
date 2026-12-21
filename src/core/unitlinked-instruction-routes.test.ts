import { describe, expect, it, vi } from 'vitest';
import { createRuntimeState, dispatchApiRoute } from './routes.js';

const customer = (name: string) => ({ __partnerAuth: { name, roles: ['direct-customer'], demo: false } });
const manager = { __partnerAuth: { name: 'fund-manager', roles: ['fund-investment-manager'], demo: false } };

describe('unit-linked investment instruction routes', () => {
  it('scopes statement and unit reads to the authenticated policy owner', async () => {
    const state = createRuntimeState();
    const own = await dispatchApiRoute(state, 'GET', '/unit-linked/statements', new URLSearchParams(), customer('PTY-0001'));
    expect(own.status).toBe(200);
    expect(own.body).toEqual(expect.arrayContaining([expect.objectContaining({ policyId: 'UL-000123', partyId: 'PTY-0001' })]));
    await expect(dispatchApiRoute(state, 'GET', '/unit-linked/statements', new URLSearchParams(), customer('PTY-0002')))
      .resolves.toMatchObject({ status: 200, body: [] });
    await expect(dispatchApiRoute(state, 'GET', '/unit-linked/statement', new URLSearchParams('policyId=UL-000123'), customer('PTY-0002')))
      .rejects.toThrow('unit-linked policy access denied');
    const otherUnits = await dispatchApiRoute(state, 'GET', '/units', new URLSearchParams(), customer('PTY-0002'));
    expect(otherUnits.body).toMatchObject({ policyUnits: [], policyUnitsByPolicy: [], reproductions: [] });
    expect(JSON.stringify(otherUnits.body)).not.toContain('UL-000123');
  });

  it('keeps charge configuration and NAV cycling manager-only', async () => {
    const state = createRuntimeState();
    await expect(dispatchApiRoute(state, 'GET', '/unit-linked/charges', new URLSearchParams(), customer('PTY-0001')))
      .rejects.toThrow('insurer authority role');
    const rules = await dispatchApiRoute(state, 'GET', '/unit-linked/charges', new URLSearchParams(), manager);
    expect(rules.status).toBe(200);
    expect(rules.body).toMatchObject({ rules: expect.arrayContaining([expect.objectContaining({ productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL' })]) });
    await expect(dispatchApiRoute(state, 'POST', '/unit-linked/nav-cycle', new URLSearchParams(), {
      ...customer('PTY-0001'), valuationDate: '2026-10-06',
    })).rejects.toThrow('insurer authority role');
    const cycle = await dispatchApiRoute(state, 'POST', '/unit-linked/nav-cycle', new URLSearchParams(), {
      ...manager, valuationDate: '2026-10-06', at: '2026-10-06T12:00:00Z',
    });
    expect(cycle).toMatchObject({ status: 200, body: { valuationDate: '2026-10-06' } });
  });

  it('allows managers to file scoped charge versions and rejects unrelated products', async () => {
    const state = createRuntimeState();
    // The demo deliberately starts with an empty commercial channel registry; file the standard
    // channels explicitly before testing manager configuration, as the existing bootstrap route does.
    state.world.erp.channels.bootstrap('2026-10-05T12:00:00+04:00', 'test-manager');
    const filed = await dispatchApiRoute(state, 'POST', '/unit-linked/charges', new URLSearchParams(), {
      ...manager, productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL', chargeBps: 250,
      effectiveFrom: '2026-10-06', at: '2026-10-05T12:00:00+04:00',
    });
    expect(filed).toMatchObject({ status: 200, body: { rule: { version: 2, chargeBps: 250 } } });
    await expect(dispatchApiRoute(state, 'POST', '/unit-linked/charges', new URLSearchParams(), {
      ...manager, productId: 'PROD-LIFE-TERM', channelCode: 'DIRECT-PORTAL', chargeBps: 100,
    })).rejects.toThrow('registered unit-linked product');
    await expect(dispatchApiRoute(state, 'POST', '/unit-linked/charges', new URLSearchParams(), {
      ...customer('PTY-0001'), productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL', chargeBps: 100,
    })).rejects.toThrow('insurer authority role');
  });

  it('uses the runtime instruction clock and does not let customers bypass next-NAV capture', async () => {
    const state = createRuntimeState(1, () => '2026-10-05T16:30:00+04:00');
    const response = await dispatchApiRoute(state, 'POST', '/unit-linked/pay', new URLSearchParams(), {
      ...customer('PTY-0001'), policyId: 'UL-000123', paymentKind: 'ad-hoc-topup', amount: '100.00',
      channelCode: 'DIRECT-PORTAL', allocations: [{ fundId: 'FGLOBAL', weightBps: 10000 }],
      at: '2000-01-01T00:00:00Z',
    });
    expect(response.status).toBe(200);
    expect(state.world.unitLinked.listInvestmentInstructions('UL-000123').at(-1)?.instructionAt).toBe('2026-10-05T16:30:00+04:00');
    await expect(dispatchApiRoute(state, 'POST', '/unit-linked/pay', new URLSearchParams(), {
      ...customer('PTY-0001'), policyId: 'UL-000123', paymentKind: 'ad-hoc-topup', amount: '100.00',
      channelCode: 'DIRECT-PORTAL', deferToNextNav: false, allocations: [{ fundId: 'FGLOBAL', weightBps: 10000 }],
    })).rejects.toThrow('must wait for the next NAV cycle');
  });

  it('uses the runtime clock for switch and withdrawal previews instead of payload time', async () => {
    const state = createRuntimeState(1, () => '2026-10-05T16:30:00+04:00');
    const switchPreview = vi.spyOn(state.world.decider, 'previewSwitch');
    const withdrawalPreview = vi.spyOn(state.world.decider, 'previewWithdrawal');
    await dispatchApiRoute(state, 'POST', '/preview/switch', new URLSearchParams(), {
      ...customer('PTY-0001'), policyId: 'UL-000123', amount: '10.00', instructionAt: '2000-01-01T00:00:00Z',
    });
    await dispatchApiRoute(state, 'POST', '/preview/withdrawal', new URLSearchParams(), {
      ...customer('PTY-0001'), policyId: 'UL-000123', amount: '10.00', instructionAt: '2000-01-01T00:00:00Z',
    });
    expect(switchPreview).toHaveBeenCalledWith(expect.objectContaining({ instructionAt: '2026-10-05T16:30:00+04:00' }));
    expect(withdrawalPreview).toHaveBeenCalledWith(expect.objectContaining({ instructionAt: '2026-10-05T16:30:00+04:00' }));
    vi.restoreAllMocks();
  });

  it('rolls back a failed NAV-cycle route and retries without duplicate units or receipts', async () => {
    const state = createRuntimeState(1, () => '2026-10-05T16:30:00+04:00');
    // Publish the target NAV before capturing the instruction; capture itself must remain deferred.
    state.world.erp.injectNav(state.world, {
      fundId: 'FGLOBAL', valuationDate: '2026-10-06', grossAssets: '2000.00',
    });
    const captured = await dispatchApiRoute(state, 'POST', '/unit-linked/pay', new URLSearchParams(), {
      ...customer('PTY-0001'), policyId: 'UL-000123', paymentKind: 'ad-hoc-topup', amount: '100.00',
      channelCode: 'DIRECT-PORTAL', allocations: [{ fundId: 'FGLOBAL', weightBps: 10000 }],
    });
    const instructionId = (captured.body as { instructionId: string }).instructionId;
    const before = {
      transactions: state.world.unitLinked.transactions('UL-000123').length,
      receipts: state.world.erp.snapshot(state.world).receipts.length,
      instruction: state.world.unitLinked.listInvestmentInstructions().find((item) => item.id === instructionId),
    };
    vi.spyOn(state.world.erp, 'recordReceiptRecord').mockImplementation(() => { throw new Error('receipt write failed'); });
    await expect(dispatchApiRoute(state, 'POST', '/unit-linked/nav-cycle', new URLSearchParams(), {
      ...manager, valuationDate: '2026-10-06',
    })).rejects.toThrow('receipt write failed');
    expect(state.world.unitLinked.transactions('UL-000123')).toHaveLength(before.transactions);
    expect(state.world.erp.snapshot(state.world).receipts).toHaveLength(before.receipts);
    expect(state.world.unitLinked.listInvestmentInstructions().find((item) => item.id === instructionId)).toEqual(before.instruction);
    vi.restoreAllMocks();
    const retry = await dispatchApiRoute(state, 'POST', '/unit-linked/nav-cycle', new URLSearchParams(), {
      ...manager, valuationDate: '2026-10-06',
    });
    expect(retry.body).toMatchObject({ processed: [{ instructionId }] });
    expect(state.world.unitLinked.transactions('UL-000123')).toHaveLength(before.transactions + 1);
    expect(state.world.erp.snapshot(state.world).receipts).toHaveLength(before.receipts + 1);
  });

  it('captures a customer ad-hoc instruction through HTTP without allocating units', async () => {
    const state = createRuntimeState();
    const before = state.world.unitLinked.unitsOf('UL-000123', 'FGLOBAL');
    const response = await dispatchApiRoute(state, 'POST', '/unit-linked/pay', new URLSearchParams(), {
      ...customer('PTY-0001'), policyId: 'UL-000123', paymentKind: 'ad-hoc-topup', amount: '100.00',
      channelCode: 'DIRECT-PORTAL', allocations: [{ fundId: 'FGLOBAL', weightBps: 10000 }],
      at: '2026-10-05T16:30:00+04:00',
    });
    expect(response).toMatchObject({ status: 200, body: { status: 'pending-next-nav' } });
    expect(state.world.unitLinked.unitsOf('UL-000123', 'FGLOBAL')).toBe(before);
    expect(state.world.unitLinked.listInvestmentInstructions('UL-000123').at(-1)).toMatchObject({
      partyId: 'PTY-0001', channelCode: 'DIRECT-PORTAL', status: 'pending-next-nav',
    });
  });
});
