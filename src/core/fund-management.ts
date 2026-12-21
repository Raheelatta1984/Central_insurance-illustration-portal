/**
 * Fund Management is the operator-facing boundary around the NAV engine.
 *
 * NavEngine remains the source of truth for dealing calendars, prices and valuations. This module
 * adds the controls a fund administrator needs around it: validated setup, lifecycle state, an
 * append-only action trail, performance/look-through/reconciliation reports and fingerprinted
 * exports. It deliberately does not execute customer instructions or charge configuration.
 */
import { toCsv } from './csv.js';
import {
  type BusinessCalendar,
  type FundDef,
  type Instrument,
  type MarketPrice,
  NavEngine,
  type Valuation,
  isBusinessDay,
  valueOfUnits,
} from './fund.js';
import { type Money, formatAmount, money, parseAmount, scaleOf, sub } from './money.js';
import { type Price, priceToDecimal, unitsFromDecimal, unitsToDecimal } from './units.js';
import { sha256Hex } from './hash.js';
import type { InvestmentInstruction, UnitLinkedEngine } from './unitlinked.js';

export const FUND_MANAGEMENT_STATUSES = ['active', 'suspended', 'closed'] as const;
export type FundManagementStatus = (typeof FUND_MANAGEMENT_STATUSES)[number];

export const FUND_REPORT_KINDS = [
  'dashboard', 'nav-history', 'performance', 'composition', 'reconciliation', 'instruments', 'audit',
] as const;
export type FundReportKind = (typeof FUND_REPORT_KINDS)[number];

export class FundManagementError extends Error {}

export interface FundCompositionInput {
  readonly instrumentId: string;
  readonly weightBps: number;
}

export interface FundSetupInput {
  readonly id: string;
  readonly name: string;
  readonly currency?: string;
  readonly pricingBasis?: 'single' | 'bid-offer';
  readonly cutoff?: string;
  readonly utcOffsetMinutes?: number;
  readonly weekend?: readonly number[];
  readonly holidays?: readonly string[];
  readonly fmcBpsAnnual?: number;
  readonly benchmark?: string;
  readonly shariahScreened?: boolean;
  readonly composition: readonly FundCompositionInput[];
  readonly openingValuation?: OpeningValuationInput;
}

export type FundUpdateInput = Partial<Omit<FundSetupInput, 'id' | 'openingValuation'>> & { readonly id: string };

export interface OpeningValuationInput {
  readonly valuationDate: string;
  readonly grossAssets: string | Money;
  readonly liabilities?: string | Money;
  readonly unitsInIssue: string | bigint;
  readonly source: string;
}

export interface PublishValuationInput extends OpeningValuationInput {
  readonly fundId: string;
  /** The source reference of the valuation being corrected. Required when the date already has a NAV. */
  readonly revisionOf?: string;
  readonly publishedAt?: string;
}

export interface MarketPriceInput {
  readonly instrumentId: string;
  readonly asOf: string;
  readonly price: number;
  readonly currency: string;
}

export interface InstrumentInput {
  readonly id: string;
  readonly name: string;
  readonly assetClass?: string;
  readonly isin?: string;
  readonly shariahScreened?: boolean;
}

export interface FundManagementAuditEntry {
  readonly id: string;
  readonly at: string;
  readonly by: string;
  readonly action: string;
  readonly subjectId: string;
  readonly detail: string;
}

export interface FundManagementHooks {
  readonly onFundCreated?: (fund: FundDef) => void;
  readonly onFundUpdated?: (fund: FundDef) => void;
}

export interface FundReportInput {
  readonly kind: FundReportKind;
  readonly format?: 'csv' | 'json';
  readonly fundId?: string;
  readonly from?: string;
  readonly to?: string;
  readonly asOf: string;
}

function identifier(value: string, label: string): string {
  const normalised = (value ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,79}$/.test(normalised)) {
    throw new FundManagementError(`${label} must be an uppercase identifier`);
  }
  return normalised;
}

function isoDate(value: string, label: string): string {
  const date = (value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new FundManagementError(`${label} must be an ISO calendar date`);
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new FundManagementError(`${label} must be a real ISO calendar date`);
  }
  return date;
}

function timestamp(value: string, label: string): string {
  if (!value?.trim() || Number.isNaN(Date.parse(value))) throw new FundManagementError(`${label} must be a valid timestamp`);
  return value;
}

function currency(value: string): string {
  const normalised = (value ?? '').trim().toUpperCase();
  try { scaleOf(normalised); } catch { throw new FundManagementError(`unknown currency ${normalised}`); }
  return normalised;
}

function cutoff(value: string): string {
  const normalised = (value ?? '').trim();
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(normalised)) throw new FundManagementError('dealing cut-off must use HH:MM');
  return normalised;
}

function whole(value: number, label: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new FundManagementError(`${label} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function calendar(value: { weekend?: readonly number[]; holidays?: readonly string[] } = {}): BusinessCalendar {
  const weekend = value.weekend ?? [0, 6];
  if (!Array.isArray(weekend) || weekend.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
    || new Set(weekend).size !== weekend.length) {
    throw new FundManagementError('weekend must contain unique weekday numbers from 0 (Sunday) to 6 (Saturday)');
  }
  const holidays = value.holidays ?? [];
  if (!Array.isArray(holidays)) throw new FundManagementError('holidays must be an array of ISO dates');
  return {
    weekend: [...weekend],
    holidays: [...new Set(holidays.map((day) => isoDate(day, 'holiday')))].sort(),
  };
}

function moneyValue(value: string | Money, fundCurrency: string, label: string): Money {
  const parsed = typeof value === 'string' ? parseAmount(value, fundCurrency) : value;
  if (parsed.currency !== fundCurrency) throw new FundManagementError(`${label} must use ${fundCurrency}`);
  if (parsed.minor < 0n) throw new FundManagementError(`${label} cannot be negative`);
  return parsed;
}

function unitsValue(value: string | bigint): bigint {
  const units = typeof value === 'string' ? unitsFromDecimal(value) : value;
  if (units <= 0n) throw new FundManagementError('units in issue must be greater than zero');
  return units;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

/** Basis points are retained as integers; only the final operator label is decimal text. */
function changeBps(from: Price, to: Price): bigint | null {
  if (from.micro === 0n) return null;
  return ((to.micro - from.micro) * 10_000n) / from.micro;
}

function pctLabel(bps: bigint | null): string {
  if (bps === null) return '—';
  const negative = bps < 0n;
  const absolute = negative ? -bps : bps;
  const whole = absolute / 100n;
  const fraction = (absolute % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}%`;
}

function valuationView(v: Valuation) {
  return {
    fundId: v.fundId,
    valuationDate: v.valuationDate,
    grossAssets: formatAmount(v.grossAssets),
    liabilities: formatAmount(v.liabilities),
    netAssetValue: formatAmount(v.netAssetValue),
    unitsInIssue: unitsToDecimal(v.unitsInIssue),
    pricePerUnit: priceToDecimal(v.pricePerUnit),
    residual: formatAmount(v.residual),
    source: v.source,
    publishedAt: v.publishedAt,
    ...(v.revisionOf ? { revisionOf: v.revisionOf } : {}),
  };
}

function instructionView(instruction: InvestmentInstruction) {
  return {
    id: instruction.id,
    policyId: instruction.policyId,
    partyId: instruction.partyId,
    status: instruction.status,
    instructionAt: instruction.instructionAt,
    grossAmount: formatAmount(instruction.grossAmount),
    legs: instruction.legs.map((leg) => ({
      legId: leg.legId,
      fundId: leg.fundId,
      status: leg.status,
      grossAmount: formatAmount(leg.grossAmount),
      valuationDate: leg.dealingPoint.valuationDate,
    })),
  };
}

export class FundManagementRegistry {
  private readonly statuses = new Map<string, FundManagementStatus>();
  private readonly audit: FundManagementAuditEntry[] = [];
  private auditSeq = 0;

  constructor(
    private readonly nav: NavEngine,
    private readonly unitLinked?: UnitLinkedEngine,
    private readonly hooks: FundManagementHooks = {},
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {
    for (const fund of nav.listFunds()) this.statuses.set(fund.id, 'active');
  }

  private statusOf(fundId: string): FundManagementStatus {
    return this.statuses.get(fundId) ?? 'active';
  }

  private record(action: string, subjectId: string, detail: string, at?: string, by?: string): FundManagementAuditEntry {
    const entry: FundManagementAuditEntry = {
      id: `FM-${String(++this.auditSeq).padStart(6, '0')}`,
      at: at ?? timestamp(this.clock(), 'action timestamp'),
      by: by?.trim() || 'fund-management',
      action,
      subjectId,
      detail,
    };
    this.audit.push(entry);
    return { ...entry };
  }

  private composition(rows: readonly FundCompositionInput[], shariahScreened: boolean) {
    if (!Array.isArray(rows) || rows.length === 0) throw new FundManagementError('fund composition must contain at least one instrument');
    const seen = new Set<string>();
    let total = 0;
    const composition = rows.map((row) => {
      const instrumentId = identifier(row.instrumentId, 'instrumentId');
      if (seen.has(instrumentId)) throw new FundManagementError(`duplicate fund instrument ${instrumentId}`);
      seen.add(instrumentId);
      const weightBps = whole(row.weightBps, `weight for ${instrumentId}`, 0, 10_000);
      total += weightBps;
      let instrument: Instrument;
      try { instrument = this.nav.instrument(instrumentId); } catch { throw new FundManagementError(`unknown fund instrument ${instrumentId}`); }
      if (shariahScreened && !instrument.shariahScreened) {
        throw new FundManagementError(`${instrumentId} is not Shariah-screened and cannot be held by a screened fund`);
      }
      return { instrumentId, weightBps };
    });
    if (total !== 10_000) throw new FundManagementError(`composition weights must total 10,000 bps (currently ${total})`);
    return composition;
  }

  private definition(input: FundSetupInput | FundUpdateInput, current?: FundDef): FundDef {
    const id = current?.id ?? identifier(input.id, 'fund id');
    const name = input.name?.trim() || current?.name;
    if (!name) throw new FundManagementError('fund name is required');
    const fundCurrency = currency(input.currency ?? current?.currency ?? 'AED');
    const pricingBasis = input.pricingBasis ?? current?.pricingBasis ?? 'single';
    if (pricingBasis !== 'single' && pricingBasis !== 'bid-offer') throw new FundManagementError('pricing basis must be single or bid-offer');
    const shariahScreened = input.shariahScreened ?? current?.shariahScreened ?? false;
    const composition = this.composition(input.composition ?? current?.composition ?? [], shariahScreened);
    return {
      id,
      name,
      currency: fundCurrency,
      pricingBasis,
      dealingRule: {
        cutoff: cutoff(input.cutoff ?? current?.dealingRule.cutoff ?? '15:00'),
        utcOffsetMinutes: whole(input.utcOffsetMinutes ?? current?.dealingRule.utcOffsetMinutes ?? 240, 'UTC offset', -840, 840),
        afterCutoff: 'next-business-day',
      },
      calendar: calendar({
        weekend: input.weekend ?? current?.calendar.weekend,
        holidays: input.holidays ?? current?.calendar.holidays,
      }),
      fmcBpsAnnual: whole(input.fmcBpsAnnual ?? current?.fmcBpsAnnual ?? 125, 'annual FMC', 0, 10_000),
      ...( (input.benchmark ?? current?.benchmark)?.trim() ? { benchmark: (input.benchmark ?? current?.benchmark)!.trim() } : {}),
      shariahScreened,
      composition,
    };
  }

  private prepareOpening(fund: FundDef, input: OpeningValuationInput) {
    const valuationDate = isoDate(input.valuationDate, 'valuationDate');
    if (!isBusinessDay(valuationDate, fund.calendar)) throw new FundManagementError(`valuation date ${valuationDate} is not a dealing day for ${fund.id}`);
    const grossAssets = moneyValue(input.grossAssets, fund.currency, 'gross assets');
    const liabilities = input.liabilities === undefined ? money(0n, fund.currency) : moneyValue(input.liabilities, fund.currency, 'liabilities');
    const unitsInIssue = unitsValue(input.unitsInIssue);
    if (sub(grossAssets, liabilities).minor <= 0n) throw new FundManagementError('net asset value must be greater than zero');
    if (!input.source?.trim()) throw new FundManagementError('valuation source is required');
    return { valuationDate, grossAssets, liabilities, unitsInIssue, source: input.source.trim() };
  }

  createFund(input: FundSetupInput, context: { at?: string; by?: string } = {}): FundDef {
    const id = identifier(input.id, 'fund id');
    if (this.nav.listFunds().some((fund) => fund.id === id)) throw new FundManagementError(`fund ${id} already exists; fund ids are never reused`);
    const fund = this.definition(input);
    // Validate the opening valuation before mutating the engine, so a bad form cannot leave a
    // half-created fund behind.
    const opening = input.openingValuation ? this.prepareOpening(fund, input.openingValuation) : undefined;
    this.nav.defineFund(fund);
    this.statuses.set(fund.id, 'active');
    this.hooks.onFundCreated?.(fund);
    this.record('fund-created', fund.id, `${fund.name} · ${fund.currency} · ${fund.composition.length} instrument(s)`, context.at, context.by);
    if (opening) this.publishValuation({ fundId: fund.id, ...opening }, context);
    return fund;
  }

  updateFund(input: FundUpdateInput, context: { at?: string; by?: string } = {}): FundDef {
    const current = this.nav.fund(identifier(input.id, 'fund id'));
    if (this.statusOf(current.id) === 'closed') throw new FundManagementError(`fund ${current.id} is closed and cannot be edited`);
    const fund = this.definition(input, current);
    if (this.nav.valuationHistory(current.id).length > 0) {
      const economicTermsChanged = fund.currency !== current.currency
        || fund.pricingBasis !== current.pricingBasis
        || fund.fmcBpsAnnual !== current.fmcBpsAnnual
        || fund.shariahScreened !== current.shariahScreened
        || fund.dealingRule.cutoff !== current.dealingRule.cutoff
        || fund.dealingRule.utcOffsetMinutes !== current.dealingRule.utcOffsetMinutes
        || fund.dealingRule.afterCutoff !== current.dealingRule.afterCutoff
        || fund.calendar.weekend.join(',') !== current.calendar.weekend.join(',')
        || fund.calendar.holidays.join(',') !== current.calendar.holidays.join(',')
        || fund.composition.length !== current.composition.length
        || fund.composition.some((row, index) => row.instrumentId !== current.composition[index]?.instrumentId || row.weightBps !== current.composition[index]?.weightBps);
      if (economicTermsChanged) {
        throw new FundManagementError(`fund ${current.id} has valuation history; currency, pricing basis, annual FMC, dealing rule, calendar, Shariah screening and composition are immutable. Create a new fund instead of rewriting history`);
      }
    }
    this.nav.updateFund(fund);
    this.hooks.onFundUpdated?.(fund);
    this.record('fund-updated', fund.id, `${fund.name} · descriptive configuration updated without erasing NAV history`, context.at, context.by);
    return fund;
  }

  setFundStatus(fundId: string, status: FundManagementStatus, context: { at?: string; by?: string; reason?: string } = {}): FundManagementStatus {
    const fund = this.nav.fund(identifier(fundId, 'fund id'));
    if (!FUND_MANAGEMENT_STATUSES.includes(status)) throw new FundManagementError('unknown fund status');
    const previous = this.statusOf(fund.id);
    if (previous === 'closed' && status !== 'closed') throw new FundManagementError(`fund ${fund.id} is closed and cannot be reopened`);
    this.statuses.set(fund.id, status);
    this.record('fund-status-changed', fund.id, `status changed from ${previous} to ${status}${previous === status ? ' (unchanged)' : ''}${context.reason?.trim() ? ` · ${context.reason.trim()}` : ''}`, context.at, context.by);
    return status;
  }

  defineInstrument(input: InstrumentInput, context: { at?: string; by?: string } = {}): Instrument {
    const id = identifier(input.id, 'instrument id');
    if (this.nav.listInstruments().some((instrument) => instrument.id === id)) throw new FundManagementError(`instrument ${id} already exists`);
    const name = input.name?.trim();
    if (!name) throw new FundManagementError('instrument name is required');
    const instrument: Instrument = {
      id,
      name,
      assetClass: input.assetClass?.trim() || 'equity',
      ...(input.isin?.trim() ? { isin: input.isin.trim() } : {}),
      shariahScreened: Boolean(input.shariahScreened ?? false),
    };
    this.nav.defineInstrument(instrument);
    this.record('instrument-created', id, `${name} · ${instrument.assetClass}${instrument.isin ? ` · ${instrument.isin}` : ''}`, context.at, context.by);
    return instrument;
  }

  recordMarketPrice(input: MarketPriceInput, context: { at?: string; by?: string } = {}): MarketPrice {
    const instrumentId = identifier(input.instrumentId, 'instrumentId');
    this.nav.instrument(instrumentId);
    const asOf = isoDate(input.asOf, 'price date');
    const priceCurrency = currency(input.currency);
    if (!Number.isFinite(input.price) || input.price <= 0) throw new FundManagementError('market price must be a positive finite number');
    const price: MarketPrice = { instrumentId, asOf, price: input.price, currency: priceCurrency };
    this.nav.recordMarketPrice(price);
    this.record('market-price-recorded', instrumentId, `${asOf} · ${input.price} ${priceCurrency}`, context.at, context.by);
    return price;
  }

  publishValuation(input: PublishValuationInput, context: { at?: string; by?: string } = {}): Valuation {
    const fund = this.nav.fund(identifier(input.fundId, 'fund id'));
    const status = this.statusOf(fund.id);
    if (status !== 'active') throw new FundManagementError(`fund ${fund.id} is ${status}; only an active fund can publish a valuation`);
    const prepared = this.prepareOpening(fund, input);
    const history = this.nav.valuationHistory(fund.id).filter((valuation) => valuation.valuationDate === prepared.valuationDate);
    if (history.length > 0 && !input.revisionOf?.trim()) {
      throw new FundManagementError(`a valuation already exists for ${fund.id} on ${prepared.valuationDate}; supply revisionOf to correct it`);
    }
    if (input.revisionOf?.trim() && !history.some((valuation) => valuation.source === input.revisionOf?.trim())) {
      throw new FundManagementError('revisionOf must name the source of an existing valuation for this fund and date');
    }
    const publishedAt = timestamp(input.publishedAt ?? context.at ?? this.clock(), 'publishedAt');
    const valuation = this.nav.publishValuation({
      fundId: fund.id,
      ...prepared,
      ...(input.revisionOf?.trim() ? { revisionOf: input.revisionOf.trim() } : {}),
      publishedAt,
    });
    this.record('valuation-published', fund.id, `${prepared.valuationDate} · ${formatAmount(valuation.netAssetValue)} · ${priceToDecimal(valuation.pricePerUnit)} per unit${valuation.revisionOf ? ` · revision of ${valuation.revisionOf}` : ''}`, context.at, context.by);
    return valuation;
  }

  private history(fundId: string, asOf?: string): Valuation[] {
    return this.nav.valuationHistory(fundId)
      .filter((valuation) => !asOf || valuation.valuationDate <= asOf)
      .sort((a, b) => a.valuationDate.localeCompare(b.valuationDate) || a.publishedAt.localeCompare(b.publishedAt));
  }

  private latest(fundId: string, asOf?: string): Valuation | undefined {
    return this.history(fundId, asOf).at(-1);
  }

  /** Reconcile the exact valuation row, including an individual correction, rather than the latest row for its date. */
  private reconciliationView(v: Valuation) {
    const represented = valueOfUnits(v.unitsInIssue, v.pricePerUnit);
    const ok = sub(v.netAssetValue, v.residual).minor === represented.minor;
    return {
      ok,
      detail: ok
        ? `NAV ${v.netAssetValue.minor} = units ${unitsToDecimal(v.unitsInIssue)} x price + residual ${v.residual.minor}`
        : 'NAV does not reconcile to units x price + residual',
      nav: v.netAssetValue,
      represented,
      residual: v.residual,
      units: unitsToDecimal(v.unitsInIssue),
    };
  }

  private dailyHistory(fundId: string, asOf?: string): Valuation[] {
    const byDate = new Map<string, Valuation>();
    for (const valuation of this.history(fundId, asOf)) byDate.set(valuation.valuationDate, valuation);
    return [...byDate.values()].sort((a, b) => a.valuationDate.localeCompare(b.valuationDate));
  }

  private fundView(fund: FundDef, asOf: string) {
    const latest = this.latest(fund.id, asOf);
    const daily = this.dailyHistory(fund.id, asOf);
    const previous = daily.at(-2);
    const change = latest && previous ? changeBps(previous.pricePerUnit, latest.pricePerUnit) : null;
    let reconciliation: ReturnType<NavEngine['reconcile']> | null = null;
    if (latest) {
      try { reconciliation = this.reconciliationView(latest); } catch { reconciliation = null; }
    }
    const warnings = (() => {
      try { return this.nav.compositionWarnings(fund.id); }
      catch (error) { return [error instanceof Error ? error.message : String(error)]; }
    })();
    const staleDays = latest ? this.nav.stalenessDays(fund.id, asOf) : null;
    return {
      id: fund.id,
      name: fund.name,
      currency: fund.currency,
      status: this.statusOf(fund.id),
      pricingBasis: fund.pricingBasis,
      dealingRule: { ...fund.dealingRule },
      calendar: { weekend: [...fund.calendar.weekend], holidays: [...fund.calendar.holidays] },
      fmcBpsAnnual: fund.fmcBpsAnnual,
      benchmark: fund.benchmark ?? null,
      shariahScreened: fund.shariahScreened,
      composition: fund.composition.map((row) => ({
        ...row,
        instrumentName: this.nav.instrument(row.instrumentId).name,
        weightPct: (row.weightBps / 100).toFixed(2),
      })),
      warnings,
      latestValuation: latest ? valuationView(latest) : null,
      valuationHistory: this.history(fund.id, asOf).map(valuationView),
      performance: {
        fromDate: previous?.valuationDate ?? null,
        toDate: latest?.valuationDate ?? null,
        changeBps: change?.toString() ?? null,
        changePct: pctLabel(change),
      },
      reconciliation: reconciliation ? {
        ok: reconciliation.ok,
        detail: reconciliation.detail,
        nav: formatAmount(reconciliation.nav),
        represented: formatAmount(reconciliation.represented),
        residual: formatAmount(reconciliation.residual),
        units: reconciliation.units,
      } : null,
      staleDays: staleDays === null || !Number.isFinite(staleDays) ? null : staleDays,
    };
  }

  private pendingInstructions(): ReturnType<typeof instructionView>[] {
    return (this.unitLinked?.listInvestmentInstructions() ?? [])
      .filter((instruction) => instruction.status !== 'allocated')
      .map(instructionView);
  }

  private dashboard(funds: ReturnType<FundManagementRegistry['fundView']>[], asOf: string) {
    const byCurrency = new Map<string, { minor: bigint; fundCount: number }>();
    const shares: Array<{ fundId: string; fundName: string; currency: string; nav: string; shareBps: string; sharePct: string }> = [];
    for (const fund of funds) {
      const latest = fund.latestValuation;
      if (!latest) continue;
      const current = byCurrency.get(fund.currency) ?? { minor: 0n, fundCount: 0 };
      current.minor += this.nav.valuationOn(fund.id, latest.valuationDate).netAssetValue.minor;
      current.fundCount += 1;
      byCurrency.set(fund.currency, current);
    }
    for (const fund of funds) {
      if (!fund.latestValuation) continue;
      const total = byCurrency.get(fund.currency)?.minor ?? 0n;
      const nav = this.nav.valuationOn(fund.id, fund.latestValuation.valuationDate).netAssetValue.minor;
      const share = total > 0n ? (nav * 10_000n) / total : 0n;
      shares.push({
        fundId: fund.id,
        fundName: fund.name,
        currency: fund.currency,
        nav: fund.latestValuation.netAssetValue,
        shareBps: share.toString(),
        sharePct: pctLabel(share),
      });
    }
    const alerts: Array<{ severity: 'info' | 'warning' | 'error'; fundId?: string; message: string }> = [];
    for (const fund of funds) {
      if (fund.status !== 'active') alerts.push({ severity: 'info', fundId: fund.id, message: `${fund.name} is ${fund.status}` });
      if (!fund.latestValuation) alerts.push({ severity: 'warning', fundId: fund.id, message: `${fund.name} has no published valuation` });
      for (const warning of fund.warnings) alerts.push({ severity: 'warning', fundId: fund.id, message: warning });
      if (fund.reconciliation && !fund.reconciliation.ok) alerts.push({ severity: 'error', fundId: fund.id, message: `${fund.name} does not reconcile: ${fund.reconciliation.detail}` });
      if (fund.staleDays !== null && fund.staleDays > 7) alerts.push({ severity: 'warning', fundId: fund.id, message: `${fund.name} NAV is ${fund.staleDays} days old` });
    }
    const pending = this.pendingInstructions();
    if (pending.length > 0) alerts.push({ severity: 'info', message: `${pending.length} investment instruction(s) await a NAV cycle; Fund Management does not allocate them implicitly` });
    const instruments = this.nav.listInstruments();
    const valuationCount = funds.reduce((total, fund) => total + fund.valuationHistory.length, 0);
    return {
      asOf,
      fundCount: funds.length,
      instrumentCount: instruments.length,
      valuationCount,
      pendingInstructionCount: pending.length,
      navByCurrency: [...byCurrency.entries()].map(([currencyCode, total]) => ({
        currency: currencyCode,
        fundCount: total.fundCount,
        total: formatAmount(money(total.minor, currencyCode)),
      })),
      fundShares: shares,
      alerts,
      recentActivity: [...this.audit].reverse().slice(0, 12).map((entry) => ({ ...entry })),
    };
  }

  snapshot(asOf: string) {
    const date = isoDate(asOf, 'asOf');
    const funds = this.nav.listFunds().map((fund) => this.fundView(fund, date));
    const instruments = this.nav.listInstruments().map((instrument) => {
      const prices = this.nav.marketPricesList()
        .filter((price) => price.instrumentId === instrument.id && price.asOf <= date)
        .sort((a, b) => a.asOf.localeCompare(b.asOf));
      return { ...instrument, latestPrice: prices.at(-1) ?? null };
    });
    return {
      asOf: date,
      dashboard: this.dashboard(funds, date),
      funds,
      instruments,
      marketPrices: this.nav.marketPricesList()
        .filter((price) => price.asOf <= date)
        .map((price) => ({ ...price }))
        .sort((a, b) => a.instrumentId.localeCompare(b.instrumentId) || a.asOf.localeCompare(b.asOf)),
      pendingInstructions: this.pendingInstructions(),
      audit: [...this.audit].reverse().map((entry) => ({ ...entry })),
      limitations: 'In-memory Fund Management registry over the demo NAV engine. Valuation publication does not allocate customer instructions; NAV-cycle execution remains a separate controlled operation. This is not durable database or cross-process atomicity.',
    };
  }

  lookThrough(fundId: string, units: string | bigint, valuationDate: string) {
    const id = identifier(fundId, 'fund id');
    const date = isoDate(valuationDate, 'valuationDate');
    const quantity = unitsValue(units);
    return this.nav.lookThrough(id, quantity, date).map((row) => ({
      instrumentId: row.instrument.id,
      instrumentName: row.instrument.name,
      assetClass: row.instrument.assetClass,
      shariahScreened: row.instrument.shariahScreened,
      weightBps: row.weightBps,
      weightPct: (row.weightBps / 100).toFixed(2),
      value: formatAmount(row.value),
      marketPrice: row.marketPrice,
      marketAsOf: row.marketAsOf,
    }));
  }

  reconcile(fundId: string, valuationDate: string) {
    const id = identifier(fundId, 'fund id');
    const date = isoDate(valuationDate, 'valuationDate');
    const result = this.reconciliationView(this.nav.valuationOn(id, date));
    return {
      ok: result.ok,
      detail: result.detail,
      nav: formatAmount(result.nav),
      represented: formatAmount(result.represented),
      residual: formatAmount(result.residual),
      units: result.units,
    };
  }

  performance(fundId: string, from?: string, to?: string, asOf?: string) {
    const id = identifier(fundId, 'fund id');
    const fromDate = from ? isoDate(from, 'from') : undefined;
    const toDate = to ? isoDate(to, 'to') : undefined;
    const snapshotDate = asOf ? isoDate(asOf, 'asOf') : undefined;
    if (fromDate && toDate && fromDate > toDate) throw new FundManagementError('from must not be after to');
    if (snapshotDate && toDate && toDate > snapshotDate) throw new FundManagementError('to must not be after asOf');
    const history = this.dailyHistory(id, snapshotDate ?? toDate)
      .filter((valuation) => (!fromDate || valuation.valuationDate >= fromDate) && (!toDate || valuation.valuationDate <= toDate));
    const start = fromDate ? history.find((valuation) => valuation.valuationDate === fromDate) : history[0];
    const end = toDate ? history.find((valuation) => valuation.valuationDate === toDate) : history.at(-1);
    if (!start || !end) throw new FundManagementError(`no published valuation series for ${id} in the requested period`);
    const change = changeBps(start.pricePerUnit, end.pricePerUnit);
    return {
      fundId: id,
      fromDate: start.valuationDate,
      toDate: end.valuationDate,
      fromPrice: priceToDecimal(start.pricePerUnit),
      toPrice: priceToDecimal(end.pricePerUnit),
      changeBps: change?.toString() ?? null,
      changePct: pctLabel(change),
      series: history.map(valuationView),
    };
  }

  report(input: FundReportInput): { filename: string; content: string; rows: number; fingerprint: string; report: FundReportKind; format: 'csv' | 'json'; asOf: string } {
    const format = input.format ?? 'csv';
    if (format !== 'csv' && format !== 'json') throw new FundManagementError('report format must be csv or json');
    const asOf = isoDate(input.asOf, 'asOf');
    const from = input.from ? isoDate(input.from, 'from') : undefined;
    const to = input.to ? isoDate(input.to, 'to') : undefined;
    if (from && to && from > to) throw new FundManagementError('from must not be after to');
    if (to && to > asOf) throw new FundManagementError('to must not be after asOf');
    const inPeriod = (date: string) => (!from || date >= from) && (!to || date <= to);
    const snapshot = this.snapshot(asOf);
    const selectedFunds = input.fundId ? snapshot.funds.filter((fund) => fund.id === identifier(input.fundId!, 'fund id')) : snapshot.funds;
    if (input.fundId && selectedFunds.length === 0) throw new FundManagementError(`unknown fund ${input.fundId}`);
    const periodFunds = selectedFunds.map((fund) => ({
      ...fund,
      valuationHistory: fund.valuationHistory.filter((valuation) => inPeriod(valuation.valuationDate)),
    }));
    let header: string[];
    let rows: string[][];
    let jsonBody: unknown;
    switch (input.kind) {
      case 'dashboard':
        header = ['fund_id', 'fund_name', 'currency', 'status', 'nav_date', 'nav_per_unit', 'net_asset_value', 'units_in_issue', 'performance_pct', 'reconciled'];
        rows = selectedFunds.map((fund) => [fund.id, fund.name, fund.currency, fund.status, fund.latestValuation?.valuationDate ?? '', fund.latestValuation?.pricePerUnit ?? '', fund.latestValuation?.netAssetValue ?? '', fund.latestValuation?.unitsInIssue ?? '', fund.performance.changePct, fund.reconciliation?.ok ? 'yes' : 'no']);
        jsonBody = { report: input.kind, asOf, navByCurrency: snapshot.dashboard.navByCurrency, funds: selectedFunds };
        break;
      case 'nav-history':
        header = ['fund_id', 'valuation_date', 'gross_assets', 'liabilities', 'net_asset_value', 'units_in_issue', 'price_per_unit', 'residual', 'source', 'published_at', 'revision_of'];
        rows = periodFunds.flatMap((fund) => fund.valuationHistory.map((valuation) => [fund.id, valuation.valuationDate, valuation.grossAssets, valuation.liabilities, valuation.netAssetValue, valuation.unitsInIssue, valuation.pricePerUnit, valuation.residual, valuation.source, valuation.publishedAt, valuation.revisionOf ?? '']));
        jsonBody = { report: input.kind, asOf, from, to, funds: periodFunds.map((fund) => ({ fundId: fund.id, history: fund.valuationHistory })) };
        break;
      case 'performance': {
        const performance = selectedFunds.map((fund) => ({ fund, result: this.performance(fund.id, from, to, asOf) }));
        header = ['fund_id', 'fund_name', 'from_date', 'to_date', 'from_price', 'to_price', 'change_bps', 'change_pct'];
        rows = performance.map(({ fund, result }) => [fund.id, fund.name, result.fromDate, result.toDate, result.fromPrice, result.toPrice, result.changeBps ?? '', result.changePct]);
        jsonBody = { report: input.kind, asOf, from, to, funds: performance.map(({ fund, result }) => ({ fundId: fund.id, performance: result })) };
        break;
      }
      case 'composition':
        header = ['fund_id', 'fund_name', 'instrument_id', 'instrument_name', 'weight_bps', 'weight_pct', 'shariah_screened'];
        rows = selectedFunds.flatMap((fund) => fund.composition.map((row) => [fund.id, fund.name, row.instrumentId, row.instrumentName, String(row.weightBps), row.weightPct, String(this.nav.instrument(row.instrumentId).shariahScreened)]));
        jsonBody = { report: input.kind, asOf, funds: selectedFunds.map((fund) => ({ fundId: fund.id, composition: fund.composition })) };
        break;
      case 'reconciliation': {
        const reconciliation = selectedFunds.flatMap((fund) => this.history(fund.id, asOf)
          .filter((valuation) => inPeriod(valuation.valuationDate))
          .map((valuation) => {
            const result = this.reconciliationView(valuation);
            return {
              fundId: fund.id,
              valuationDate: valuation.valuationDate,
              result: { ...result, nav: formatAmount(result.nav), represented: formatAmount(result.represented), residual: formatAmount(result.residual) },
            };
          }));
        header = ['fund_id', 'valuation_date', 'ok', 'nav', 'represented', 'residual', 'units', 'detail'];
        rows = reconciliation.map((row) => [row.fundId, row.valuationDate, String(row.result.ok), row.result.nav, row.result.represented, row.result.residual, row.result.units, row.result.detail]);
        jsonBody = { report: input.kind, asOf, from, to, funds: reconciliation };
        break;
      }
      case 'instruments': {
        const marketPrices = snapshot.marketPrices.filter((price) => inPeriod(price.asOf));
        const instruments = snapshot.instruments.map((instrument) => ({
          ...instrument,
          latestPrice: marketPrices.filter((price) => price.instrumentId === instrument.id).at(-1) ?? null,
        }));
        header = ['instrument_id', 'instrument_name', 'asset_class', 'isin', 'shariah_screened', 'latest_price_date', 'latest_price', 'currency'];
        rows = instruments.map((instrument) => [instrument.id, instrument.name, instrument.assetClass, instrument.isin ?? '', String(instrument.shariahScreened), instrument.latestPrice?.asOf ?? '', instrument.latestPrice ? String(instrument.latestPrice.price) : '', instrument.latestPrice?.currency ?? '']);
        jsonBody = { report: input.kind, asOf, from, to, instruments, marketPrices };
        break;
      }
      case 'audit': {
        const audit = snapshot.audit.filter((entry) => inPeriod(entry.at.slice(0, 10)));
        header = ['audit_id', 'at', 'by', 'action', 'subject_id', 'detail'];
        rows = audit.map((entry) => [entry.id, entry.at, entry.by, entry.action, entry.subjectId, entry.detail]);
        jsonBody = { report: input.kind, asOf, from, to, audit };
        break;
      }
      default:
        throw new FundManagementError(`unknown report kind ${String(input.kind)}`);
    }
    const content = format === 'json'
      ? `${JSON.stringify(jsonBody, jsonReplacer, 2)}\n`
      : toCsv(header, rows);
    return {
      filename: `fund-management-${input.kind}-${asOf}.${format}`,
      content,
      rows: rows.length,
      fingerprint: sha256Hex(content),
      report: input.kind,
      format,
      asOf,
    };
  }
}
