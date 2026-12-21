/**
 * The unit-linked engine — the heart of the platform.
 *
 * Every money movement resolves an instruction to a dealing point, prices it, moves units, and
 * posts a balanced journal. Nothing is hidden: a policy's value can be reproduced line by line
 * from its transaction log, which is what makes the customer-facing transparency honest.
 */
import { Ledger, posting } from './ledger.js';
import { Chart } from './chart.js';
import { Money, add, applyBps, compare, money, multiply, sub, zero, formatAmount } from './money.js';
import { Price, UNITS_SCALE, unitsForAmount, unitsToRealise, unitsToDecimal, priceToDecimal, valueOfUnits } from './units.js';
import { DealingPoint, NavEngine, resolveDealingPoint } from './fund.js';

export type UnitTxnType =
  | 'allocation' | 'topup' | 'charge' | 'switch-out' | 'switch-in'
  | 'withdrawal' | 'surrender' | 'rebalance-out' | 'rebalance-in' | 'correction';

export interface ChargeLine { readonly code: string; readonly amount: Money; readonly basis: string }

export interface UnitTransaction {
  readonly id: string;
  readonly policyId: string;
  readonly type: UnitTxnType;
  readonly fundId: string;
  readonly units: bigint;              // signed: positive allocates, negative cancels
  readonly pricePerUnit: Price;
  readonly value: Money;               // units x price at the time
  readonly charges: readonly ChargeLine[];
  readonly instructionAt: string;
  readonly dealingPoint: DealingPoint;
  readonly journalIds: readonly string[];
  /** The single instruction id a multi-leg transaction (for example a switch) belongs to. */
  readonly instructionId?: string;
  /** Investment inflow origin when the movement creates units from customer money. */
  readonly channel?: 'scheduled-premium' | 'ad-hoc-topup' | 'debit-card-roundup';
  /** Gross cash received before entry charge deduction, when applicable. */
  readonly grossAmount?: Money;
  /** The exact filed rule version that priced an ad-hoc investment, when one was resolved. */
  readonly chargeRule?: AdHocChargeRuleReference;
  /** The explicit distribution channel, never inferred from the policy number or a legacy record. */
  readonly channelCode?: string;
  /** When a queued instruction was actually allocated, distinct from its original instruction time. */
  readonly allocatedAt?: string;
  readonly note: string;
}

export interface ChargeSchedule {
  readonly allocationChargeBps: number;
  readonly topupChargeBps: number;
  readonly switchingFeeBps: number;
  readonly partialWithdrawalFeeBps: number;
  readonly surrenderChargeBpsByYear: readonly number[];
  readonly coiPerMilleMonthly: number;
  readonly adminFeeMonthlyMinor: number;
}

export const DEFAULT_CHARGES: ChargeSchedule = {
  allocationChargeBps: 500,
  topupChargeBps: 200,
  switchingFeeBps: 100,
  partialWithdrawalFeeBps: 250,
  surrenderChargeBpsByYear: [1500, 1200, 900, 600, 300, 0],
  coiPerMilleMonthly: 0.9,
  adminFeeMonthlyMinor: 2500,   // 25.00 in a 2-dp currency
};

/** A current, versioned charge rule. Historical versions remain on the engine's audit trail. */
export interface AdHocChargeRule {
  readonly id: string;
  readonly productId: string;
  readonly channelCode: string;
  readonly chargeBps: number;
  readonly enabled: boolean;
  /** Inclusive calendar dates in the policy's operating timezone. */
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly version: number;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

/** Immutable reference copied onto a unit transaction so its charge can be reproduced later. */
export interface AdHocChargeRuleReference {
  readonly ruleId: string;
  readonly version: number;
  readonly productId: string;
  readonly channelCode: string;
}

export interface AdHocChargeAudit {
  readonly at: string;
  readonly by: string;
  readonly action: 'created' | 'updated';
  readonly ruleId: string;
  readonly version: number;
  readonly productId: string;
  readonly channelCode: string;
  readonly chargeBps: number;
}

export type InvestmentInstructionStatus = 'pending-next-nav' | 'partially-allocated' | 'allocated';

/** One customer-selected fund leg. It remains pending until its exact dealing NAV exists. */
export interface InvestmentInstructionLeg {
  readonly legId: string;
  readonly fundId: string;
  readonly grossAmount: Money;
  readonly chargeBps: number;
  readonly charge: Money;
  readonly netAmount: Money;
  readonly dealingPoint: DealingPoint;
  readonly chargeRule?: AdHocChargeRuleReference;
  status: 'pending-next-nav' | 'allocated';
  transactionId: string | null;
  /** Set only after the corresponding ERP receipt has been linked successfully. */
  receiptId: string | null;
}

/**
 * A durable-in-this-demo instruction, not an allocation. The party id is copied from the policy at
 * capture time so the instruction can be traced by both customer and policy without trusting a
 * request-body identity later.
 */
export interface InvestmentInstruction {
  readonly id: string;
  readonly policyId: string;
  readonly partyId: string;
  readonly productId: string;
  readonly channelCode?: string;
  readonly instructionAt: string;
  readonly createdAt: string;
  readonly by: string;
  readonly paymentMethod: string;
  readonly note: string;
  readonly grossAmount: Money;
  readonly chargeBps: number;
  readonly chargeRule?: AdHocChargeRuleReference;
  readonly legs: InvestmentInstructionLeg[];
  status: InvestmentInstructionStatus;
  readonly transactionIds: string[];
  readonly receiptIds: string[];
}

export interface PolicyMeta {
  readonly policyId: string;
  /** Customer identifier used to bind instructions to the policy owner. */
  readonly partyId?: string;
  readonly entityId: string;
  readonly productId: string;
  readonly currency: string;
  readonly commencement: string;
  readonly sumAssured: Money;
  readonly autoRebalanceMonths?: number;
  readonly targetWeights?: ReadonlyArray<{ fundId: string; weightBps: number }>;
}

interface FundHolding { units: bigint; lockInUntil?: string }

export class UnitLinkedError extends Error {}

function ruleIdentifier(value: string, label: string): string {
  const normalized = (value ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,79}$/.test(normalized)) {
    throw new UnitLinkedError(`${label} must be an uppercase identifier`);
  }
  return normalized;
}

function ruleDate(value: string, label: string): string {
  const date = (value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new UnitLinkedError(`${label} must be an ISO calendar date`);
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new UnitLinkedError(`${label} must be a real ISO calendar date`);
  }
  return date;
}


export class UnitLinkedEngine {
  private readonly holdings = new Map<string, Map<string, FundHolding>>();
  private readonly txns: UnitTransaction[] = [];
  private readonly meta = new Map<string, PolicyMeta>();
  private readonly adHocRules = new Map<string, AdHocChargeRule>();
  private readonly adHocRuleVersions = new Map<string, AdHocChargeRule[]>();
  private readonly adHocChargeTrail: AdHocChargeAudit[] = [];
  private adHocChargeSeq = 0;
  private readonly investmentInstructions = new Map<string, InvestmentInstruction>();
  private seq = 0;

  constructor(
    private readonly nav: NavEngine,
    private readonly ledger: Ledger,
    private readonly chart: Chart,
    private charges: ChargeSchedule = DEFAULT_CHARGES,
  ) {}

  /** Ids are prefixed with the module so two engines can share one ledger without collision. */
  private nextId(prefix: string): string { return `UL-${prefix}-${String(++this.seq).padStart(6, '0')}`; }

  chargeSchedule(): ChargeSchedule { return { ...this.charges, surrenderChargeBpsByYear: [...this.charges.surrenderChargeBpsByYear] }; }

  updateCharges(patch: Partial<ChargeSchedule>): ChargeSchedule {
    this.charges = { ...this.charges, ...patch };
    return this.chargeSchedule();
  }

  /** File or version an ad-hoc charge for one exact product and channel. No caller-supplied
   * override is needed at the servicing boundary; the resolved version is stored on the txn. */
  configureAdHocCharge(input: {
    productId: string;
    channelCode: string;
    chargeBps: number;
    enabled?: boolean;
    effectiveFrom?: string;
    effectiveTo?: string | null;
    at?: string;
    by?: string;
  }): AdHocChargeRule {
    const productId = ruleIdentifier(input.productId, 'productId');
    const channelCode = ruleIdentifier(input.channelCode, 'channelCode');
    const chargeBps = Number(input.chargeBps);
    if (!Number.isInteger(chargeBps) || chargeBps < 0 || chargeBps > 10_000) {
      throw new UnitLinkedError('ad-hoc charge must be a whole number of basis points from 0 to 10,000');
    }
    const key = `${productId}|${channelCode}`;
    const existing = this.adHocRules.get(key);
    const effectiveFrom = ruleDate(input.effectiveFrom ?? existing?.effectiveFrom ?? '1970-01-01', 'effectiveFrom');
    const effectiveTo = input.effectiveTo !== undefined
      ? (input.effectiveTo ? ruleDate(input.effectiveTo, 'effectiveTo') : null)
      : existing?.effectiveTo ?? null;
    if (effectiveTo && effectiveTo < effectiveFrom) throw new UnitLinkedError('effectiveTo cannot precede effectiveFrom');
    const updatedAt = input.at ?? new Date().toISOString();
    if (Number.isNaN(Date.parse(updatedAt))) throw new UnitLinkedError('charge rule updatedAt must be a valid timestamp');
    const id = existing?.id ?? `AH-C-${String(++this.adHocChargeSeq).padStart(6, '0')}`;
    const version = (existing?.version ?? 0) + 1;
    const rule: AdHocChargeRule = {
      id, productId, channelCode, chargeBps,
      enabled: input.enabled ?? existing?.enabled ?? true,
      effectiveFrom, effectiveTo, version, updatedAt,
      updatedBy: input.by?.trim() || 'fund-investment-manager',
    };
    this.adHocRules.set(key, rule);
    const versions = this.adHocRuleVersions.get(id) ?? [];
    versions.push(rule);
    this.adHocRuleVersions.set(id, versions);
    this.adHocChargeTrail.push({
      at: updatedAt, by: rule.updatedBy, action: existing ? 'updated' : 'created', ruleId: id,
      version, productId, channelCode, chargeBps,
    });
    return { ...rule };
  }

  /** Resolve the rule version effective on the instruction date in the policy's timezone.
   * Versions are selected by their own effective window, never by the policy number or by an
   * caller-supplied rate. A disabled latest matching version blocks fallback to an older rate. */
  resolveAdHocCharge(input: { productId: string; channelCode: string; effectiveDate: string }): AdHocChargeRule {
    const productId = ruleIdentifier(input.productId, 'productId');
    const channelCode = ruleIdentifier(input.channelCode, 'channelCode');
    const effectiveDate = ruleDate(input.effectiveDate, 'effectiveDate');
    const current = this.adHocRules.get(`${productId}|${channelCode}`);
    if (!current) throw new UnitLinkedError(`No ad-hoc investment charge rule is filed for ${productId} via ${channelCode}`);
    const candidates = (this.adHocRuleVersions.get(current.id) ?? [])
      .filter((rule) => rule.productId === productId && rule.channelCode === channelCode
        && effectiveDate >= rule.effectiveFrom && (!rule.effectiveTo || effectiveDate <= rule.effectiveTo))
      .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.version - b.version);
    const rule = candidates.at(-1);
    if (!rule) throw new UnitLinkedError(`No ad-hoc investment charge rule is effective for ${productId} via ${channelCode} on ${effectiveDate}`);
    if (!rule.enabled) throw new UnitLinkedError(`Ad-hoc investment charge rule ${rule.id} v${rule.version} is disabled`);
    return { ...rule };
  }

  listAdHocChargeRules(): AdHocChargeRule[] {
    return [...this.adHocRules.values()]
      .sort((a, b) => a.productId.localeCompare(b.productId) || a.channelCode.localeCompare(b.channelCode))
      .map((rule) => ({ ...rule }));
  }

  adHocChargeRuleVersions(ruleId: string): AdHocChargeRule[] {
    return (this.adHocRuleVersions.get(ruleId) ?? []).map((rule) => ({ ...rule }));
  }

  adHocChargeAudit(limit = 20): AdHocChargeAudit[] {
    return this.adHocChargeTrail.slice(-Math.max(0, limit)).reverse().map((entry) => ({ ...entry }));
  }

  /** Capture a customer investment without changing holdings, receipts, journals or units.
   * The dealing point is fixed now; allocation is a separate, explicit NAV-cycle operation. */
  queueAdHocInvestment(input: {
    policyId: string;
    partyId: string;
    channelCode?: string;
    instructionAt: string;
    createdAt?: string;
    by?: string;
    paymentMethod?: string;
    note?: string;
    chargeBps: number;
    chargeRule?: AdHocChargeRuleReference;
    /** Calendar date used to select the filed charge version in the policy timezone. */
    chargeEffectiveDate?: string;
    legs: Array<{ fundId: string; amount: Money }>;
  }): InvestmentInstruction {
    const meta = this.policy(input.policyId);
    const partyId = input.partyId?.trim();
    if (!partyId) throw new UnitLinkedError('partyId is required for an investment instruction');
    const retainedPartyId = meta.partyId?.trim();
    // Never infer or accept an owner for a legacy account whose owner metadata was not retained.
    // The policy owner is authoritative; a request-body party id cannot reassign an instruction.
    if (!retainedPartyId) throw new UnitLinkedError(`policy ${meta.policyId} has no retained owner for an investment instruction`);
    if (partyId !== retainedPartyId) throw new UnitLinkedError('investment instruction party does not match the policy owner');
    if (Number.isNaN(Date.parse(input.instructionAt))) throw new UnitLinkedError('investment instruction timestamp is invalid');
    if (!Array.isArray(input.legs) || input.legs.length === 0) throw new UnitLinkedError('at least one selected fund is required');
    const chargeBps = Number(input.chargeBps);
    if (!Number.isInteger(chargeBps) || chargeBps < 0 || chargeBps > 10_000) {
      throw new UnitLinkedError('charge rate must be a whole number of basis points from 0 to 10,000');
    }
    const channelCode = input.channelCode ? ruleIdentifier(input.channelCode, 'channelCode') : undefined;
    if (input.chargeRule) {
      if (!input.chargeEffectiveDate) throw new UnitLinkedError('chargeEffectiveDate is required with a filed charge rule');
      const effectiveDate = ruleDate(input.chargeEffectiveDate, 'chargeEffectiveDate');
      const versions = this.adHocRuleVersions.get(input.chargeRule.ruleId) ?? [];
      const filed = versions.find((rule) => rule.version === input.chargeRule?.version);
      if (!filed || filed.productId !== meta.productId || filed.productId !== input.chargeRule.productId
        || filed.chargeBps !== chargeBps
        || (channelCode && filed.channelCode !== channelCode) || filed.channelCode !== input.chargeRule.channelCode
        || !filed.enabled || effectiveDate < filed.effectiveFrom || (filed.effectiveTo && effectiveDate > filed.effectiveTo)) {
        throw new UnitLinkedError('charge rule reference does not match this investment instruction');
      }
      const selected = versions
        .filter((rule) => rule.productId === meta.productId && rule.channelCode === filed.channelCode
          && effectiveDate >= rule.effectiveFrom && (!rule.effectiveTo || effectiveDate <= rule.effectiveTo))
        .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.version - b.version)
        .at(-1);
      if (!selected || selected.id !== filed.id || selected.version !== filed.version || !selected.enabled) {
        throw new UnitLinkedError('charge rule reference is not the effective filed version for the instruction date');
      }
    }
    const seen = new Set<string>();
    const validatedLegs = input.legs.map((leg) => {
      const fundId = leg.fundId?.trim();
      if (!fundId || seen.has(fundId)) throw new UnitLinkedError(`duplicate or empty fund in investment instruction: ${fundId}`);
      seen.add(fundId);
      const fund = this.nav.fund(fundId);
      if (fund.currency !== meta.currency || leg.amount.currency !== meta.currency) {
        throw new UnitLinkedError(`fund ${fundId} and investment amount must use ${meta.currency}`);
      }
      if (leg.amount.minor <= 0n) throw new UnitLinkedError('each investment leg must be greater than zero');
      return {
        fundId,
        grossAmount: leg.amount,
        charge: applyBps(leg.amount, chargeBps),
        netAmount: sub(leg.amount, applyBps(leg.amount, chargeBps)),
        dealingPoint: resolveDealingPoint(fund.dealingRule, input.instructionAt, fund.calendar),
      };
    });
    // Reserve the id only after every input has passed validation.
    const instructionId = `UL-INV-${String(++this.seq).padStart(6, '0')}`;
    const legs: InvestmentInstructionLeg[] = validatedLegs.map((leg, index) => ({
      legId: `${instructionId}-L${index + 1}`,
      ...leg,
      chargeBps,
      ...(input.chargeRule ? { chargeRule: { ...input.chargeRule } } : {}),
      status: 'pending-next-nav' as const,
      transactionId: null,
      receiptId: null,
    }));
    const grossAmount = legs.reduce((total, leg) => add(total, leg.grossAmount), zero(meta.currency));
    const instruction: InvestmentInstruction = {
      id: instructionId,
      policyId: meta.policyId,
      partyId: retainedPartyId,
      productId: meta.productId,
      ...(channelCode ? { channelCode } : {}),
      instructionAt: input.instructionAt,
      createdAt: input.createdAt ?? input.instructionAt,
      by: input.by?.trim() || 'policy-servicing',
      paymentMethod: input.paymentMethod?.trim() || 'bank-transfer',
      note: input.note?.trim() || 'Customer ad-hoc investment instruction',
      grossAmount,
      chargeBps,
      ...(input.chargeRule ? { chargeRule: { ...input.chargeRule } } : {}),
      legs,
      status: 'pending-next-nav',
      transactionIds: [],
      receiptIds: [],
    };
    if (this.investmentInstructions.has(instruction.id)) throw new UnitLinkedError(`investment instruction ${instruction.id} already exists`);
    this.investmentInstructions.set(instruction.id, instruction);
    return this.copyInvestmentInstruction(instruction);
  }

  private copyInvestmentInstruction(instruction: InvestmentInstruction): InvestmentInstruction {
    return {
      ...instruction,
      legs: instruction.legs.map((leg) => ({ ...leg, dealingPoint: { ...leg.dealingPoint } })),
      transactionIds: [...instruction.transactionIds],
      receiptIds: [...instruction.receiptIds],
    };
  }

  listInvestmentInstructions(policyId?: string): InvestmentInstruction[] {
    return [...this.investmentInstructions.values()]
      .filter((instruction) => !policyId || instruction.policyId === policyId)
      .sort((a, b) => Date.parse(a.instructionAt) - Date.parse(b.instructionAt) || a.id.localeCompare(b.id))
      .map((instruction) => this.copyInvestmentInstruction(instruction));
  }

  /** Allocate one pending leg at its already-resolved NAV. Repeating an allocated leg is
   * idempotent and returns the original transaction rather than creating another receipt. */
  allocateInvestmentLeg(instructionId: string, legId: string, allocatedAt?: string): UnitTransaction {
    const instruction = this.investmentInstructions.get(instructionId);
    const leg = instruction?.legs.find((candidate) => candidate.legId === legId);
    if (!instruction || !leg) throw new UnitLinkedError(`unknown investment instruction leg ${legId}`);
    if (leg.status === 'allocated') {
      const existing = this.txns.find((txn) => txn.id === leg.transactionId);
      if (!existing) throw new UnitLinkedError(`allocated investment leg ${legId} has no transaction`);
      return existing;
    }
    const expected = resolveDealingPoint(this.nav.fund(leg.fundId).dealingRule, instruction.instructionAt, this.nav.fund(leg.fundId).calendar);
    if (expected.valuationDate !== leg.dealingPoint.valuationDate) {
      throw new UnitLinkedError(`dealing calendar changed for ${leg.fundId}; the instruction must be reviewed`);
    }
    // The NAV must be published for the target cycle; an estimate is never posted as an allocation.
    this.nav.priceAt(leg.fundId, leg.dealingPoint.valuationDate);
    const txn = this.payTopUp({
      policyId: instruction.policyId,
      amount: leg.grossAmount,
      fundId: leg.fundId,
      instructionAt: instruction.instructionAt,
      topupChargeBps: leg.chargeBps,
      channel: 'ad-hoc-topup',
      channelCode: instruction.channelCode,
      chargeRule: leg.chargeRule,
      instructionId: instruction.id,
      notePrefix: instruction.note,
      allocatedAt,
    });
    leg.status = 'allocated';
    leg.transactionId = txn.id;
    instruction.transactionIds.push(txn.id);
    instruction.status = instruction.legs.every((item) => item.status === 'allocated')
      ? 'allocated'
      : instruction.legs.some((item) => item.status === 'allocated') ? 'partially-allocated' : 'pending-next-nav';
    return txn;
  }

  linkInvestmentReceipt(instructionId: string, legId: string, receiptId: string): void {
    const instruction = this.investmentInstructions.get(instructionId);
    const leg = instruction?.legs.find((candidate) => candidate.legId === legId);
    if (!instruction || !leg || leg.status !== 'allocated' || !leg.transactionId) {
      throw new UnitLinkedError(`cannot link a receipt to pending investment leg ${legId}`);
    }
    if (leg.receiptId && leg.receiptId !== receiptId) {
      throw new UnitLinkedError(`investment leg ${legId} is already linked to receipt ${leg.receiptId}`);
    }
    leg.receiptId = receiptId;
    if (!instruction.receiptIds.includes(receiptId)) instruction.receiptIds.push(receiptId);
  }

  openPolicy(meta: PolicyMeta, holdings: Array<{ fundId: string; units?: bigint; lockInUntil?: string }>): void {
    if (this.meta.has(meta.policyId)) throw new UnitLinkedError(`policy ${meta.policyId} already open`);
    this.meta.set(meta.policyId, meta);
    const map = new Map<string, FundHolding>();
    for (const h of holdings) map.set(h.fundId, { units: h.units ?? 0n, ...(h.lockInUntil ? { lockInUntil: h.lockInUntil } : {}) });
    this.holdings.set(meta.policyId, map);
  }

  hasPolicy(policyId: string): boolean {
    return this.meta.has(policyId);
  }

  listPolicies(): PolicyMeta[] {
    return [...this.meta.values()];
  }

  updatePolicyMeta(policyId: string, patch: Partial<Omit<PolicyMeta, 'policyId'>>): PolicyMeta {
    const current = this.policy(policyId);
    const updated: PolicyMeta = { ...current, ...patch, policyId: current.policyId };
    this.meta.set(policyId, updated);
    if (patch.targetWeights) {
      for (const tw of patch.targetWeights) this.ensureFundHolding(policyId, tw.fundId);
    }
    return updated;
  }

  ensureFundHolding(policyId: string, fundId: string): void {
    const map = this.holdings.get(policyId);
    if (!map) throw new UnitLinkedError(`unknown policy ${policyId}`);
    if (!map.has(fundId)) map.set(fundId, { units: 0n });
  }

  policy(policyId: string): PolicyMeta {
    const m = this.meta.get(policyId);
    if (!m) throw new UnitLinkedError(`unknown policy ${policyId}`);
    return m;
  }

  unitsOf(policyId: string, fundId: string): bigint {
    return this.holdings.get(policyId)?.get(fundId)?.units ?? 0n;
  }

  unitsHeld(policyId: string): Array<{ fundId: string; units: bigint }> {
    const map = this.holdings.get(policyId);
    if (!map) throw new UnitLinkedError(`unknown policy ${policyId}`);
    return [...map.entries()].map(([fundId, h]) => ({ fundId, units: h.units }));
  }

  transactions(policyId?: string): readonly UnitTransaction[] {
    return policyId ? this.txns.filter((t) => t.policyId === policyId) : this.txns;
  }

  /* ------------------------------------------------------------ journals */

  private ensureFundLedgerAccounts(entityId: string, fundId: string, currency: string): void {
    const inv = this.chart.fundInvestments(fundId);
    if (!this.ledger.hasAccount(inv)) {
      this.ledger.defineAccount({ id: inv, name: `Fund investments — ${fundId}`, type: 'asset', entityId, fundId, currency });
    }
    const part = this.chart.participantLiability(fundId);
    if (!this.ledger.hasAccount(part)) {
      this.ledger.defineAccount({ id: part, name: `Participants' funds — ${fundId}`, type: 'liability', entityId, fundId, currency });
    }
    const res = this.chart.fundResidual(fundId);
    if (!this.ledger.hasAccount(res)) {
      this.ledger.defineAccount({ id: res, name: `Rounding residual — ${fundId}`, type: 'equity', entityId, fundId, currency });
    }
  }

  private post(id: string, entityId: string, at: string, sourceRef: string, description: string, fundId: string | undefined, lines: Array<{ accountId: string; side: 'debit' | 'credit'; amount: Money; memo?: string }>): string {
    const entry = this.ledger.post({
      id, entityId, at, source: 'unitlinked', sourceRef, description, ...(fundId ? { fundId } : {}),
      postings: lines.map((l) => posting(l.accountId, l.side, l.amount, this.ledger.toBase(l.amount, entityId, at), l.memo)),
    });
    return entry.id;
  }

  /* ------------------------------------------------------- money movements */

  /** Allocate a premium into a fund: net of allocation charge, at the resolved dealing price. */
  payPremium(input: { policyId: string; premium: Money; fundId: string; instructionAt: string; allocationChargeBps?: number }): UnitTransaction {
    const meta = this.policy(input.policyId);
    const fund = this.nav.fund(input.fundId);
    this.ensureFundHolding(input.policyId, input.fundId);
    this.ensureFundLedgerAccounts(meta.entityId, input.fundId, fund.currency);
    const dp = resolveDealingPoint(fund.dealingRule, input.instructionAt, fund.calendar);
    const price = this.nav.priceAt(input.fundId, dp.valuationDate);
    const bps = input.allocationChargeBps ?? this.charges.allocationChargeBps;
    const charge = applyBps(input.premium, bps);
    const net = sub(input.premium, charge);
    const units = unitsForAmount(net, price);
    const value = valueOfUnits(units, price);
    const at = input.instructionAt;
    const entity = meta.entityId;
    const ids = [
      this.post(this.nextId('J'), entity, at, input.policyId, `Premium received ${formatAmount(input.premium)}`, undefined, [
        { accountId: this.chart.cash(), side: 'debit', amount: input.premium, memo: 'premium received' },
        { accountId: this.chart.fundClearing(), side: 'credit', amount: input.premium, memo: 'into fund clearing' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `Allocation to ${input.fundId} ${formatAmount(net)}`, input.fundId, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: net, memo: 'from clearing' },
        { accountId: this.chart.participantLiability(input.fundId), side: 'credit', amount: net, memo: 'participants funds' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `Allocation charge ${formatAmount(charge)}`, undefined, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: charge, memo: 'charge retained' },
        { accountId: this.chart.feeIncome('allocation'), side: 'credit', amount: charge, memo: 'allocation charge' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `Invest ${formatAmount(net)} in ${input.fundId}`, input.fundId, [
        { accountId: this.chart.fundInvestments(input.fundId), side: 'debit', amount: net, memo: 'fund investments' },
        { accountId: this.chart.cash(), side: 'credit', amount: net, memo: 'cash invested' },
      ]),
    ];
    const txn: UnitTransaction = {
      id: this.nextId('T'), policyId: input.policyId, type: 'allocation', fundId: input.fundId,
      units, pricePerUnit: price, value, charges: [{ code: 'allocation', amount: charge, basis: `${bps} bps of premium` }],
      instructionAt: at, dealingPoint: dp, journalIds: ids,
      channel: 'scheduled-premium', grossAmount: input.premium,
      note: `Allocated ${unitsToDecimal(units)} units at ${unitsToDecimal(price.micro)} (${dp.explanation})`,
    };
    this.applyTxn(txn);
    return txn;
  }

  /**
   * Allocate an ad-hoc top-up payment or debit-card spare-change round-up into a fund, net of top-up
   * charge (default `topupChargeBps`, or `0` for fee-free micro-investment round-ups), converting into units.
   */
  payTopUp(input: {
    policyId: string;
    amount: Money;
    fundId: string;
    instructionAt: string;
    topupChargeBps?: number;
    channel?: 'ad-hoc-topup' | 'debit-card-roundup';
    channelCode?: string;
    chargeRule?: AdHocChargeRuleReference;
    instructionId?: string;
    allocatedAt?: string;
    notePrefix?: string;
  }): UnitTransaction {
    if (input.amount.minor <= 0n) throw new UnitLinkedError('top-up amount must be greater than zero');
    const meta = this.policy(input.policyId);
    const fund = this.nav.fund(input.fundId);
    this.ensureFundHolding(input.policyId, input.fundId);
    this.ensureFundLedgerAccounts(meta.entityId, input.fundId, fund.currency);
    const dp = resolveDealingPoint(fund.dealingRule, input.instructionAt, fund.calendar);
    const price = this.nav.priceAt(input.fundId, dp.valuationDate);
    const bps = input.topupChargeBps ?? this.charges.topupChargeBps;
    if (input.chargeRule) {
      const filed = this.adHocRuleVersions.get(input.chargeRule.ruleId)
        ?.find((rule) => rule.version === input.chargeRule?.version);
      if (!filed || filed.productId !== meta.productId || filed.productId !== input.chargeRule.productId
        || filed.channelCode !== input.chargeRule.channelCode || filed.chargeBps !== bps
        || (input.channelCode && filed.channelCode !== input.channelCode.toUpperCase())) {
        throw new UnitLinkedError(`charge rule ${input.chargeRule.ruleId} v${input.chargeRule.version} does not match the top-up rate or product/channel`);
      }
    }
    const charge = applyBps(input.amount, bps);
    const net = sub(input.amount, charge);
    const units = unitsForAmount(net, price);
    const value = valueOfUnits(units, price);
    const at = input.instructionAt;
    const entity = meta.entityId;
    const channel = input.channel ?? 'ad-hoc-topup';
    const label = channel === 'debit-card-roundup' ? 'Debit-card spare-change round-up' : 'Ad-hoc top-up';
    const ids = [
      this.post(this.nextId('J'), entity, at, input.policyId, `${label} received ${formatAmount(input.amount)}`, undefined, [
        { accountId: this.chart.cash(), side: 'debit', amount: input.amount, memo: `${label.toLowerCase()} received` },
        { accountId: this.chart.fundClearing(), side: 'credit', amount: input.amount, memo: 'into fund clearing' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `${label} allocation to ${input.fundId} ${formatAmount(net)}`, input.fundId, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: net, memo: 'from clearing' },
        { accountId: this.chart.participantLiability(input.fundId), side: 'credit', amount: net, memo: 'participants funds' },
      ]),
      ...(charge.minor > 0n ? [this.post(this.nextId('J'), entity, at, input.policyId, `Top-up charge ${formatAmount(charge)}`, undefined, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: charge, memo: 'charge retained' },
        { accountId: this.chart.feeIncome('topup'), side: 'credit', amount: charge, memo: 'top-up charge' },
      ])] : []),
      this.post(this.nextId('J'), entity, at, input.policyId, `Invest ${formatAmount(net)} in ${input.fundId}`, input.fundId, [
        { accountId: this.chart.fundInvestments(input.fundId), side: 'debit', amount: net, memo: 'fund investments' },
        { accountId: this.chart.cash(), side: 'credit', amount: net, memo: 'cash invested' },
      ]),
    ];
    const prefix = input.notePrefix ? `${input.notePrefix} — ` : `${label}: `;
    const txn: UnitTransaction = {
      id: this.nextId('T'), policyId: input.policyId, type: 'topup', fundId: input.fundId,
      units, pricePerUnit: price, value,
      charges: charge.minor > 0n ? [{ code: 'topup', amount: charge, basis: `${bps} bps of ${channel === 'debit-card-roundup' ? 'round-up' : 'top-up'}` }] : [],
      instructionAt: at, dealingPoint: dp, journalIds: ids,
      ...(input.instructionId ? { instructionId: input.instructionId } : {}),
      ...(input.allocatedAt ? { allocatedAt: input.allocatedAt } : {}),
      ...(input.chargeRule ? { chargeRule: input.chargeRule } : {}),
      ...(input.channelCode ? { channelCode: input.channelCode.toUpperCase() } : {}),
      channel, grossAmount: input.amount,
      note: `${prefix}converted ${formatAmount(net)} into ${unitsToDecimal(units)} units at ${priceToDecimal(price)} (${dp.explanation})`,
    };
    this.applyTxn(txn);
    return txn;
  }

  /** Cancellation charges (COI, admin) taken in units, exactly like the market does. */
  chargePolicy(input: { policyId: string; fundId: string; code: 'coi' | 'admin'; amount: Money; instructionAt: string; basis: string }): UnitTransaction {
    const meta = this.policy(input.policyId);
    const fund = this.nav.fund(input.fundId);
    const dp = resolveDealingPoint(fund.dealingRule, input.instructionAt, fund.calendar);
    const price = this.nav.priceAt(input.fundId, dp.valuationDate);
    const units = unitsToRealise(input.amount, price);
    const held = this.unitsOf(input.policyId, input.fundId);
    if (units > held) throw new UnitLinkedError(`charge of ${unitsToDecimal(units)} units exceeds holding ${unitsToDecimal(held)} units`);
    const at = input.instructionAt;
    const entity = meta.entityId;
    const value = valueOfUnits(units, price);
    const ids = [
      this.post(this.nextId('J'), entity, at, input.policyId, `${input.code} charge ${formatAmount(value)}`, input.fundId, [
        { accountId: this.chart.participantLiability(input.fundId), side: 'debit', amount: value, memo: 'units cancelled' },
        { accountId: this.chart.fundClearing(), side: 'credit', amount: value, memo: 'to clearing' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `Disinvest for ${input.code}`, input.fundId, [
        { accountId: this.chart.cash(), side: 'debit', amount: value, memo: 'cash from fund' },
        { accountId: this.chart.fundInvestments(input.fundId), side: 'credit', amount: value, memo: 'investments reduced' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `${input.code} income`, undefined, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: value, memo: 'from clearing' },
        { accountId: this.chart.feeIncome(input.code), side: 'credit', amount: value, memo: `${input.code} charge` },
      ]),
    ];
    const txn: UnitTransaction = {
      id: this.nextId('T'), policyId: input.policyId, type: 'charge', fundId: input.fundId,
      units: -units, pricePerUnit: price, value, charges: [{ code: input.code, amount: value, basis: input.basis }],
      instructionAt: at, dealingPoint: dp, journalIds: ids,
      note: `${input.code} charge cancelled ${unitsToDecimal(units)} units at ${unitsToDecimal(price.micro)}`,
    };
    this.applyTxn(txn);
    return txn;
  }

  /** A switch is atomic: value leaves one fund and lands in another with a single instruction id. */
  switchFund(input: { policyId: string; fromFundId: string; toFundId: string; units?: bigint; amount?: Money; instructionAt: string; switchingFeeBps?: number }): { out: UnitTransaction; in: UnitTransaction; instructionId: string } {
    const meta = this.policy(input.policyId);
    if (input.fromFundId === input.toFundId) throw new UnitLinkedError('switch target must differ from source');
    const fromFund = this.nav.fund(input.fromFundId);
    const toFund = this.nav.fund(input.toFundId);
    this.ensureFundHolding(input.policyId, input.fromFundId);
    this.ensureFundHolding(input.policyId, input.toFundId);
    this.ensureFundLedgerAccounts(meta.entityId, input.fromFundId, fromFund.currency);
    this.ensureFundLedgerAccounts(meta.entityId, input.toFundId, toFund.currency);
    const dpFrom = resolveDealingPoint(fromFund.dealingRule, input.instructionAt, fromFund.calendar);
    const dpTo = resolveDealingPoint(toFund.dealingRule, input.instructionAt, toFund.calendar);
    const priceFrom = this.nav.priceAt(input.fromFundId, dpFrom.valuationDate);
    const priceTo = this.nav.priceAt(input.toFundId, dpTo.valuationDate);
    const held = this.unitsOf(input.policyId, input.fromFundId);
    const units = input.units ?? (input.amount ? unitsToRealise(input.amount, priceFrom) : 0n);
    if (units <= 0n) throw new UnitLinkedError('switch needs a positive amount or unit quantity');
    if (units > held) throw new UnitLinkedError(`switch of ${unitsToDecimal(units)} units exceeds holding ${unitsToDecimal(held)}`);
    const gross = valueOfUnits(units, priceFrom);
    const feeBps = input.switchingFeeBps ?? this.charges.switchingFeeBps;
    const fee = applyBps(gross, feeBps);
    const net = sub(gross, fee);
    const unitsIn = unitsForAmount(net, priceTo);
    const instructionId = this.nextId('SW');
    const at = input.instructionAt;
    const entity = meta.entityId;
    const ids = [
      this.post(this.nextId('J'), entity, at, instructionId, `Switch out ${formatAmount(gross)} from ${input.fromFundId}`, input.fromFundId, [
        { accountId: this.chart.participantLiability(input.fromFundId), side: 'debit', amount: gross, memo: 'units cancelled' },
        { accountId: this.chart.fundClearing(), side: 'credit', amount: gross, memo: 'to clearing' },
      ]),
      this.post(this.nextId('J'), entity, at, instructionId, `Disinvest ${formatAmount(gross)} from ${input.fromFundId}`, input.fromFundId, [
        { accountId: this.chart.cash(), side: 'debit', amount: gross, memo: 'cash from fund' },
        { accountId: this.chart.fundInvestments(input.fromFundId), side: 'credit', amount: gross, memo: 'investments reduced' },
      ]),
      this.post(this.nextId('J'), entity, at, instructionId, `Switch in ${formatAmount(net)} to ${input.toFundId}`, input.toFundId, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: net, memo: 'from clearing' },
        { accountId: this.chart.participantLiability(input.toFundId), side: 'credit', amount: net, memo: 'participants funds' },
      ]),
      this.post(this.nextId('J'), entity, at, instructionId, `Invest ${formatAmount(net)} in ${input.toFundId}`, input.toFundId, [
        { accountId: this.chart.fundInvestments(input.toFundId), side: 'debit', amount: net, memo: 'fund investments' },
        { accountId: this.chart.cash(), side: 'credit', amount: net, memo: 'cash invested' },
      ]),
      ...(fee.minor > 0n ? [this.post(this.nextId('J'), entity, at, instructionId, `Switching fee ${formatAmount(fee)}`, undefined, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: fee, memo: 'fee' },
        { accountId: this.chart.feeIncome('switching'), side: 'credit', amount: fee, memo: 'switching fee' },
      ])] : []),
    ];
    const out: UnitTransaction = {
      id: this.nextId('T'), policyId: input.policyId, type: 'switch-out', fundId: input.fromFundId, units: -units,
      pricePerUnit: priceFrom, value: gross, charges: fee.minor > 0n ? [{ code: 'switching', amount: fee, basis: `${feeBps} bps of switched value` }] : [],
      instructionAt: at, dealingPoint: dpFrom, journalIds: ids, instructionId, note: `Switch ${instructionId}: out of ${input.fromFundId}`,
    };
    const inn: UnitTransaction = {
      id: this.nextId('T'), policyId: input.policyId, type: 'switch-in', fundId: input.toFundId, units: unitsIn,
      pricePerUnit: priceTo, value: net, charges: [], instructionAt: at, dealingPoint: dpTo, journalIds: ids, instructionId,
      note: `Switch ${instructionId}: into ${input.toFundId}`,
    };
    this.applyTxn(out);
    this.applyTxn(inn);
    return { out, in: inn, instructionId };
  }

  /** Switch a percentage (in basis points, 1..10,000) of a fund's unit holding into another fund. */
  switchByPercentage(input: {
    policyId: string;
    fromFundId: string;
    toFundId: string;
    percentageBps: number;
    instructionAt: string;
    switchingFeeBps?: number;
  }): { out: UnitTransaction; in: UnitTransaction; instructionId: string } {
    const bps = Math.round(Number(input.percentageBps));
    if (!Number.isFinite(bps) || bps <= 0 || bps > 10_000) {
      throw new UnitLinkedError(`switch percentage must be between 1 and 10,000 bps (0.01%–100%), got ${input.percentageBps}`);
    }
    const held = this.unitsOf(input.policyId, input.fromFundId);
    if (held <= 0n) throw new UnitLinkedError(`no units held in ${input.fromFundId} to switch`);
    const units = bps === 10_000 ? held : (held * BigInt(bps)) / 10_000n;
    if (units <= 0n) throw new UnitLinkedError('switch percentage resolves to zero units');
    return this.switchFund({
      policyId: input.policyId,
      fromFundId: input.fromFundId,
      toFundId: input.toFundId,
      units,
      instructionAt: input.instructionAt,
      ...(input.switchingFeeBps !== undefined ? { switchingFeeBps: input.switchingFeeBps } : {}),
    });
  }

  /** Partial withdrawal: units cancelled to realise the requested cash, charges taken, cover impact reported. */
  partialWithdraw(input: { policyId: string; fundId: string; amount: Money; instructionAt: string; feeBps?: number }): { txn: UnitTransaction; netToCustomer: Money; remainingUnits: bigint; remainingValue: Money } {
    const meta = this.policy(input.policyId);
    const fund = this.nav.fund(input.fundId);
    const dp = resolveDealingPoint(fund.dealingRule, input.instructionAt, fund.calendar);
    const price = this.nav.priceAt(input.fundId, dp.valuationDate);
    const bps = input.feeBps ?? this.charges.partialWithdrawalFeeBps;
    const fee = applyBps(input.amount, bps);
    const gross = add(input.amount, fee);
    const units = unitsToRealise(gross, price);
    const held = this.unitsOf(input.policyId, input.fundId);
    if (units > held) throw new UnitLinkedError(`withdrawal needs ${unitsToDecimal(units)} units but only ${unitsToDecimal(held)} held`);
    const realised = valueOfUnits(units, price);
    const at = input.instructionAt;
    const entity = meta.entityId;
    const ids = [
      this.post(this.nextId('J'), entity, at, input.policyId, `Partial withdrawal ${formatAmount(gross)}`, input.fundId, [
        { accountId: this.chart.participantLiability(input.fundId), side: 'debit', amount: realised, memo: 'units cancelled' },
        { accountId: this.chart.fundClearing(), side: 'credit', amount: realised, memo: 'to clearing' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `Disinvest for withdrawal`, input.fundId, [
        { accountId: this.chart.cash(), side: 'debit', amount: realised, memo: 'cash from fund' },
        { accountId: this.chart.fundInvestments(input.fundId), side: 'credit', amount: realised, memo: 'investments reduced' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `Pay withdrawal to customer`, undefined, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: input.amount, memo: 'paid to customer' },
        { accountId: this.chart.cash(), side: 'credit', amount: input.amount, memo: 'bank payment' },
      ]),
      ...(fee.minor > 0n ? [this.post(this.nextId('J'), entity, at, input.policyId, `Partial withdrawal fee ${formatAmount(fee)}`, undefined, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: fee, memo: 'fee retained' },
        { accountId: this.chart.feeIncome('partial-withdrawal'), side: 'credit', amount: fee, memo: 'withdrawal fee' },
      ])] : []),
    ];
    const txn: UnitTransaction = {
      id: this.nextId('T'), policyId: input.policyId, type: 'withdrawal', fundId: input.fundId, units: -units,
      pricePerUnit: price, value: realised, charges: [{ code: 'partial-withdrawal', amount: fee, basis: `${bps} bps of withdrawal` }],
      instructionAt: at, dealingPoint: dp, journalIds: ids,
      note: `Paid ${formatAmount(input.amount)} to the customer, cancelled ${unitsToDecimal(units)} units`,
    };
    this.applyTxn(txn);
    const remainingUnits = this.unitsOf(input.policyId, input.fundId);
    return { txn, netToCustomer: input.amount, remainingUnits, remainingValue: valueOfUnits(remainingUnits, price) };
  }

  /** Full surrender of one fund's holding. */
  surrender(input: { policyId: string; fundId: string; instructionAt: string; policyYear?: number }): { txn: UnitTransaction; paid: Money; charge: Money } {
    const meta = this.policy(input.policyId);
    const fund = this.nav.fund(input.fundId);
    const dp = resolveDealingPoint(fund.dealingRule, input.instructionAt, fund.calendar);
    const price = this.nav.priceAt(input.fundId, dp.valuationDate);
    const units = this.unitsOf(input.policyId, input.fundId);
    if (units <= 0n) throw new UnitLinkedError('nothing to surrender in this fund');
    const value = valueOfUnits(units, price);
    const year = input.policyYear ?? 1;
    const bps = this.charges.surrenderChargeBpsByYear[Math.min(year - 1, this.charges.surrenderChargeBpsByYear.length - 1)] ?? 0;
    const charge = applyBps(value, bps);
    const paid = sub(value, charge);
    const at = input.instructionAt;
    const entity = meta.entityId;
    const ids = [
      this.post(this.nextId('J'), entity, at, input.policyId, `Surrender ${input.fundId}`, input.fundId, [
        { accountId: this.chart.participantLiability(input.fundId), side: 'debit', amount: value, memo: 'policy surrendered' },
        { accountId: this.chart.fundClearing(), side: 'credit', amount: value, memo: 'to clearing' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `Disinvest on surrender`, input.fundId, [
        { accountId: this.chart.cash(), side: 'debit', amount: value, memo: 'cash from fund' },
        { accountId: this.chart.fundInvestments(input.fundId), side: 'credit', amount: value, memo: 'investments reduced' },
      ]),
      this.post(this.nextId('J'), entity, at, input.policyId, `Pay surrender value`, undefined, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: paid, memo: 'paid to customer' },
        { accountId: this.chart.cash(), side: 'credit', amount: paid, memo: 'bank payment' },
      ]),
      ...(charge.minor > 0n ? [this.post(this.nextId('J'), entity, at, input.policyId, `Surrender charge`, undefined, [
        { accountId: this.chart.fundClearing(), side: 'debit', amount: charge, memo: 'charge retained' },
        { accountId: this.chart.feeIncome('surrender'), side: 'credit', amount: charge, memo: 'surrender charge' },
      ])] : []),
    ];
    const txn: UnitTransaction = {
      id: this.nextId('T'), policyId: input.policyId, type: 'surrender', fundId: input.fundId, units: -units,
      pricePerUnit: price, value, charges: [{ code: 'surrender', amount: charge, basis: `${bps} bps in policy year ${year}` }],
      instructionAt: at, dealingPoint: dp, journalIds: ids, note: `Surrendered ${unitsToDecimal(units)} units, paid ${formatAmount(paid)}`,
    };
    this.applyTxn(txn);
    return { txn, paid, charge };
  }

  /** Rebalance to target weights by switching from overweight funds to underweight ones. */
  rebalance(input: { policyId: string; instructionAt: string }): Array<{ fromFundId: string; toFundId: string; amount: Money }> {
    const meta = this.policy(input.policyId);
    const targets = meta.targetWeights;
    if (!targets || targets.length === 0) throw new UnitLinkedError('policy has no target weights to rebalance to');
    const asOf = input.instructionAt.slice(0, 10);
    const total = this.valueOf(input.policyId, asOf).total;
    const target = new Map(targets.map((t) => [t.fundId, money((total.minor * BigInt(t.weightBps)) / 10000n, meta.currency)]));
    const moves: Array<{ fromFundId: string; toFundId: string; amount: Money }> = [];
    const current = new Map(this.valueOf(input.policyId, asOf).byFund.map((f) => [f.fundId, f.value]));
    let guard = 0;
    while (guard++ < 12) {
      let over: { fundId: string; excess: Money } | undefined;
      let under: { fundId: string; shortfall: Money } | undefined;
      for (const [fundId, targetValue] of target) {
        const hold = current.get(fundId) ?? zero(meta.currency);
        const diff = sub(hold, targetValue);
        if (diff.minor > 0n && (!over || compare(diff, over.excess) > 0)) over = { fundId, excess: diff };
        if (diff.minor < 0n && (!under || compare(diff, under.shortfall) < 0)) under = { fundId, shortfall: multiply(diff, -1) };
      }
      if (!over || !under) break;
      const amount = compare(over.excess, under.shortfall) <= 0 ? over.excess : under.shortfall;
      if (amount.minor < 100n) break;   // stop chasing rounding dust
      this.switchFund({ policyId: input.policyId, fromFundId: over.fundId, toFundId: under.fundId, amount, instructionAt: input.instructionAt, switchingFeeBps: 0 });
      moves.push({ fromFundId: over.fundId, toFundId: under.fundId, amount });
      const after = this.valueOf(input.policyId, asOf);
      for (const f of after.byFund) current.set(f.fundId, f.value);
    }
    return moves;
  }

  private applyTxn(txn: UnitTransaction): void {
    this.txns.push(txn);
    const map = this.holdings.get(txn.policyId);
    if (!map) throw new UnitLinkedError(`unknown policy ${txn.policyId}`);
    const held = map.get(txn.fundId) ?? { units: 0n };
    const next = held.units + txn.units;
    if (next < 0n) throw new UnitLinkedError(`negative unit holding in ${txn.fundId}: ${unitsToDecimal(next)}`);
    map.set(txn.fundId, { ...held, units: next });
  }

  /* ---------------------------------------------------------- valuations */

  valueOf(policyId: string, asOfDate: string): {
    byFund: Array<{ fundId: string; fundName: string; units: bigint; unitsLabel: string; price: string; value: Money; priceAsOf: string; staleDays: number }>;
    total: Money;
    currency: string;
  } {
    const meta = this.policy(policyId);
    const byFund = this.unitsHeld(policyId).map(({ fundId, units }) => {
      const fund = this.nav.fund(fundId);
      const hist = this.nav.valuationHistory(fundId).filter((v) => v.valuationDate <= asOfDate);
      const v = hist.at(-1);
      const price: Price = v?.pricePerUnit ?? { micro: 0n, currency: fund.currency };
      return {
        fundId, fundName: fund.name, units, unitsLabel: unitsToDecimal(units),
        price: unitsToDecimal(price.micro), value: valueOfUnits(units, price),
        priceAsOf: v?.valuationDate ?? asOfDate, staleDays: this.nav.stalenessDays(fundId, asOfDate),
      };
    });
    return {
      byFund,
      total: byFund.reduce((acc, f) => add(acc, f.value), zero(meta.currency)),
      currency: meta.currency,
    };
  }

  /** The audit property: recompute units from the transaction log and compare with the live state. */
  reproduce(policyId: string): { ok: boolean; detail: Array<{ fundId: string; fromLog: string; live: string; match: boolean }> } {
    const fromLog = new Map<string, bigint>();
    for (const t of this.transactions(policyId)) fromLog.set(t.fundId, (fromLog.get(t.fundId) ?? 0n) + t.units);
    const detail = this.unitsHeld(policyId).map(({ fundId, units }) => ({
      fundId, fromLog: unitsToDecimal(fromLog.get(fundId) ?? 0n), live: unitsToDecimal(units),
      match: (fromLog.get(fundId) ?? 0n) === units,
    }));
    return { ok: detail.every((d) => d.match), detail };
  }

  /** Total units in issue across policies, per fund — the number the NAV engine needs. */
  unitsInIssue(fundId: string): bigint {
    let total = 0n;
    for (const map of this.holdings.values()) total += map.get(fundId)?.units ?? 0n;
    return total;
  }
}

export { UNITS_SCALE, unitsToDecimal };
