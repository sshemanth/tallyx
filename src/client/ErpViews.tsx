/**
 * TallyPrime ERP Report, GST, Banking & Inspection Views.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  type AgingReport,
  type AuditAnchorResponse,
  type AuditLogResponse,
  type BrsReport,
  type BudgetVarianceReport,
  type Company,
  type CostCentreReport,
  type Gstr1Report,
  type Gstr3bReport,
  type InterestReport,
  type Ledger,
  type RatioAnalysisReport,
  type StockAgeingReport,
  type VoucherDetail,
  type VoucherSummary,
  type VoucherType,
  api,
} from './api.js';

// ─────────────────────────────────────────────────────────────────────────
// Shared helper
// ─────────────────────────────────────────────────────────────────────────

export function useAsync<T>(loader: () => Promise<T>, depsKey: string): {
  data: T | null;
  error: string | null;
  reload: () => void;
} {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    void (async () => {
      try {
        const res = await loader();
        if (!cancelled) setData(res);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depsKey, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, reload };
}

function downloadJson(filename: string, payload: unknown): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ─────────────────────────────────────────────────────────────────────────
// Complete GSTR-1 (all 5 statutory tables)
// ─────────────────────────────────────────────────────────────────────────

export function Gstr1View(props: { readonly onBack: () => void }): JSX.Element {
  const [startDate, setStartDate] = useState('2026-04-01');
  const [endDate, setEndDate] = useState('2026-04-30');
  const { data, error } = useAsync(
    () => api.gstr1({ startDate, endDate }),
    `gstr1:${startDate}:${endDate}`,
  );

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>GSTR-1 Outward Supplies</h1>
          <p className="report-subtitle">
            B2B, B2CL, B2CS, HSN Summary & Nil/Exempt · Supplier State {data?.supplierStateCode ?? '—'}
          </p>
        </div>
        <div className="filter-bar">
          <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
          {data ? (
            <button
              type="button"
              className="btn-sm"
              onClick={() => downloadJson(`gstr1-${startDate}-to-${endDate}.json`, data)}
            >
              Export JSON
            </button>
          ) : null}
        </div>
      </header>

      {error ? <div className="error-banner">{error}</div> : null}
      {!data ? (
        <div className="loading">Loading…</div>
      ) : (
        <>
          <h2 className="subhead">1. B2B — Registered Buyers ({data.b2b.length})</h2>
          <table className="report-table">
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Date</th>
                <th>Party</th>
                <th>GSTIN</th>
                <th>POS</th>
                <th className="num">Taxable</th>
                <th className="num">CGST</th>
                <th className="num">SGST</th>
                <th className="num">IGST</th>
                <th className="num">Invoice Val</th>
              </tr>
            </thead>
            <tbody>
              {data.b2b.length === 0 ? (
                <tr>
                  <td colSpan={10} className="muted">
                    No B2B invoices in this period.
                  </td>
                </tr>
              ) : (
                data.b2b.map((i) => (
                  <tr key={i.invoiceNumber}>
                    <td>{i.invoiceNumber}</td>
                    <td>{i.invoiceDate}</td>
                    <td>{i.recipientName}</td>
                    <td className="muted">{i.recipientGstin}</td>
                    <td className="muted">{i.placeOfSupply}</td>
                    <td className="num amount">{i.taxableValue}</td>
                    <td className="num amount">{i.cgst}</td>
                    <td className="num amount">{i.sgst}</td>
                    <td className="num amount">{i.igst}</td>
                    <td className="num amount">{i.invoiceValue}</td>
                  </tr>
                ))
              )}
            </tbody>
            <tfoot>
              <tr className="subtotal-row">
                <td colSpan={5}>B2B Total</td>
                <td className="num amount">{data.b2bTotals.taxableValue}</td>
                <td className="num amount">{data.b2bTotals.cgst}</td>
                <td className="num amount">{data.b2bTotals.sgst}</td>
                <td className="num amount">{data.b2bTotals.igst}</td>
                <td className="num amount">{data.b2bTotals.invoiceValue}</td>
              </tr>
            </tfoot>
          </table>

          <h2 className="subhead">2. B2CL — Inter-State Unregistered &gt; ₹2.5L ({data.b2cl.length})</h2>
          <table className="report-table">
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Date</th>
                <th>POS</th>
                <th className="num">Taxable</th>
                <th className="num">IGST</th>
                <th className="num">Invoice Val</th>
              </tr>
            </thead>
            <tbody>
              {data.b2cl.length === 0 ? (
                <tr>
                  <td colSpan={6} className="muted">
                    No B2CL invoices in this period.
                  </td>
                </tr>
              ) : (
                data.b2cl.map((i) => (
                  <tr key={i.invoiceNumber}>
                    <td>{i.invoiceNumber}</td>
                    <td>{i.invoiceDate}</td>
                    <td>{i.placeOfSupply}</td>
                    <td className="num amount">{i.taxableValue}</td>
                    <td className="num amount">{i.igst}</td>
                    <td className="num amount">{i.invoiceValue}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <h2 className="subhead">3. B2CS — Small / Intra-State Unregistered ({data.b2cs.length})</h2>
          <table className="report-table">
            <thead>
              <tr>
                <th>POS</th>
                <th>Supply Type</th>
                <th className="num">Rate %</th>
                <th className="num">Taxable</th>
                <th className="num">CGST</th>
                <th className="num">SGST</th>
                <th className="num">IGST</th>
              </tr>
            </thead>
            <tbody>
              {data.b2cs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted">
                    No B2CS supplies in this period.
                  </td>
                </tr>
              ) : (
                data.b2cs.map((r, idx) => (
                  <tr key={`${r.placeOfSupply}-${r.rate}-${idx}`}>
                    <td>{r.placeOfSupply}</td>
                    <td>{r.supplyType}</td>
                    <td className="num amount">{r.rate}</td>
                    <td className="num amount">{r.taxableValue}</td>
                    <td className="num amount">{r.cgst}</td>
                    <td className="num amount">{r.sgst}</td>
                    <td className="num amount">{r.igst}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <h2 className="subhead">4. HSN Summary ({data.hsn.length})</h2>
          <table className="report-table">
            <thead>
              <tr>
                <th>HSN/SAC</th>
                <th>UOM</th>
                <th className="num">Qty</th>
                <th className="num">Rate %</th>
                <th className="num">Taxable</th>
                <th className="num">CGST</th>
                <th className="num">SGST</th>
                <th className="num">IGST</th>
              </tr>
            </thead>
            <tbody>
              {data.hsn.length === 0 ? (
                <tr>
                  <td colSpan={8} className="muted">
                    No HSN lines in this period.
                  </td>
                </tr>
              ) : (
                data.hsn.map((h, idx) => (
                  <tr key={`${h.hsnSacCode}-${h.rate}-${idx}`}>
                    <td>{h.hsnSacCode}</td>
                    <td className="muted">{h.uom}</td>
                    <td className="num amount">{h.quantity}</td>
                    <td className="num amount">{h.rate}</td>
                    <td className="num amount">{h.taxableValue}</td>
                    <td className="num amount">{h.cgst}</td>
                    <td className="num amount">{h.sgst}</td>
                    <td className="num amount">{h.igst}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <h2 className="subhead">5. Nil-Rated, Exempt & Non-GST ({data.nilExempt.length})</h2>
          <table className="report-table">
            <thead>
              <tr>
                <th>POS</th>
                <th className="num">Nil-Rated</th>
                <th className="num">Exempted</th>
                <th className="num">Non-GST</th>
              </tr>
            </thead>
            <tbody>
              {data.nilExempt.length === 0 ? (
                <tr>
                  <td colSpan={4} className="muted">
                    No nil/exempt supplies in this period.
                  </td>
                </tr>
              ) : (
                data.nilExempt.map((n) => (
                  <tr key={n.placeOfSupply}>
                    <td>{n.placeOfSupply}</td>
                    <td className="num amount">{n.nilRated}</td>
                    <td className="num amount">{n.exempted}</td>
                    <td className="num amount">{n.nonGst}</td>
                  </tr>
                ))
              )}
            </tbody>
            <tfoot>
              <tr className="grand-total-row">
                <td>Grand Total ({data.totals.invoiceCount} invoices)</td>
                <td className="num amount" colSpan={3}>
                  Taxable {data.totals.taxableValue} · CGST {data.totals.cgst} · SGST {data.totals.sgst} · IGST {data.totals.igst}
                </td>
              </tr>
            </tfoot>
          </table>
        </>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// GSTR-3B
// ─────────────────────────────────────────────────────────────────────────

export function Gstr3bView(props: { readonly onBack: () => void }): JSX.Element {
  const [startDate, setStartDate] = useState('2026-04-01');
  const [endDate, setEndDate] = useState('2026-04-30');
  const { data, error } = useAsync(
    () => api.gstr3b({ startDate, endDate }),
    `gstr3b:${startDate}:${endDate}`,
  );

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>GSTR-3B Summary Return</h1>
          <p className="report-subtitle">Outward Tax Liability, Eligible ITC & Net Payable</p>
        </div>
        <div className="filter-bar">
          <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
        </div>
      </header>

      {error ? <div className="error-banner">{error}</div> : null}
      {!data ? (
        <div className="loading">Loading…</div>
      ) : (
        <table className="report-table">
          <thead>
            <tr>
              <th>Section</th>
              <th className="num">Taxable</th>
              <th className="num">CGST</th>
              <th className="num">SGST</th>
              <th className="num">IGST</th>
              <th className="num">Cess</th>
              <th className="num">Total Tax</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>3.1 Outward Taxable Supplies</td>
              <td className="num amount">{data.outwardSupplies.taxableValue}</td>
              <td className="num amount">{data.outwardSupplies.cgst}</td>
              <td className="num amount">{data.outwardSupplies.sgst}</td>
              <td className="num amount">{data.outwardSupplies.igst}</td>
              <td className="num amount">{data.outwardSupplies.cess}</td>
              <td className="num amount">{data.outwardSupplies.totalTax}</td>
            </tr>
            <tr>
              <td>4. Eligible Input Tax Credit (ITC)</td>
              <td className="num amount">{data.eligibleItc.taxableValue}</td>
              <td className="num amount">{data.eligibleItc.cgst}</td>
              <td className="num amount">{data.eligibleItc.sgst}</td>
              <td className="num amount">{data.eligibleItc.igst}</td>
              <td className="num amount">{data.eligibleItc.cess}</td>
              <td className="num amount">{data.eligibleItc.totalItc}</td>
            </tr>
            <tr className="grand-total-row">
              <td>6.1 Net Tax Payable</td>
              <td className="num muted">—</td>
              <td className="num amount">{data.netPayable.cgst}</td>
              <td className="num amount">{data.netPayable.sgst}</td>
              <td className="num amount">{data.netPayable.igst}</td>
              <td className="num amount">{data.netPayable.cess}</td>
              <td className="num amount">{data.netPayable.totalPayable}</td>
            </tr>
            <tr className="subtotal-row">
              <td>ITC Carry Forward</td>
              <td className="num muted">—</td>
              <td className="num amount">{data.itcCarryForward.cgst}</td>
              <td className="num amount">{data.itcCarryForward.sgst}</td>
              <td className="num amount">{data.itcCarryForward.igst}</td>
              <td className="num amount">{data.itcCarryForward.cess}</td>
              <td className="num amount">{data.itcCarryForward.totalCarryForward}</td>
            </tr>
          </tbody>
        </table>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Day Book & Voucher Detail / Printable Invoice
// ─────────────────────────────────────────────────────────────────────────

export function DayBookView(props: {
  readonly voucherTypes: readonly VoucherType[];
  readonly initialTypeFilter?: string | undefined;
  readonly onOpenVoucher: (voucherId: string) => void;
  readonly onBack: () => void;
}): JSX.Element {
  const [startDate, setStartDate] = useState('2026-04-01');
  const [endDate, setEndDate] = useState('2027-03-31');
  const [typeId, setTypeId] = useState(props.initialTypeFilter ?? '');
  const [includeCancelled, setIncludeCancelled] = useState(false);

  const { data, error } = useAsync(
    () =>
      api.vouchers({
        startDate,
        endDate,
        voucherTypeId: typeId || undefined,
        includeCancelled,
      }),
    `daybook:${startDate}:${endDate}:${typeId}:${includeCancelled}`,
  );

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Day Book & Voucher Register</h1>
          <p className="report-subtitle">Click any voucher to inspect, print invoice, or cancel</p>
        </div>
        <div className="filter-bar">
          <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
          <select value={typeId} onChange={(e) => setTypeId(e.target.value)}>
            <option value="">All Voucher Types</option>
            {props.voucherTypes.map((vt) => (
              <option key={vt.id} value={vt.id}>
                {vt.name}
              </option>
            ))}
          </select>
          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={includeCancelled}
              onChange={(e) => setIncludeCancelled(e.target.checked)}
            />
            Show Cancelled
          </label>
        </div>
      </header>

      {error ? <div className="error-banner">{error}</div> : null}
      {!data ? (
        <div className="loading">Loading…</div>
      ) : (
        <table className="report-table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Voucher No</th>
              <th>Type</th>
              <th>Particulars / Narration</th>
              <th>Status</th>
              <th className="num">Debit</th>
              <th className="num">Credit</th>
            </tr>
          </thead>
          <tbody>
            {data.length === 0 ? (
              <tr>
                <td colSpan={7} className="muted">
                  No vouchers found.
                </td>
              </tr>
            ) : (
              data.map((v: VoucherSummary) => (
                <tr
                  key={v.id}
                  className={`clickable-row ${v.isCancelled ? 'cancelled-row' : ''}`}
                  onClick={() => props.onOpenVoucher(v.id)}
                >
                  <td>{v.date}</td>
                  <td>{v.number ?? v.id}</td>
                  <td>{v.typeName}</td>
                  <td className="muted">{v.narration ?? v.reference ?? '—'}</td>
                  <td>
                    <span className={`pill ${v.isCancelled ? 'bad' : 'ok'}`}>
                      {v.isCancelled ? 'Cancelled' : `Rev ${v.alterId}`}
                    </span>
                  </td>
                  <td className="num amount">{v.totalDebits}</td>
                  <td className="num amount">{v.totalCredits}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

export function VoucherDetailView(props: {
  readonly voucherId: string;
  readonly company: Company | null;
  readonly onBack: () => void;
}): JSX.Element {
  const { data, error, reload } = useAsync(
    () => api.voucherDetail(props.voucherId),
    `voucher:${props.voucherId}`,
  );
  const [actionError, setActionError] = useState<string | null>(null);

  const handleCancel = async () => {
    try {
      setActionError(null);
      await api.cancelVoucher(props.voucherId);
      reload();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  };

  if (error) return <div className="error-banner">{error}</div>;
  if (!data) return <div className="loading">Loading…</div>;

  const irnPreview = `IRN-${data.id.replace(/[^a-f0-9]/gi, '').slice(0, 16).toUpperCase()}-${data.date.replace(/-/g, '')}`;

  return (
    <div className="report-screen print-surface">
      <header className="report-header row-between">
        <div>
          <h1>
            {data.typeName} · {data.number ?? data.id}
          </h1>
          <p className="report-subtitle">
            Date: {data.date} · Alter ID: {data.alterId} · Entered by {data.enteredBy}
          </p>
        </div>
        <div className="filter-bar no-print">
          <button type="button" className="btn-sm" onClick={() => window.print()}>
            Print Tax Invoice
          </button>
          {!data.isCancelled ? (
            <button type="button" className="btn-sm danger" onClick={() => void handleCancel()}>
              Cancel Voucher
            </button>
          ) : (
            <span className="pill bad">Cancelled</span>
          )}
        </div>
      </header>

      {actionError ? <div className="error-banner">{actionError}</div> : null}

      <div className="invoice-card">
        <div className="invoice-meta">
          <div>
            <strong>Supplier:</strong> {props.company?.name ?? 'Company'} (GSTIN:{' '}
            {props.company?.gstin ?? 'Unregistered'}, State {props.company?.state_code ?? '—'})
          </div>
          <div>
            <strong>Party:</strong> {data.partyName ?? '—'} · <strong>POS:</strong>{' '}
            {data.placeOfSupply ?? '—'} · <strong>Ref:</strong> {data.reference ?? '—'}
          </div>
          <div className="muted">
            <strong>e-Invoice Preview IRN:</strong> {irnPreview}
          </div>
        </div>

        {data.inventoryEntries.length > 0 ? (
          <>
            <h2 className="subhead">Inventory / Item Lines</h2>
            <table className="report-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>HSN</th>
                  <th>Dir</th>
                  <th className="num">Qty</th>
                  <th>UOM</th>
                  <th className="num">Rate</th>
                  <th className="num">GST %</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {data.inventoryEntries.map((inv, idx) => (
                  <tr key={`${inv.itemId}-${idx}`}>
                    <td>{inv.itemName}</td>
                    <td className="muted">{inv.hsnSacCode ?? '—'}</td>
                    <td>{inv.direction}</td>
                    <td className="num amount">{inv.quantity}</td>
                    <td className="muted">{inv.uom ?? 'NOS'}</td>
                    <td className="num amount">{inv.rate}</td>
                    <td className="num amount">{inv.gstRate ?? '0.0000'}</td>
                    <td className="num amount">{inv.amount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}

        <h2 className="subhead">Double-Entry Ledger Postings</h2>
        <table className="report-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Ledger</th>
              <th>Bills / Banking / Cost Centre</th>
              <th className="num">Debit</th>
              <th className="num">Credit</th>
            </tr>
          </thead>
          <tbody>
            {data.entries.map((e) => (
              <tr key={e.id}>
                <td className="muted">{e.lineNo}</td>
                <td>{e.ledgerName}</td>
                <td className="muted">
                  {e.billAllocations
                    .map((b) => `${b.billType}: ${b.billName} (${b.amount})`)
                    .join(' · ')}
                  {e.instrumentNumber ? ` Inst: ${e.instrumentNumber}` : ''}
                  {e.bankDate ? ` Cleared: ${e.bankDate}` : ''}
                  {e.costCentreId ? ` CC: ${e.costCentreId}` : ''}
                </td>
                <td className="num amount">{e.side === 'Dr' ? e.amount : ''}</td>
                <td className="num amount">{e.side === 'Cr' ? e.amount : ''}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="grand-total-row">
              <td colSpan={3}>Total ({data.balanced ? 'Balanced' : 'UNBALANCED'})</td>
              <td className="num amount">{data.totalDebits}</td>
              <td className="num amount">{data.totalCredits}</td>
            </tr>
          </tfoot>
        </table>

        {data.narration ? (
          <p className="report-subtitle">
            <strong>Narration:</strong> {data.narration}
          </p>
        ) : null}
      </div>

      <button type="button" className="no-print" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Bills Outstanding, Aging & Interest
// ─────────────────────────────────────────────────────────────────────────

export function BillsAndInterestView(props: {
  readonly ledgers: readonly Ledger[];
  readonly onBack: () => void;
}): JSX.Element {
  const billWiseLedgers = props.ledgers.filter((l) => l.is_bill_wise_on);
  const [ledgerId, setLedgerId] = useState(billWiseLedgers[0]?.id ?? 'l-debtors');
  const [asOfDate, setAsOfDate] = useState('2026-06-30');

  const aging = useAsync(
    () => api.aging(ledgerId, { asOfDate }),
    `aging:${ledgerId}:${asOfDate}`,
  );
  const interest = useAsync(
    () => api.interest(ledgerId, { asOfDate }),
    `interest:${ledgerId}:${asOfDate}`,
  );

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Bills Outstanding, Aging & Interest</h1>
          <p className="report-subtitle">Bill-by-bill aging buckets & overdue interest</p>
        </div>
        <div className="filter-bar">
          <select value={ledgerId} onChange={(e) => setLedgerId(e.target.value)}>
            {(billWiseLedgers.length > 0 ? billWiseLedgers : props.ledgers).map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          <input type="date" value={asOfDate} onChange={(e) => setAsOfDate(e.target.value)} />
        </div>
      </header>

      {aging.error ? <div className="error-banner">{aging.error}</div> : null}
      {!aging.data || !interest.data ? (
        <div className="loading">Loading…</div>
      ) : (
        <>
          <div className="kpi-grid">
            <div className="kpi-card">
              <div className="kpi-label">Total Outstanding</div>
              <div className="kpi-val amount">{aging.data.totalOutstanding}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Unallocated / Advance</div>
              <div className="kpi-val amount">{aging.data.unallocated}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Interest Rate</div>
              <div className="kpi-val amount">{interest.data.interestRatePercent}% p.a.</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Accrued Overdue Interest</div>
              <div className="kpi-val amount">{interest.data.totalInterest}</div>
            </div>
          </div>

          <h2 className="subhead">Aging Buckets</h2>
          <table className="report-table">
            <thead>
              <tr>
                {Object.keys(aging.data.buckets).map((b) => (
                  <th key={b} className="num">
                    {b} days
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                {Object.entries(aging.data.buckets).map(([b, v]) => (
                  <td key={b} className="num amount">
                    {v}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>

          <h2 className="subhead">Bill Details</h2>
          <table className="report-table">
            <thead>
              <tr>
                <th>Bill Name</th>
                <th>Bill Date</th>
                <th>Due Date</th>
                <th className="num">Original</th>
                <th className="num">Settled</th>
                <th className="num">Outstanding</th>
                <th className="num">Overdue Days</th>
                <th>Bucket</th>
                <th className="num">Interest</th>
              </tr>
            </thead>
            <tbody>
              {aging.data.bills.length === 0 ? (
                <tr>
                  <td colSpan={9} className="muted">
                    No bills for this ledger.
                  </td>
                </tr>
              ) : (
                aging.data.bills.map((b, idx) => {
                  const intRow = interest.data!.bills[idx];
                  return (
                    <tr key={b.id}>
                      <td>{b.billName}</td>
                      <td>{b.billDate}</td>
                      <td>{b.dueDate}</td>
                      <td className="num amount">{b.amount}</td>
                      <td className="num amount">{b.settled}</td>
                      <td className="num amount">{b.outstanding}</td>
                      <td className="num">{b.overdueDays}</td>
                      <td>{b.isSettled ? 'Settled' : b.bucket}</td>
                      <td className="num amount">{intRow?.interest ?? '0.0000'}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Bank Reconciliation Statement (BRS)
// ─────────────────────────────────────────────────────────────────────────

export function BrsView(props: {
  readonly ledgers: readonly Ledger[];
  readonly onBack: () => void;
}): JSX.Element {
  const bankLedgers = props.ledgers.filter((l) => /bank|cash/i.test(l.name));
  const [ledgerId, setLedgerId] = useState(
    bankLedgers.find((l) => /bank/i.test(l.name))?.id ?? bankLedgers[0]?.id ?? 'l-bank',
  );
  const [asOfDate, setAsOfDate] = useState('2027-03-31');
  const [dates, setDates] = useState<Record<string, string>>({});
  const [opError, setOpError] = useState<string | null>(null);

  const { data, error, reload } = useAsync(
    () => api.brs(ledgerId, { asOfDate }),
    `brs:${ledgerId}:${asOfDate}`,
  );

  const handleReconcile = async (entryId: string, bankDate: string | null) => {
    try {
      setOpError(null);
      await api.reconcileBank({ entryId, bankDate });
      reload();
    } catch (e) {
      setOpError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Bank Reconciliation Statement (BRS)</h1>
          <p className="report-subtitle">Reconcile cheque / instrument clearing dates against bank statement</p>
        </div>
        <div className="filter-bar">
          <select value={ledgerId} onChange={(e) => setLedgerId(e.target.value)}>
            {(bankLedgers.length > 0 ? bankLedgers : props.ledgers).map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          <input type="date" value={asOfDate} onChange={(e) => setAsOfDate(e.target.value)} />
        </div>
      </header>

      {error || opError ? <div className="error-banner">{error ?? opError}</div> : null}
      {!data ? (
        <div className="loading">Loading…</div>
      ) : (
        <>
          <div className="kpi-grid">
            <div className="kpi-card">
              <div className="kpi-label">Balance as per Company Books</div>
              <div className="kpi-val amount">{data.bookBalance}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Amounts not reflected (Dr Deposits)</div>
              <div className="kpi-val amount">{data.unreconciledDeposits}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Amounts not reflected (Cr Payments)</div>
              <div className="kpi-val amount">{data.unreconciledPayments}</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Balance as per Bank</div>
              <div className="kpi-val amount">{data.bankBalance}</div>
            </div>
          </div>

          <table className="report-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Voucher</th>
                <th>Type</th>
                <th>Inst No</th>
                <th className="num">Debit</th>
                <th className="num">Credit</th>
                <th>Bank Date</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {data.entries.map((e) => {
                const draftDate = dates[e.entryId] ?? e.bankDate ?? e.voucherDate;
                return (
                  <tr key={e.entryId}>
                    <td>{e.voucherDate}</td>
                    <td>{e.voucherNumber}</td>
                    <td>{e.voucherTypeName}</td>
                    <td className="muted">{e.instrumentNumber ?? '—'}</td>
                    <td className="num amount">{e.side === 'Dr' ? e.amount : ''}</td>
                    <td className="num amount">{e.side === 'Cr' ? e.amount : ''}</td>
                    <td>
                      <input
                        type="date"
                        className="inline-date"
                        value={draftDate}
                        onChange={(ev) =>
                          setDates((prev) => ({ ...prev, [e.entryId]: ev.target.value }))
                        }
                      />
                    </td>
                    <td>
                      {e.reconciled ? (
                        <button
                          type="button"
                          className="btn-sm"
                          onClick={() => void handleReconcile(e.entryId, null)}
                        >
                          Unreconcile
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn-sm primary"
                          onClick={() => void handleReconcile(e.entryId, draftDate)}
                        >
                          Mark Cleared
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Stock Ageing & Reorder Status
// ─────────────────────────────────────────────────────────────────────────

export function StockAgeingView(props: { readonly onBack: () => void }): JSX.Element {
  const [asOfDate, setAsOfDate] = useState('2026-06-30');
  const { data, error } = useAsync(
    () => api.stockAgeing({ asOfDate }),
    `stock-ageing:${asOfDate}`,
  );

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Stock Ageing & Reorder Status</h1>
          <p className="report-subtitle">Cost-layer age analysis and minimum reorder alerts</p>
        </div>
        <div className="filter-bar">
          <input type="date" value={asOfDate} onChange={(e) => setAsOfDate(e.target.value)} />
        </div>
      </header>

      {error ? <div className="error-banner">{error}</div> : null}
      {!data ? (
        <div className="loading">Loading…</div>
      ) : (
        <table className="report-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">Closing Qty</th>
              <th className="num">Value</th>
              <th className="num">0–30d</th>
              <th className="num">31–60d</th>
              <th className="num">61–90d</th>
              <th className="num">90+d</th>
              <th className="num">Reorder Lvl</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((i) => (
              <tr key={i.itemId}>
                <td>
                  {i.itemName} <span className="muted">({i.baseUnit})</span>
                </td>
                <td className="num amount">{i.closingQty}</td>
                <td className="num amount">{i.closingValue}</td>
                <td className="num amount">{i.qty0To30}</td>
                <td className="num amount">{i.qty31To60}</td>
                <td className="num amount">{i.qty61To90}</td>
                <td className="num amount">{i.qty90Plus}</td>
                <td className="num amount">{i.reorderLevel}</td>
                <td>
                  {i.needsReorder ? (
                    <span className="pill bad">REORDER (-{i.reorderShortfall})</span>
                  ) : (
                    <span className="pill ok">OK</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Cost Centres & Budget Variance
// ─────────────────────────────────────────────────────────────────────────

export function CostCentresAndBudgetsView(props: { readonly onBack: () => void }): JSX.Element {
  const cc = useAsync(() => api.costCentreReport(), 'cc');
  const bv = useAsync(() => api.budgetVariance(), 'bv');

  return (
    <div className="report-screen">
      <header className="report-header">
        <h1>Cost Centres & Budget Variance</h1>
        <p className="report-subtitle">Departmental breakup and budget vs actual comparison</p>
      </header>

      {cc.error || bv.error ? <div className="error-banner">{cc.error ?? bv.error}</div> : null}
      {!cc.data || !bv.data ? (
        <div className="loading">Loading…</div>
      ) : (
        <>
          <h2 className="subhead">Cost Centre Breakup</h2>
          <table className="report-table">
            <thead>
              <tr>
                <th>Cost Centre</th>
                <th>Category</th>
                <th className="num">Credits / Income</th>
                <th className="num">Debits / Expense</th>
                <th className="num">Net Contribution</th>
              </tr>
            </thead>
            <tbody>
              {cc.data.costCentres.map((c) => (
                <tr key={c.costCentreId}>
                  <td>{c.name}</td>
                  <td className="muted">{c.category}</td>
                  <td className="num amount">{c.totalIncome}</td>
                  <td className="num amount">{c.totalExpense}</td>
                  <td className="num amount">{c.netContribution}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="grand-total-row">
                <td colSpan={2}>Total</td>
                <td className="num amount">{cc.data.totalIncome}</td>
                <td className="num amount">{cc.data.totalExpense}</td>
                <td className="num amount">{cc.data.netContribution}</td>
              </tr>
            </tfoot>
          </table>

          <h2 className="subhead">Budget Variance</h2>
          <table className="report-table">
            <thead>
              <tr>
                <th>Budget</th>
                <th>Ledger</th>
                <th>Group</th>
                <th className="num">Budget</th>
                <th className="num">Actual</th>
                <th className="num">Variance</th>
                <th className="num">Utilization %</th>
              </tr>
            </thead>
            <tbody>
              {bv.data.rows.map((r) => (
                <tr key={r.budgetId}>
                  <td>{r.budgetName}</td>
                  <td>{r.ledgerName}</td>
                  <td className="muted">{r.primaryGroup}</td>
                  <td className="num amount">{r.budgetAmount}</td>
                  <td className="num amount">{r.actualAmount}</td>
                  <td className="num amount">{r.variance}</td>
                  <td className="num amount">{r.utilizationPercent}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Financial Ratio Analysis
// ─────────────────────────────────────────────────────────────────────────

export function RatioAnalysisView(props: { readonly onBack: () => void }): JSX.Element {
  const { data, error } = useAsync(() => api.ratios(), 'ratios');

  if (error) return <div className="error-banner">{error}</div>;
  if (!data) return <div className="loading">Loading…</div>;

  const rows: ReadonlyArray<[string, string, string]> = [
    ['Working Capital', data.workingCapital, 'Current Assets − Current Liabilities'],
    ['Cash & Bank Balance', data.cashAndBankBalance, 'Liquid cash & bank accounts'],
    ['Closing Stock Value', data.closingStockValue, 'FIFO/Average inventory valuation'],
    ['Current Ratio', `${data.currentRatio} : 1`, 'Current Assets / Current Liabilities'],
    ['Quick Ratio', `${data.quickRatio} : 1`, '(Current Assets − Stock) / Current Liabilities'],
    ['Debt / Equity Ratio', `${data.debtEquityRatio} : 1`, 'Total Liabilities / Total Equity'],
    ['Gross Profit Margin', `${data.grossProfitMarginPct}%`, 'Gross Profit / Total Income'],
    ['Net Profit Margin', `${data.netProfitMarginPct}%`, 'Net Profit / Total Income'],
    ['Return on Working Capital', `${data.returnOnWorkingCapitalPct}%`, 'Net Profit / Working Capital'],
  ];

  return (
    <div className="report-screen">
      <header className="report-header">
        <h1>Financial Ratio Analysis</h1>
        <p className="report-subtitle">
          {data.startDate} to {data.endDate}
        </p>
      </header>

      <table className="report-table">
        <thead>
          <tr>
            <th>Ratio / Metric</th>
            <th className="num">Value</th>
            <th>Formula / Basis</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, val, desc]) => (
            <tr key={label}>
              <td>{label}</td>
              <td className="num amount">{val}</td>
              <td className="muted">{desc}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Edit Log / SHA-256 Hash-Chain Audit Viewer
// ─────────────────────────────────────────────────────────────────────────

export function AuditLogView(props: { readonly onBack: () => void }): JSX.Element {
  const { data, error, reload } = useAsync(() => api.auditLog(), 'audit-log');
  const anchorsQuery = useAsync<AuditAnchorResponse>(() => api.auditAnchors(), 'audit-anchors');
  const [anchoring, setAnchoring] = useState(false);
  const [anchorMsg, setAnchorMsg] = useState<string | null>(null);
  const [anchorErr, setAnchorErr] = useState<string | null>(null);

  async function handleCreateAnchor(): Promise<void> {
    try {
      setAnchoring(true);
      setAnchorErr(null);
      setAnchorMsg(null);
      const res = await api.createAuditAnchor();
      setAnchorMsg(
        `Anchored ${res.anchor.totalEntries} entries (${res.anchor.headEntryHash.slice(0, 14)}…)${
          res.anchor.storageUri ? ` → ${res.anchor.storageUri}` : ''
        }`,
      );
      anchorsQuery.reload();
    } catch (e) {
      setAnchorErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAnchoring(false);
    }
  }

  if (error) return <div className="error-banner">{error}</div>;
  if (!data) return <div className="loading">Loading…</div>;

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Edit Log & WORM Cryptographic Anchoring</h1>
          <p className="report-subtitle">
            Append-only SHA-256 hash chain ({data.totalEntries} entries) + HMAC/GCS WORM anchors
          </p>
        </div>
        <div className="filter-bar">
          <button
            type="button"
            className="btn-sm primary"
            disabled={anchoring}
            onClick={() => void handleCreateAnchor()}
          >
            {anchoring ? 'Anchoring…' : 'Create WORM Anchor'}
          </button>
          <button
            type="button"
            className="btn-sm"
            onClick={() => {
              reload();
              anchorsQuery.reload();
            }}
          >
            Re-verify Chain
          </button>
        </div>
      </header>

      {anchorMsg ? <div className="ok-banner">{anchorMsg}</div> : null}
      {anchorErr ? <div className="error-banner">{anchorErr}</div> : null}

      <p className={`report-flag ${data.valid ? 'ok' : 'bad'}`}>
        {data.valid
          ? 'Hash Chain Integrity Verified — Zero Tampering Detected'
          : `Chain Broken at Entry ${data.brokenAtId ?? 'unknown'}`}
      </p>

      {anchorsQuery.data ? (
        <p className={`report-flag ${anchorsQuery.data.anchorsValid ? 'ok' : 'bad'}`}>
          {anchorsQuery.data.anchors.length === 0
            ? 'No WORM Anchors recorded yet — click Create WORM Anchor to checkpoint head hash'
            : anchorsQuery.data.anchorsValid
              ? `WORM Anchor Verification Passed (${anchorsQuery.data.anchors.length} anchor(s))`
              : `WORM Anchor Mismatch at ${anchorsQuery.data.brokenAnchorId ?? 'unknown'}`}
        </p>
      ) : anchorsQuery.error ? (
        <div className="error-banner">{anchorsQuery.error}</div>
      ) : null}

      {anchorsQuery.data && anchorsQuery.data.anchors.length > 0 ? (
        <>
          <h3 className="subhead">WORM Checkpoints (HMAC-SHA256 / Cloud Storage Retention)</h3>
          <table className="report-table">
            <thead>
              <tr>
                <th>Anchored At</th>
                <th className="num">Entries</th>
                <th>Head Hash</th>
                <th>Signature</th>
                <th>WORM URI</th>
              </tr>
            </thead>
            <tbody>
              {anchorsQuery.data.anchors.map((a) => (
                <tr key={a.id}>
                  <td className="muted">{a.anchoredAt}</td>
                  <td className="num">{a.totalEntries}</td>
                  <td className="muted amount">{a.headEntryHash.slice(0, 18)}…</td>
                  <td className="muted amount">{a.anchorSignature.slice(0, 18)}…</td>
                  <td className="muted">{a.storageUri ?? 'Local SQLite / Cloud SQL Anchor'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      <h3 className="subhead">Append-Only Edit Log</h3>
      <table className="report-table">
        <thead>
          <tr>
            <th>Timestamp</th>
            <th>Entity</th>
            <th>Action</th>
            <th>Alter ID</th>
            <th>Actor</th>
            <th>Entry Hash (SHA-256)</th>
          </tr>
        </thead>
        <tbody>
          {data.entries.map((e) => (
            <tr key={e.id}>
              <td className="muted">{e.occurredAt}</td>
              <td>{e.entityId.slice(0, 12)}</td>
              <td>{e.action.toUpperCase()}</td>
              <td>{e.alterId}</td>
              <td>{e.actorId}</td>
              <td className="muted amount">{e.entryHash.slice(0, 20)}…</td>
            </tr>
          ))}
        </tbody>
      </table>

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}
