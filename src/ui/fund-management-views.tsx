import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './api';
import type { WorldSnapshot } from '../core/demo';
import type { FundManagementStatus, FundReportKind } from '../core/fund-management';
import { downloadText } from './grid';

const roleId = (data: WorldSnapshot) => data.security.activeRoleId ?? data.security.activeProfileId;
const canOperate = (data: WorldSnapshot) => {
  const role = roleId(data);
  return role === 'admin' || role === 'administration' || role === 'fund-investment-officer' || role === 'fund-investment-manager' || role === 'fund-configuration';
};
const canConfigure = (data: WorldSnapshot) => {
  const role = roleId(data);
  return role === 'admin' || role === 'administration' || role === 'fund-investment-manager' || role === 'fund-configuration';
};

const input: React.CSSProperties = { padding: 7, border: '1px solid #ccd5df', borderRadius: 5, minWidth: 110 };
const button: React.CSSProperties = { padding: '7px 12px', borderRadius: 5, border: '1px solid #315b7d', background: '#315b7d', color: 'white', cursor: 'pointer' };
const formGrid: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 8 };

function Field(props: { label: string; value: string; onChange: (v: string) => void; type?: string }) {
  return <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>{props.label}<input style={input} type={props.type ?? 'text'} value={props.value} onChange={(e) => props.onChange(e.target.value)} /></label>;
}

function SelectField(props: { label: string; value: string; onChange: (v: string) => void; children: React.ReactNode }) {
  return <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>{props.label}<select style={input} value={props.value} onChange={(e) => props.onChange(e.target.value)}>{props.children}</select></label>;
}

function useOperation(onDone: () => Promise<void> | void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const run = useCallback(async (work: () => Promise<unknown>, success = 'Saved.') => {
    setBusy(true); setError(''); setMessage('');
    try { await work(); await onDone(); setMessage(success); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }, [onDone]);
  return { busy, error, message, run };
}

function Status(props: ReturnType<typeof useOperation>) {
  return <>{props.error && <p role="alert" style={{ color: '#a32020' }}>{props.error}</p>}{props.message && <p role="status" style={{ color: '#176b38' }}>{props.message}</p>}</>;
}

const REPORTS: Array<{ kind: FundReportKind; title: string; description: string }> = [
  { kind: 'dashboard', title: 'Fund dashboard', description: 'Current lifecycle, valuation and exposure dashboard.' },
  { kind: 'nav-history', title: 'NAV history', description: 'Published valuations and revisions in the selected period.' },
  { kind: 'performance', title: 'Fund performance', description: 'Opening/closing NAV and period return for each selected fund.' },
  { kind: 'composition', title: 'Fund composition', description: 'Exact instrument weights and Shariah screening for the selected fund.' },
  { kind: 'reconciliation', title: 'Valuation reconciliation', description: 'Gross assets less liabilities, unit price and audit provenance.' },
  { kind: 'instruments', title: 'Instrument register', description: 'Asset classes, Shariah flags and current market prices.' },
  { kind: 'audit', title: 'Lifecycle audit', description: 'Operator, action, timestamp and reason for every change.' },
];

export function FundManagementPanel({ data, onReload }: { data: WorldSnapshot; onReload: () => Promise<void> }) {
  const fm = data.fundManagement;
  const asOf = useMemo(() => fm?.funds[0]?.valuationHistory.at(-1)?.valuationDate ?? data.asOf.slice(0, 10), [data, fm?.funds]);
  const [selected, setSelected] = useState(() => fm?.funds[0]?.id ?? '');
  const [date, setDate] = useState(asOf);
  const [from, setFrom] = useState(asOf);
  const [to, setTo] = useState(asOf);
  const [format, setFormat] = useState<'csv' | 'json'>('csv');
  const [kind, setKind] = useState<FundReportKind>('dashboard');
  const [units, setUnits] = useState('1000');
  const [notice, setNotice] = useState('');
  const reload = useCallback(async () => { await onReload(); }, [onReload]);
  const operation = useOperation(reload);
  const operate = canOperate(data);
  const configure = canConfigure(data);
  const selectedFund = fm?.funds.find((fund) => fund.id === selected);

  useEffect(() => { if (!selected && fm?.funds[0]) setSelected(fm.funds[0].id); }, [fm, selected]);
  useEffect(() => {
    if (!selectedFund) return;
    setUpdate({ name: selectedFund.name, benchmark: selectedFund.benchmark ?? '' });
    setLifecycle((current) => ({ ...current, status: selectedFund.status }));
    setValuation((current) => ({ ...current, fundId: selectedFund.id }));
  }, [selectedFund]);

  const [create, setCreate] = useState({
    id: '', name: '', currency: 'AED', pricingBasis: 'single', cutoff: '15:00', utcOffsetMinutes: '240',
    weekend: '0,6', holidays: '', fmcBpsAnnual: '125', benchmark: '', shariahScreened: false,
    composition: 'EMAAR:10000', grossAssets: '10000.00', liabilities: '0.00', units: '1000', valuationDate: asOf,
  });
  const [instrument, setInstrument] = useState({ id: '', name: '', assetClass: 'equity', isin: '', shariahScreened: false });
  const [price, setPrice] = useState({ instrumentId: 'EMAAR', asOf, price: '8.42', currency: 'AED' });
  const [valuation, setValuation] = useState({ fundId: selected, valuationDate: asOf, grossAssets: '10000.00', liabilities: '0.00', unitsInIssue: '1000', source: 'operator-file', revisionOf: '' });
  const [update, setUpdate] = useState({ name: selectedFund?.name ?? '', benchmark: selectedFund?.benchmark ?? '' });
  const [lifecycle, setLifecycle] = useState<{ status: FundManagementStatus; reason: string }>({ status: selectedFund?.status ?? 'active', reason: '' });

  const rows = (value: unknown[]) => value.length ? <table className="data"><thead><tr>{Object.keys(value[0] as object).map((key) => <th key={key}>{key}</th>)}</tr></thead><tbody>{value.map((row, i) => <tr key={i}>{Object.values(row as object).map((cell, j) => <td key={j}>{typeof cell === 'object' && cell !== null ? JSON.stringify(cell) : String(cell)}</td>)}</tr>)}</tbody></table> : <p>No rows for this selection.</p>;

  async function downloadReport(reportKind: FundReportKind = kind) {
    setNotice('');
    const result = await api<{ content: string; filename: string; format: 'csv' | 'json'; fingerprint: string }>('/fund-management/reports', 'POST', {
      kind: reportKind, format, asOf: date, from, to,
      ...(['nav-history', 'performance', 'composition', 'reconciliation'].includes(reportKind) ? { fundId: selected } : {}),
    });
    downloadText(result.filename, result.content, result.format === 'json' ? 'application/json' : 'text/csv');
    setNotice(`${result.filename} downloaded; SHA-256 ${result.fingerprint}.`);
  }

  if (!fm) return <section className="card"><h2>Fund Management</h2><p>This operator module is not available to the selected role. Sign in as a fund-investment officer, manager or fund configuration operator.</p></section>;

  return <div style={{ display: 'grid', gap: 16 }}>
    <section className="card wide"><header><h2>Fund Management</h2><p>Operator controls over the live NAV ledger. Every action is timestamped by the server. Economic terms are locked after valuation history exists.</p></header>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}><SelectField label="Fund" value={selected} onChange={setSelected}>{fm.funds.map((fund) => <option key={fund.id} value={fund.id}>{fund.id}</option>)}</SelectField><Field label="As of / valuation date" value={date} onChange={setDate} type="date" /></div>
      <Status {...operation} />{notice && <p role="status">{notice}</p>}
    </section>

    <section className="card"><h3>Portfolio dashboard</h3><p>{fm.funds.length} funds · {fm.instruments.length} instruments · {fm.audit.length} audited actions</p>{rows(fm.funds.map((fund) => ({ id: fund.id, status: fund.status, valuationDate: fund.latestValuation?.valuationDate ?? '—', units: fund.latestValuation?.unitsInIssue.toString() ?? '—', price: fund.latestValuation?.pricePerUnit.toString() ?? '—', currency: fund.currency })))}</section>
    <section className="card"><h3>Audit trail</h3>{rows(fm.audit.slice(-12).reverse())}</section>

    {configure && <section className="card"><h3>Create fund & opening valuation</h3><p>Composition is comma-separated Instrument:weight-bps rows. Weights must total exactly 10,000 bps.</p>
      <div style={formGrid}>
        <Field label="Fund ID" value={create.id} onChange={(v) => setCreate({ ...create, id: v })} /><Field label="Name" value={create.name} onChange={(v) => setCreate({ ...create, name: v })} /><Field label="Currency" value={create.currency} onChange={(v) => setCreate({ ...create, currency: v })} />
        <SelectField label="Pricing basis" value={create.pricingBasis} onChange={(v) => setCreate({ ...create, pricingBasis: v })}><option value="single">single</option><option value="bid-offer">bid-offer</option></SelectField><Field label="Cut-off" value={create.cutoff} onChange={(v) => setCreate({ ...create, cutoff: v })} /><Field label="UTC offset minutes" value={create.utcOffsetMinutes} onChange={(v) => setCreate({ ...create, utcOffsetMinutes: v })} type="number" />
        <Field label="Weekend weekdays" value={create.weekend} onChange={(v) => setCreate({ ...create, weekend: v })} /><Field label="Holidays (comma-separated)" value={create.holidays} onChange={(v) => setCreate({ ...create, holidays: v })} /><Field label="Annual FMC bps" value={create.fmcBpsAnnual} onChange={(v) => setCreate({ ...create, fmcBpsAnnual: v })} type="number" /><Field label="Benchmark" value={create.benchmark} onChange={(v) => setCreate({ ...create, benchmark: v })} />
        <Field label="Composition" value={create.composition} onChange={(v) => setCreate({ ...create, composition: v })} /><Field label="Valuation date" value={create.valuationDate} onChange={(v) => setCreate({ ...create, valuationDate: v })} type="date" /><Field label="Gross assets" value={create.grossAssets} onChange={(v) => setCreate({ ...create, grossAssets: v })} /><Field label="Liabilities" value={create.liabilities} onChange={(v) => setCreate({ ...create, liabilities: v })} /><Field label="Units" value={create.units} onChange={(v) => setCreate({ ...create, units: v })} />
        <label style={{ fontSize: 12 }}><input type="checkbox" checked={create.shariahScreened} onChange={(e) => setCreate({ ...create, shariahScreened: e.target.checked })} /> Shariah-screened fund</label>
      </div>
      <button style={{ ...button, marginTop: 10 }} disabled={operation.busy} onClick={() => operation.run(() => api('/fund-management/funds/create', 'POST', {
        id: create.id, name: create.name, currency: create.currency, pricingBasis: create.pricingBasis, cutoff: create.cutoff, utcOffsetMinutes: Number(create.utcOffsetMinutes),
        weekend: create.weekend.split(',').filter(Boolean).map(Number), holidays: create.holidays.split(',').filter(Boolean), fmcBpsAnnual: Number(create.fmcBpsAnnual), benchmark: create.benchmark, shariahScreened: create.shariahScreened,
        composition: create.composition.split(',').map((row) => { const [instrumentId, weightBps] = row.split(':'); return { instrumentId: instrumentId ?? '', weightBps: Number(weightBps) }; }),
        openingValuation: { valuationDate: create.valuationDate, grossAssets: create.grossAssets, liabilities: create.liabilities, unitsInIssue: create.units, source: 'operator-opening-file' },
      }), 'Fund created and opening NAV published.')}>Create fund</button>
    </section>}

    {configure && <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit,minmax(320px,1fr))' }}>
      <section className="card"><h3>Descriptive fund update</h3><p>Names and benchmarks can change; economic terms are rejected once NAV history exists.</p><div style={formGrid}><Field label="Fund name" value={update.name} onChange={(v) => setUpdate({ ...update, name: v })} /><Field label="Benchmark" value={update.benchmark} onChange={(v) => setUpdate({ ...update, benchmark: v })} /></div><button style={{ ...button, marginTop: 10 }} disabled={operation.busy || !selected} onClick={() => operation.run(() => api('/fund-management/funds/update', 'POST', { id: selected, ...update }), 'Fund details updated.')}>Update fund</button></section>
      <section className="card"><h3>Fund lifecycle</h3><p>Closing is terminal. Suspension prevents further valuation publication.</p><div style={formGrid}><SelectField label="Status" value={lifecycle.status} onChange={(v) => setLifecycle({ ...lifecycle, status: v as FundManagementStatus })}><option value="active">active</option><option value="suspended">suspended</option><option value="closed">closed</option></SelectField><Field label="Reason" value={lifecycle.reason} onChange={(v) => setLifecycle({ ...lifecycle, reason: v })} /></div><button style={{ ...button, marginTop: 10 }} disabled={operation.busy || !selected} onClick={() => operation.run(() => api('/fund-management/funds/status', 'POST', { fundId: selected, ...lifecycle }), 'Fund status recorded.')}>Set status</button></section>
    </div>}

    {operate && <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit,minmax(320px,1fr))' }}>
      <section className="card"><h3>Register instrument</h3><div style={formGrid}><Field label="Instrument ID" value={instrument.id} onChange={(v) => setInstrument({ ...instrument, id: v })} /><Field label="Name" value={instrument.name} onChange={(v) => setInstrument({ ...instrument, name: v })} /><Field label="Asset class" value={instrument.assetClass} onChange={(v) => setInstrument({ ...instrument, assetClass: v })} /><Field label="ISIN" value={instrument.isin} onChange={(v) => setInstrument({ ...instrument, isin: v })} /></div><label style={{ fontSize: 12 }}><input type="checkbox" checked={instrument.shariahScreened} onChange={(e) => setInstrument({ ...instrument, shariahScreened: e.target.checked })} /> Shariah-screened</label><button style={{ ...button, marginTop: 10 }} disabled={operation.busy} onClick={() => operation.run(() => api('/fund-management/instruments', 'POST', instrument), 'Instrument registered.')}>Register instrument</button></section>
      <section className="card"><h3>Record market price</h3><div style={formGrid}><Field label="Instrument" value={price.instrumentId} onChange={(v) => setPrice({ ...price, instrumentId: v })} /><Field label="Price date" value={price.asOf} onChange={(v) => setPrice({ ...price, asOf: v })} type="date" /><Field label="Price" value={price.price} onChange={(v) => setPrice({ ...price, price: v })} type="number" /><Field label="Currency" value={price.currency} onChange={(v) => setPrice({ ...price, currency: v })} /></div><button style={{ ...button, marginTop: 10 }} disabled={operation.busy} onClick={() => operation.run(() => api('/fund-management/prices', 'POST', { ...price, price: Number(price.price) }), 'Market price recorded.')}>Record price</button></section>
    </div>}

    {operate && <section className="card"><h3>Publish NAV / correction</h3><div style={formGrid}>{([['valuationDate', 'Valuation date', 'date'], ['grossAssets', 'Gross assets', 'text'], ['liabilities', 'Liabilities', 'text'], ['unitsInIssue', 'Units in issue', 'text'], ['source', 'Source file', 'text'], ['revisionOf', 'Revision of source (optional)', 'text']] as const).map(([key, label, type]) => <Field key={key} label={label} type={type} value={valuation[key]} onChange={(v) => setValuation({ ...valuation, [key]: v })} />)}</div><button style={{ ...button, marginTop: 10 }} disabled={operation.busy || !selected} onClick={() => operation.run(() => api('/fund-management/valuations', 'POST', { ...valuation, ...(valuation.revisionOf ? {} : { revisionOf: undefined }) }), 'Valuation published.')}>Publish valuation</button></section>}

    <section className="card"><h3>Ownership & instrument look-through</h3><p>Convert the selected fund’s units into exact instrument weights and exposures at the chosen valuation date.</p><div style={{ display: 'flex', gap: 8, alignItems: 'end' }}><Field label="Units owned" value={units} onChange={setUnits} /><button style={button} disabled={operation.busy || !selected} onClick={() => operation.run(async () => { const result = await api<{ rows: unknown[] }>('/fund-management/look-through', 'POST', { fundId: selected, units, valuationDate: date }); setNotice(JSON.stringify(result.rows, null, 2)); }, 'Look-through complete.')}>Look through</button></div>{notice.startsWith('[') && <pre style={{ whiteSpace: 'pre-wrap' }}>{notice}</pre>}</section>

    <section className="card wide"><h3>Reports & dashboards</h3><div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}><SelectField label="Report" value={kind} onChange={(v) => setKind(v as FundReportKind)}>{REPORTS.map((report) => <option key={report.kind} value={report.kind}>{report.title}</option>)}</SelectField><Field label="From" value={from} onChange={setFrom} type="date" /><Field label="To" value={to} onChange={setTo} type="date" /><SelectField label="Format" value={format} onChange={(v) => setFormat(v as 'csv' | 'json')}><option value="csv">CSV</option><option value="json">JSON</option></SelectField><button style={button} disabled={operation.busy} onClick={() => operation.run(() => downloadReport(), 'Report downloaded.')}>Generate & download</button></div><p>{REPORTS.find((report) => report.kind === kind)?.description}</p></section>
  </div>;
}
