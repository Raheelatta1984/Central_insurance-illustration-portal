import { describe, expect, it, vi } from 'vitest';
import { buildWorld } from './demo.js';
import { money } from './money.js';
import { unitsToDecimal } from './units.js';
import {
  buildUnitLinkedStatement,
  buildWeeklyUnitLinkedStatement,
  executeUnitLinkedInvestmentPayment,
  previewUnitLinkedInvestmentPayment,
  processUnitLinkedInvestmentNavCycle,
  splitMoneyByWeights,
  validateBpsWeights,
} from './unitlinked-statement.js';

describe('unit-linked statement and allocations', () => {
  it('allocates every minor unit and rejects invalid weights', () => {
    const weights = [{ fundId: 'A', bps: 7000 }, { fundId: 'B', bps: 3000 }];
    const legs = splitMoneyByWeights(money(101n, 'AED'), weights);
    expect(legs.reduce((sum, leg) => sum + leg.amount.minor, 0n)).toBe(101n);
    expect(validateBpsWeights([{ fundId: 'A', bps: 5000 }, { fundId: 'A', bps: 5000 }]).valid).toBe(false);
    expect(() => splitMoneyByWeights(money(101n, 'AED'), [{ fundId: 'A', bps: 2000 }])).toThrow();
  });

  it('checks every fund price before any policy changes or payment legs', () => {
    const world = buildWorld();
    const policy = world.erp.getPolicy('UL-000123')!;
    const before = { frequency: policy.paymentFrequency, targets: policy.targetWeights, journals: world.ledger.allJournals().length, txns: world.unitLinked.transactions(policy.policyId).length, alterations: world.erp.snapshot(world).alterations.length };
    const priceAt = world.nav.priceAt.bind(world.nav);
    vi.spyOn(world.nav, 'priceAt').mockImplementation((fundId, date) => {
      if (fundId === 'FBAL') throw new Error('missing second fund NAV');
      return priceAt(fundId, date);
    });
    expect(() => executeUnitLinkedInvestmentPayment(world, {
      policyId: policy.policyId, paymentKind: 'ad-hoc-topup', amount: '100.00', at: '2026-10-05T11:15:00+04:00',
      billingFrequency: 'quarterly', updatePolicyFrequency: true, saveAsStandingAllocations: true,
      allocations: [{ fundId: 'FGLOBAL', weightBps: 5000 }, { fundId: 'FBAL', weightBps: 5000 }],
    })).toThrow('missing second fund NAV');
    expect(policy.paymentFrequency).toBe(before.frequency);
    expect(policy.targetWeights).toEqual(before.targets);
    expect(world.ledger.allJournals()).toHaveLength(before.journals);
    expect(world.unitLinked.transactions(policy.policyId)).toHaveLength(before.txns);
    vi.restoreAllMocks();
    expect(world.erp.snapshot(world).alterations).toHaveLength(before.alterations);
  });

  it('rejects a zero payment without changing frequency', () => {
    const world = buildWorld();
    const policy = world.erp.getPolicy('UL-000123')!;
    const frequency = policy.paymentFrequency;
    expect(() => executeUnitLinkedInvestmentPayment(world, { policyId: policy.policyId, paymentKind: 'ad-hoc-topup', amount: '0', billingFrequency: 'annual', updatePolicyFrequency: true })).toThrow(/greater than zero/);
    expect(policy.paymentFrequency).toBe(frequency);
  });

  it('builds a reproducible statement for the seeded unit-linked policy', () => {
    const world = buildWorld();
    const statement = buildUnitLinkedStatement(world, 'UL-000123');
    expect(statement.policyId).toBe('UL-000123');
    expect(world.unitLinked.reproduce('UL-000123').ok).toBe(true);
    const times = statement.lines.map((line) => Date.parse(line.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(statement.recommendedFunds).toEqual([{ fundId: 'FGLOBAL', fundName: expect.any(String), weightPct: '60.00%' }, { fundId: 'FBAL', fundName: expect.any(String), weightPct: '40.00%' }]);
    expect(statement.fundHistory[0]).toMatchObject({ date: '2026-09-29', daysSinceCommencement: 0 });
    expect(statement.fundHistory.at(-1)?.funds.map((fund) => fund.fundId).sort()).toEqual(['FBAL', 'FGLOBAL']);
    expect(() => buildUnitLinkedStatement(world, 'MTR-0441')).toThrow();
  });

  it('captures an after-cut-off ad-hoc instruction without allocating units before the next NAV', () => {
    const world = buildWorld();
    const policyId = 'UL-000123';
    const beforeUnits = world.unitLinked.unitsOf(policyId, 'FGLOBAL');
    const beforeTransactions = world.unitLinked.transactions(policyId).length;
    const beforeJournals = world.ledger.allJournals().length;
    const beforeReceipts = world.erp.snapshot(world).receipts.length;
    const input = {
      policyId,
      paymentKind: 'ad-hoc-topup' as const,
      amount: '100.00',
      channelCode: 'DIRECT-PORTAL',
      allocations: [{ fundId: 'FGLOBAL', weightBps: 10_000 }],
      at: '2026-10-05T16:30:00+04:00',
    };
    const preview = previewUnitLinkedInvestmentPayment(world, input);
    expect(preview.allocationStatus).toBe('pending-next-nav');
    expect(preview.allocations[0]).toMatchObject({ valuationDate: '2026-10-06', navPriceEstimated: true, status: 'pending-next-nav' });
    const result = executeUnitLinkedInvestmentPayment(world, input);
    expect(result.status).toBe('pending-next-nav');
    expect(result.instructionId).toMatch(/^UL-INV-/);
    expect(result.allocations[0]).toMatchObject({ valuationDate: '2026-10-06', unitsConverted: null, status: 'pending-next-nav' });
    expect(world.unitLinked.unitsOf(policyId, 'FGLOBAL')).toBe(beforeUnits);
    expect(world.unitLinked.transactions(policyId)).toHaveLength(beforeTransactions);
    expect(world.ledger.allJournals()).toHaveLength(beforeJournals);
    expect(world.erp.snapshot(world).receipts).toHaveLength(beforeReceipts);
    expect(world.unitLinked.listInvestmentInstructions(policyId).at(-1)).toMatchObject({ partyId: 'PTY-0001', status: 'pending-next-nav' });
    const weekly = buildWeeklyUnitLinkedStatement(world, policyId);
    expect(weekly.pendingInvestments).toEqual(expect.arrayContaining([expect.objectContaining({
      instructionId: result.instructionId, transactionId: null, fundId: 'FGLOBAL', unitsDelta: '0.000000', status: 'pending-next-nav',
    })]));
    expect(weekly.funds.find((fund) => fund.fundId === 'FGLOBAL')?.closingUnits).toBe(unitsToDecimal(world.unitLinked.unitsOf(policyId, 'FGLOBAL')));
  });

  it('reports pending cash in the policy timezone even when its UTC date is in the next week', () => {
    const world = buildWorld();
    const regionalSnapshot = world.erp.regionalSnapshot.bind(world.erp);
    vi.spyOn(world.erp, 'regionalSnapshot').mockImplementation(() => ({
      ...regionalSnapshot(), timezone: 'America/New_York',
    }));
    const instruction = world.unitLinked.queueAdHocInvestment({
      policyId: 'UL-000123', partyId: 'PTY-0001', channelCode: 'DIRECT-PORTAL',
      // Sunday 22:30 in New York, but already Monday 02:30 UTC.
      instructionAt: '2026-10-05T02:30:00Z', chargeBps: 200,
      legs: [{ fundId: 'FGLOBAL', amount: money(10_000n, 'AED') }],
    });
    const weekly = buildWeeklyUnitLinkedStatement(world, 'UL-000123', '2026-09-28');
    expect(weekly).toMatchObject({ weekStart: '2026-09-28', weekEnd: '2026-10-04', closingDate: '2026-10-04' });
    expect(weekly.pendingInvestments).toEqual(expect.arrayContaining([expect.objectContaining({
      instructionId: instruction.id, transactionId: null, grossAmount: '100.00 AED', status: 'pending-next-nav',
    })]));
    vi.restoreAllMocks();
  });

  it('allocates a queued leg only after its exact NAV is published and links the receipt once', () => {
    const world = buildWorld();
    const policyId = 'UL-000123';
    const result = executeUnitLinkedInvestmentPayment(world, {
      policyId, paymentKind: 'ad-hoc-topup', amount: '100.00', channelCode: 'DIRECT-PORTAL',
      allocations: [{ fundId: 'FGLOBAL', weightBps: 10_000 }], at: '2026-10-05T16:30:00+04:00',
    });
    const instructionId = result.instructionId;
    const beforeUnits = world.unitLinked.unitsOf(policyId, 'FGLOBAL');
    const waiting = processUnitLinkedInvestmentNavCycle(world, { valuationDate: '2026-10-06' });
    expect(waiting.processed).toHaveLength(0);
    expect(waiting.pending.some((leg) => leg.instructionId === instructionId)).toBe(true);
    expect(world.unitLinked.unitsOf(policyId, 'FGLOBAL')).toBe(beforeUnits);
    const injected = world.erp.injectNav(world, {
      fundId: 'FGLOBAL', valuationDate: '2026-10-06', grossAssets: '2000.00', liabilities: '0.00',
    });
    expect(injected.investmentCycle.processed.some((leg) => leg.instructionId === instructionId)).toBe(true);
    expect(world.unitLinked.unitsOf(policyId, 'FGLOBAL')).toBeGreaterThan(beforeUnits);
    const instruction = world.unitLinked.listInvestmentInstructions(policyId).find((item) => item.id === instructionId)!;
    expect(instruction.status).toBe('allocated');
    expect(instruction.receiptIds).toHaveLength(1);
    const again = processUnitLinkedInvestmentNavCycle(world, { valuationDate: '2026-10-06' });
    expect(again.processed).toHaveLength(0);
    expect(instruction.receiptIds).toHaveLength(1);
  });

  it('uses the charge version effective on the instruction date, not a later rule version', () => {
    const world = buildWorld();
    world.unitLinked.configureAdHocCharge({
      productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL', chargeBps: 300,
      effectiveFrom: '2026-10-06', at: '2026-10-05T12:00:00+04:00', by: 'manager',
    });
    expect(world.unitLinked.resolveAdHocCharge({ productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL', effectiveDate: '2026-10-05' }).chargeBps).toBe(200);
    expect(world.unitLinked.resolveAdHocCharge({ productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL', effectiveDate: '2026-10-06' }).chargeBps).toBe(300);
    const result = executeUnitLinkedInvestmentPayment(world, {
      policyId: 'UL-000123', paymentKind: 'ad-hoc-topup', amount: '100.00', channelCode: 'DIRECT-PORTAL',
      allocations: [{ fundId: 'FGLOBAL', weightBps: 10_000 }], at: '2026-10-05T16:30:00+04:00',
    });
    expect(result.chargeBps).toBe(200);
    expect(result.chargeRule).toMatchObject({ version: 1 });
  });

  it('uses the latest filed version when two charge versions share an effective date', () => {
    const world = buildWorld();
    world.unitLinked.configureAdHocCharge({
      productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL', chargeBps: 300,
      effectiveFrom: '2026-09-01', at: '2026-09-02T12:00:00+04:00', by: 'manager',
    });
    expect(world.unitLinked.resolveAdHocCharge({
      productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL', effectiveDate: '2026-10-05',
    })).toMatchObject({ version: 2, chargeBps: 300 });
  });

  it('does not partially allocate a multi-fund instruction when another fund NAV is missing', () => {
    const world = buildWorld();
    const policyId = 'UL-000123';
    const before = world.unitLinked.transactions(policyId).length;
    const result = executeUnitLinkedInvestmentPayment(world, {
      policyId, paymentKind: 'ad-hoc-topup', amount: '100.00', channelCode: 'DIRECT-PORTAL',
      allocations: [{ fundId: 'FGLOBAL', weightBps: 5000 }, { fundId: 'FBAL', weightBps: 5000 }],
      at: '2026-10-05T16:30:00+04:00',
    });
    world.erp.injectNav(world, { fundId: 'FGLOBAL', valuationDate: '2026-10-06', grossAssets: '2000.00' });
    expect(world.unitLinked.transactions(policyId)).toHaveLength(before);
    world.erp.injectNav(world, { fundId: 'FBAL', valuationDate: '2026-10-06', grossAssets: '2000.00' });
    expect(world.unitLinked.transactions(policyId)).toHaveLength(before + 2);
    expect(world.unitLinked.listInvestmentInstructions(policyId).find((item) => item.id === result.instructionId)?.status).toBe('allocated');
  });

  it('does not change policy settings when deferred capture fails', () => {
    const world = buildWorld();
    const policy = world.erp.getPolicy('UL-000123')!;
    const before = {
      frequency: policy.paymentFrequency,
      targets: policy.targetWeights,
      alterations: world.erp.snapshot(world).alterations.length,
      instructions: world.unitLinked.listInvestmentInstructions().length,
    };
    vi.spyOn(world.unitLinked, 'queueAdHocInvestment').mockImplementation(() => { throw new Error('capture failed'); });
    expect(() => executeUnitLinkedInvestmentPayment(world, {
      policyId: policy.policyId, paymentKind: 'ad-hoc-topup', amount: '100.00', channelCode: 'DIRECT-PORTAL',
      allocations: [{ fundId: 'FGLOBAL', weightBps: 10000 }], at: '2026-10-05T16:30:00+04:00',
      billingFrequency: 'monthly', updatePolicyFrequency: true, saveAsStandingAllocations: true,
    })).toThrow('capture failed');
    expect(policy.paymentFrequency).toBe(before.frequency);
    expect(policy.targetWeights).toEqual(before.targets);
    expect(world.erp.snapshot(world).alterations).toHaveLength(before.alterations);
    expect(world.unitLinked.listInvestmentInstructions()).toHaveLength(before.instructions);
    vi.restoreAllMocks();
  });

  it('rolls back every NAV leg on a late receipt failure and retries without duplication', () => {
    const world = buildWorld();
    const policyId = 'UL-000123';
    const before = {
      transactions: world.unitLinked.transactions(policyId).length,
      receipts: world.erp.snapshot(world).receipts.length,
      journals: world.ledger.allJournals().length,
      premiumMinor: world.erp.getPolicy(policyId)!.totalPremiumPaid.minor,
    };
    const result = executeUnitLinkedInvestmentPayment(world, {
      policyId, paymentKind: 'ad-hoc-topup', amount: '100.00', channelCode: 'DIRECT-PORTAL',
      allocations: [{ fundId: 'FGLOBAL', weightBps: 5000 }, { fundId: 'FBAL', weightBps: 5000 }],
      at: '2026-10-05T16:30:00+04:00',
    });
    const queued = world.unitLinked.listInvestmentInstructions(policyId).find((item) => item.id === result.instructionId)!;
    const secondLegId = queued.legs.find((leg) => leg.fundId === 'FBAL')!.legId;
    const originalReceipt = world.erp.recordReceiptRecord.bind(world.erp);
    let failOnce = true;
    vi.spyOn(world.erp, 'recordReceiptRecord').mockImplementation((input) => {
      if (failOnce && input.legId === secondLegId) {
        failOnce = false;
        throw new Error('receipt write failed');
      }
      return originalReceipt(input);
    });
    world.erp.injectNav(world, { fundId: 'FGLOBAL', valuationDate: '2026-10-06', grossAssets: '2000.00' });
    expect(() => world.erp.injectNav(world, {
      fundId: 'FBAL', valuationDate: '2026-10-06', grossAssets: '2000.00',
    })).toThrow('receipt write failed');

    // The first leg's transaction, receipt, journals and premium credit must not survive either.
    expect(world.unitLinked.transactions(policyId)).toHaveLength(before.transactions);
    expect(world.erp.snapshot(world).receipts).toHaveLength(before.receipts);
    expect(world.ledger.allJournals()).toHaveLength(before.journals);
    expect(world.erp.getPolicy(policyId)!.totalPremiumPaid.minor).toBe(before.premiumMinor);
    const pending = world.unitLinked.listInvestmentInstructions(policyId).find((item) => item.id === result.instructionId)!;
    expect(pending.status).toBe('pending-next-nav');
    expect(pending.transactionIds).toEqual([]);
    expect(pending.receiptIds).toEqual([]);
    expect(pending.legs.every((leg) => leg.status === 'pending-next-nav' && leg.transactionId === null && leg.receiptId === null)).toBe(true);

    const retry = processUnitLinkedInvestmentNavCycle(world, { valuationDate: '2026-10-06' });
    expect(retry.processed).toHaveLength(2);
    expect(retry.processed.every((leg) => leg.instructionId === result.instructionId)).toBe(true);
    expect(world.unitLinked.transactions(policyId)).toHaveLength(before.transactions + 2);
    expect(world.erp.snapshot(world).receipts).toHaveLength(before.receipts + 2);
    const instruction = world.unitLinked.listInvestmentInstructions(policyId).find((item) => item.id === result.instructionId)!;
    expect(instruction.status).toBe('allocated');
    expect(instruction.receiptIds).toHaveLength(2);
    expect(instruction.legs.every((leg) => leg.receiptId && instruction.receiptIds.includes(leg.receiptId))).toBe(true);
    expect(processUnitLinkedInvestmentNavCycle(world, { valuationDate: '2026-10-06' }).processed).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it('rejects impossible calendar dates instead of normalizing them into another cycle', () => {
    const world = buildWorld();
    expect(() => buildWeeklyUnitLinkedStatement(world, 'UL-000123', '2026-02-30')).toThrow('real ISO calendar date');
    expect(() => buildWeeklyUnitLinkedStatement(world, 'UL-000123', '2026-10-12')).toThrow('future week');
    expect(() => processUnitLinkedInvestmentNavCycle(world, { valuationDate: '2026-02-30' })).toThrow('real ISO calendar date');
    expect(() => world.erp.injectNav(world, { fundId: 'FGLOBAL', valuationDate: '2026-02-30', grossAssets: '2000.00' })).toThrow('bad date');
  });

  it('rejects a queued instruction when legacy policy owner metadata is missing', () => {
    const world = buildWorld();
    world.unitLinked.openPolicy({
      policyId: 'UL-LEGACY', entityId: 'E-CONV', productId: 'PROD-UL-GLOBAL', currency: 'AED',
      commencement: '2026-09-29', sumAssured: money(250_000_00, 'AED'),
    }, [{ fundId: 'FGLOBAL' }]);
    const before = world.unitLinked.listInvestmentInstructions().length;
    expect(() => world.unitLinked.queueAdHocInvestment({
      policyId: 'UL-LEGACY', partyId: 'PTY-0001', channelCode: 'DIRECT-PORTAL',
      instructionAt: '2026-10-05T16:30:00+04:00', chargeBps: 200,
      legs: [{ fundId: 'FGLOBAL', amount: money(10_000n, 'AED') }],
    })).toThrow('no retained owner');
    expect(world.unitLinked.listInvestmentInstructions()).toHaveLength(before);
  });

  it('rejects an instruction for a different policy owner without storing it', () => {
    const world = buildWorld();
    const before = world.unitLinked.listInvestmentInstructions().length;
    expect(() => world.unitLinked.queueAdHocInvestment({
      policyId: 'UL-000123', partyId: 'PTY-0002', channelCode: 'DIRECT-PORTAL',
      instructionAt: '2026-10-05T16:30:00+04:00', chargeBps: 200,
      legs: [{ fundId: 'FGLOBAL', amount: money(10_000n, 'AED') }],
    })).toThrow('party does not match');
    expect(world.unitLinked.listInvestmentInstructions()).toHaveLength(before);
  });
});
