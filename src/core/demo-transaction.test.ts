/**
 * The demo financial boundary is copy-on-failure, not durable storage. These tests prove that a
 * failed simulated command leaves policy, unit, receipt, journal and round-up state untouched, so a
 * retry cannot inherit a half-applied demo mutation. They do not claim provider or crash safety.
 */
import { describe, expect, it } from 'vitest';
import { buildWorld } from './demo.js';
import { withDemoFinancialTransaction } from './demo-transaction.js';
import { toJson } from './persistence.js';
import { money } from './money.js';

describe('demo financial transaction boundary', () => {
  it('restores every captured store when a simulated financial command fails late', async () => {
    const w = buildWorld();
    const before = toJson({
      policies: [...w.erp.snapshot(w).policies],
      journals: w.ledger.allJournals(),
      txns: w.unitLinked.transactions('UL-000123'),
      roundUp: w.roundUp.snapshot(w),
    });
    await expect(withDemoFinancialTransaction(w, () => {
      w.erp.receivePremium(w, { policyId: 'UL-000123', amount: '100.00', at: '2026-10-05T10:00:00+04:00', by: 'test' });
      throw new Error('simulated late failure');
    })).rejects.toThrow('simulated late failure');
    const after = toJson({
      policies: [...w.erp.snapshot(w).policies],
      journals: w.ledger.allJournals(),
      txns: w.unitLinked.transactions('UL-000123'),
      roundUp: w.roundUp.snapshot(w),
    });
    expect(after).toBe(before);
  });
  it('restores queued instructions, charge versions and NAV history after a late failure', async () => {
    const w = buildWorld();
    const before = {
      instructions: w.unitLinked.listInvestmentInstructions(),
      rules: w.unitLinked.listAdHocChargeRules(),
      nav: structuredClone(w.nav.valuationHistory('FGLOBAL')),
      transactions: w.unitLinked.transactions('UL-000123'),
      receipts: w.erp.snapshot(w).receipts,
    };
    await expect(withDemoFinancialTransaction(w, () => {
      w.unitLinked.configureAdHocCharge({
        productId: 'PROD-UL-GLOBAL', channelCode: 'DIRECT-PORTAL', chargeBps: 300,
        effectiveFrom: '2026-10-06', at: '2026-10-05T12:00:00+04:00', by: 'test-manager',
      });
      w.unitLinked.queueAdHocInvestment({
        policyId: 'UL-000123', partyId: 'PTY-0001', channelCode: 'DIRECT-PORTAL',
        instructionAt: '2026-10-05T16:30:00+04:00', chargeBps: 200,
        legs: [{ fundId: 'FGLOBAL', amount: money(10_000n, 'AED') }],
      });
      w.erp.injectNav(w, { fundId: 'FGLOBAL', valuationDate: '2026-10-06', grossAssets: '2000.00' });
      throw new Error('simulated NAV-cycle failure');
    })).rejects.toThrow('simulated NAV-cycle failure');
    expect(w.unitLinked.listInvestmentInstructions()).toEqual(before.instructions);
    expect(w.unitLinked.listAdHocChargeRules()).toEqual(before.rules);
    expect(w.nav.valuationHistory('FGLOBAL')).toEqual(before.nav);
    expect(w.unitLinked.transactions('UL-000123')).toEqual(before.transactions);
    expect(w.erp.snapshot(w).receipts).toEqual(before.receipts);
  });

  it('keeps a successful simulated command and does not roll it back', async () => {
    const w = buildWorld();
    const before = w.unitLinked.transactions('UL-000123').length;
    await withDemoFinancialTransaction(w, () => {
      w.erp.receivePremium(w, { policyId: 'UL-000123', amount: '100.00', at: '2026-10-05T10:00:00+04:00', by: 'test' });
    });
    expect(w.unitLinked.transactions('UL-000123').length).toBeGreaterThan(before);
  });
});
