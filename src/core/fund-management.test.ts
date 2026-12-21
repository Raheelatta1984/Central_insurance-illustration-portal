import { describe, expect, it } from 'vitest';
import { FundManagementError, FundManagementRegistry } from './fund-management.js';
import { NavEngine, singlePriceFund } from './fund.js';
import { money } from './money.js';
import { sha256Hex } from './hash.js';
import { unitsFromDecimal } from './units.js';

const AT = '2026-10-05T12:00:00.000Z';

function fixture() {
  const nav = new NavEngine();
  nav.defineInstrument({ id: 'EMAAR', name: 'Emaar Properties', assetClass: 'equity', shariahScreened: true });
  nav.defineInstrument({ id: 'FAB', name: 'First Abu Dhabi Bank', assetClass: 'equity', shariahScreened: false });
  nav.recordMarketPrice({ instrumentId: 'EMAAR', asOf: '2026-10-05', price: 8.42, currency: 'AED' });
  nav.defineFund(singlePriceFund('TEST', 'Test Fund', 'AED', {
    composition: [{ instrumentId: 'EMAAR', weightBps: 10_000 }],
  }));
  nav.publishValuation({
    fundId: 'TEST', valuationDate: '2026-10-05', grossAssets: money(10_000_00, 'AED'),
    liabilities: money(100_00, 'AED'), unitsInIssue: unitsFromDecimal('1000'), source: 'opening-file',
    publishedAt: AT,
  });
  const registry = new FundManagementRegistry(nav, undefined, {}, () => AT);
  return { nav, registry };
}

describe('FundManagementRegistry', () => {
  it('validates setup before creating a fund and keeps composition weights exact', () => {
    const { registry, nav } = fixture();
    expect(() => registry.createFund({
      id: 'BAD', name: 'Bad fund', composition: [{ instrumentId: 'EMAAR', weightBps: 9_999 }],
    })).toThrow(/10,000 bps/);
    expect(nav.listFunds().some((fund) => fund.id === 'BAD')).toBe(false);

    const created = registry.createFund({
      id: 'NEW-FUND', name: 'New Fund', currency: 'AED', fmcBpsAnnual: 125,
      composition: [{ instrumentId: 'EMAAR', weightBps: 10_000 }],
      openingValuation: {
        valuationDate: '2026-10-06', grossAssets: '10,000.00', liabilities: '100.00',
        unitsInIssue: '1000', source: 'opening-file',
      },
    }, { at: AT, by: 'test-operator' });
    expect(created.id).toBe('NEW-FUND');
    expect(nav.valuationHistory('NEW-FUND')).toHaveLength(1);
    expect(registry.snapshot('2026-10-06').audit.map((entry) => entry.action)).toEqual([
      'valuation-published', 'fund-created',
    ]);
    expect(() => registry.createFund({
      id: 'NEW-FUND', name: 'Duplicate', composition: [{ instrumentId: 'EMAAR', weightBps: 10_000 }],
    })).toThrow(/already exists/);
  });

  it('enforces Shariah composition and terminal lifecycle rules', () => {
    const { registry } = fixture();
    expect(() => registry.createFund({
      id: 'SCREENED', name: 'Screened', shariahScreened: true,
      composition: [{ instrumentId: 'FAB', weightBps: 10_000 }],
    })).toThrow(/not Shariah-screened/);

    registry.setFundStatus('TEST', 'suspended', { at: AT, by: 'test-operator', reason: 'custodian review' });
    expect(() => registry.publishValuation({
      fundId: 'TEST', valuationDate: '2026-10-06', grossAssets: '11,000.00',
      unitsInIssue: '1000', source: 'next-file',
    })).toThrow(/suspended/);
    registry.setFundStatus('TEST', 'closed', { at: AT, by: 'test-operator' });
    expect(() => registry.setFundStatus('TEST', 'active')).toThrow(/cannot be reopened/);
    expect(registry.snapshot('2026-10-06').funds[0]?.status).toBe('closed');
  });

  it('publishes revisions without erasing history and reports the requested performance period', () => {
    const { registry } = fixture();
    registry.publishValuation({
      fundId: 'TEST', valuationDate: '2026-10-06', grossAssets: '11,000.00', liabilities: '100.00',
      unitsInIssue: '1000', source: 'next-file',
    }, { at: AT, by: 'test-operator' });
    registry.publishValuation({
      fundId: 'TEST', valuationDate: '2026-10-06', grossAssets: '11,100.00', liabilities: '100.00',
      unitsInIssue: '1000', source: 'corrected-file', revisionOf: 'next-file',
    }, { at: AT, by: 'test-operator' });

    expect(registry.snapshot('2026-10-06').funds[0]?.valuationHistory).toHaveLength(3);
    const performance = registry.performance('TEST', '2026-10-05', '2026-10-06', '2026-10-06');
    expect(performance.fromDate).toBe('2026-10-05');
    expect(performance.toDate).toBe('2026-10-06');
    expect(performance.series).toHaveLength(2);
    expect(performance.toPrice).not.toBe(performance.fromPrice);

    const history = registry.report({ kind: 'nav-history', fundId: 'TEST', from: '2026-10-06', to: '2026-10-06', asOf: '2026-10-06', format: 'json' });
    expect(history.rows).toBe(2);
    expect(JSON.parse(history.content).funds[0].history).toHaveLength(2);
    expect(history.fingerprint).toBe(sha256Hex(history.content));
    const reconciliation = registry.report({ kind: 'reconciliation', fundId: 'TEST', from: '2026-10-06', to: '2026-10-06', asOf: '2026-10-06' });
    expect(reconciliation.rows).toBe(2);
    expect(reconciliation.content).toContain('2026-10-06');
    expect(reconciliation.content).not.toContain('2026-10-05,');
    const reconciliationJson = registry.report({ kind: 'reconciliation', fundId: 'TEST', from: '2026-10-06', to: '2026-10-06', asOf: '2026-10-06', format: 'json' });
    const reconciliationRows = JSON.parse(reconciliationJson.content).funds as Array<{ result: { nav: string } }>;
    expect(reconciliationRows).toHaveLength(2);
    expect(new Set(reconciliationRows.map((row) => row.result.nav)).size).toBe(2);
  });

  it('looks through units to instruments and refuses invalid report periods', () => {
    const { registry } = fixture();
    const rows = registry.lookThrough('TEST', '100', '2026-10-05');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ instrumentId: 'EMAAR', weightBps: 10_000, marketAsOf: '2026-10-05' });
    expect(() => registry.report({ kind: 'performance', asOf: '2026-10-05', from: '2026-10-06', to: '2026-10-05' })).toThrow(/from must not be after to/);
    expect(() => registry.report({ kind: 'dashboard', asOf: '2026-10-05', to: '2026-10-06' })).toThrow(/to must not be after asOf/);
  });

  it('does not rewrite economic terms after valuation history exists', () => {
    const { registry } = fixture();
    expect(() => registry.updateFund({ id: 'TEST', composition: [{ instrumentId: 'FAB', weightBps: 10_000 }] })).toThrow(/immutable/);
    expect(() => registry.updateFund({ id: 'TEST', currency: 'USD' })).toThrow(/immutable/);
    expect(() => registry.updateFund({ id: 'TEST', fmcBpsAnnual: 200 })).toThrow(/immutable/);
    expect(registry.updateFund({ id: 'TEST', name: 'Renamed Test Fund', benchmark: 'MSCI World' }).name).toBe('Renamed Test Fund');
  });

  it('uses the supplied action clock and records a useful audit trail', () => {
    const { registry } = fixture();
    registry.recordMarketPrice({ instrumentId: 'EMAAR', asOf: '2026-10-06', price: 8.5, currency: 'AED' }, { at: AT, by: 'price-desk' });
    const audit = registry.snapshot('2026-10-06').audit;
    expect(audit[0]).toMatchObject({ at: AT, by: 'price-desk', action: 'market-price-recorded', subjectId: 'EMAAR' });
    expect(() => registry.setFundStatus('TEST', 'not-a-status' as never)).toThrow(FundManagementError);
  });
});
