/**
 * TallyPrime Masters & Company Control screen:
 *   - Fiscal Periods & Lock / Unlock
 *   - Ledgers
 *   - Account Groups
 *   - Stock Items
 *   - Warehouses / Godowns
 *   - Cost Centres
 *   - Budgets
 *   - Tax Rates (GST slabs)
 */

import { useCallback, useEffect, useState } from 'react';
import {
  type AccountGroup,
  type BudgetMaster,
  type CostCentre,
  type FiscalPeriod,
  type Ledger,
  type StockItem,
  type TaxRateMaster,
  type Warehouse,
  api,
} from './api.js';

type MasterTab =
  | 'periods'
  | 'ledgers'
  | 'groups'
  | 'items'
  | 'warehouses'
  | 'cost-centres'
  | 'budgets'
  | 'tax-rates';

export function MastersView(props: {
  readonly ledgers: readonly Ledger[];
  readonly onRefreshMasters: () => Promise<void>;
  readonly onBack: () => void;
}): JSX.Element {
  const [tab, setTab] = useState<MasterTab>('ledgers');
  const [periods, setPeriods] = useState<FiscalPeriod[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [items, setItems] = useState<StockItem[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [costCentres, setCostCentres] = useState<CostCentre[]>([]);
  const [budgets, setBudgets] = useState<BudgetMaster[]>([]);
  const [taxRates, setTaxRates] = useState<TaxRateMaster[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [p, g, si, wh, cc, b, tr] = await Promise.all([
        api.periods(),
        api.groups(),
        api.stockItems(),
        api.warehouses(),
        api.costCentres(),
        api.budgets(),
        api.taxRates(),
      ]);
      setPeriods(p);
      setGroups(g);
      setItems(si);
      setWarehouses(wh);
      setCostCentres(cc);
      setBudgets(b);
      setTaxRates(tr);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const afterSave = async (msg: string) => {
    setError(null);
    setNotice(msg);
    await Promise.all([loadAll(), props.onRefreshMasters()]);
  };

  // ── Form state ────────────────────────────────────────────────────────
  const [ledgerName, setLedgerName] = useState('');
  const [ledgerGroupId, setLedgerGroupId] = useState('g-ca');
  const [ledgerOpeningAmt, setLedgerOpeningAmt] = useState('');
  const [ledgerOpeningSide, setLedgerOpeningSide] = useState<'Dr' | 'Cr'>('Dr');
  const [ledgerBillWise, setLedgerBillWise] = useState(false);
  const [ledgerGstin, setLedgerGstin] = useState('');
  const [ledgerInterest, setLedgerInterest] = useState('');

  const [groupName, setGroupName] = useState('');
  const [groupPrimary, setGroupPrimary] = useState<'Assets' | 'Liabilities' | 'Income' | 'Expense'>('Assets');
  const [groupSection, setGroupSection] = useState('Current Assets');

  const [itemName, setItemName] = useState('');
  const [itemUnit, setItemUnit] = useState('NOS');
  const [itemHsn, setItemHsn] = useState('');
  const [itemGst, setItemGst] = useState('18');
  const [itemMethod, setItemMethod] = useState<'FIFO' | 'Average' | 'LIFO'>('FIFO');
  const [itemReorder, setItemReorder] = useState('5');

  const [whName, setWhName] = useState('');
  const [ccName, setCcName] = useState('');
  const [ccCat, setCcCat] = useState('Department');

  const [budName, setBudName] = useState('FY26-27 Budget');
  const [budLedgerId, setBudLedgerId] = useState('l-rent');
  const [budAmt, setBudAmt] = useState('100000');

  const [trClass, setTrClass] = useState('GST-18');
  const [trLabel, setTrLabel] = useState('GST 18%');
  const [trFrom, setTrFrom] = useState('2026-04-01');
  const [trCgst, setTrCgst] = useState('9');
  const [trSgst, setTrSgst] = useState('9');
  const [trIgst, setTrIgst] = useState('18');

  const runAction = async (fn: () => Promise<void>) => {
    try {
      setError(null);
      setNotice(null);
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="report-screen">
      <header className="report-header">
        <h1>Masters & Configuration</h1>
        <p className="report-subtitle">
          Chart of Accounts, Inventory, Cost Centres, Tax Slabs & Period Lock
        </p>
      </header>

      <div className="tabs">
        {(
          [
            ['ledgers', 'Ledgers'],
            ['groups', 'Groups'],
            ['items', 'Stock Items'],
            ['warehouses', 'Godowns'],
            ['cost-centres', 'Cost Centres'],
            ['budgets', 'Budgets'],
            ['tax-rates', 'GST Rates'],
            ['periods', 'Period Lock'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`tab-btn ${tab === id ? 'active' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {error ? <div className="error-banner">{error}</div> : null}
      {notice ? <div className="ok-banner">{notice}</div> : null}

      {tab === 'periods' ? (
        <table className="report-table">
          <thead>
            <tr>
              <th>From</th>
              <th>To</th>
              <th>Status</th>
              <th>Locked By</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {periods.map((p) => (
              <tr key={p.id}>
                <td>{p.periodFrom}</td>
                <td>{p.periodTo}</td>
                <td>
                  <span className={`pill ${p.isLocked ? 'bad' : 'ok'}`}>
                    {p.isLocked ? 'Locked' : 'Open'}
                  </span>
                </td>
                <td className="muted">{p.lockedBy ?? '—'}</td>
                <td>
                  <button
                    type="button"
                    className="btn-sm"
                    onClick={() =>
                      void runAction(async () => {
                        await api.lockPeriod(p.id, { locked: !p.isLocked });
                        await afterSave(
                          p.isLocked ? 'Fiscal period reopened.' : 'Fiscal period locked.',
                        );
                      })
                    }
                  >
                    {p.isLocked ? 'Unlock Period' : 'Lock Period'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {tab === 'ledgers' ? (
        <>
          <form
            className="master-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => {
                await api.createLedger({
                  name: ledgerName,
                  groupId: ledgerGroupId,
                  openingAmount: ledgerOpeningAmt || undefined,
                  openingSide: ledgerOpeningAmt ? ledgerOpeningSide : undefined,
                  isBillWiseOn: ledgerBillWise,
                  partyGstin: ledgerGstin || undefined,
                  interestRate: ledgerInterest || undefined,
                });
                setLedgerName('');
                setLedgerOpeningAmt('');
                setLedgerGstin('');
                setLedgerInterest('');
                await afterSave('Ledger created.');
              });
            }}
          >
            <label className="field">
              <span className="field-label">Ledger Name</span>
              <input value={ledgerName} onChange={(e) => setLedgerName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Under Group</span>
              <select value={ledgerGroupId} onChange={(e) => setLedgerGroupId(e.target.value)}>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name} ({g.primary_group})
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Opening Bal</span>
              <input
                value={ledgerOpeningAmt}
                placeholder="0.00"
                onChange={(e) => setLedgerOpeningAmt(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Side</span>
              <select
                value={ledgerOpeningSide}
                onChange={(e) => setLedgerOpeningSide(e.target.value as 'Dr' | 'Cr')}
              >
                <option value="Dr">Dr</option>
                <option value="Cr">Cr</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Party GSTIN</span>
              <input
                value={ledgerGstin}
                placeholder="Optional 15-char GSTIN"
                onChange={(e) => setLedgerGstin(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Interest %</span>
              <input
                value={ledgerInterest}
                placeholder="e.g. 18"
                onChange={(e) => setLedgerInterest(e.target.value)}
              />
            </label>
            <label className="checkbox-field">
              <input
                type="checkbox"
                checked={ledgerBillWise}
                onChange={(e) => setLedgerBillWise(e.target.checked)}
              />
              Bill-wise
            </label>
            <button type="submit" className="btn-sm primary">
              + Create Ledger
            </button>
          </form>

          <table className="report-table">
            <thead>
              <tr>
                <th>Ledger</th>
                <th>Group</th>
                <th>Primary</th>
                <th>GSTIN</th>
                <th>Bill-wise</th>
                <th className="num">Opening</th>
              </tr>
            </thead>
            <tbody>
              {props.ledgers.map((l) => (
                <tr key={l.id}>
                  <td>{l.name}</td>
                  <td className="muted">{l.group_name}</td>
                  <td className="muted">{l.primary_group}</td>
                  <td className="muted">{l.party_gstin ?? '—'}</td>
                  <td>{l.is_bill_wise_on ? 'Yes' : 'No'}</td>
                  <td className="num">
                    <span className="amount">
                      {l.opening_amount} {l.opening_side ?? ''}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {tab === 'groups' ? (
        <>
          <form
            className="master-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => {
                await api.createGroup({
                  name: groupName,
                  primaryGroup: groupPrimary,
                  isRevenue: groupPrimary === 'Income' || groupPrimary === 'Expense',
                  statementSection: groupSection,
                });
                setGroupName('');
                await afterSave('Group created.');
              });
            }}
          >
            <label className="field">
              <span className="field-label">Group Name</span>
              <input value={groupName} onChange={(e) => setGroupName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Nature</span>
              <select
                value={groupPrimary}
                onChange={(e) => setGroupPrimary(e.target.value as typeof groupPrimary)}
              >
                <option value="Assets">Assets</option>
                <option value="Liabilities">Liabilities</option>
                <option value="Income">Income</option>
                <option value="Expense">Expense</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Statement Section</span>
              <select value={groupSection} onChange={(e) => setGroupSection(e.target.value)}>
                <option value="Current Assets">Current Assets</option>
                <option value="Fixed Assets">Fixed Assets</option>
                <option value="Investments">Investments</option>
                <option value="Loans & Advances">Loans & Advances</option>
                <option value="Capital">Capital</option>
                <option value="Reserves & Surplus">Reserves & Surplus</option>
                <option value="Loans">Loans</option>
                <option value="Current Liabilities">Current Liabilities</option>
                <option value="Direct Income">Direct Income</option>
                <option value="Indirect Income">Indirect Income</option>
                <option value="Direct Expense">Direct Expense</option>
                <option value="Indirect Expense">Indirect Expense</option>
              </select>
            </label>
            <button type="submit" className="btn-sm primary">
              + Create Group
            </button>
          </form>

          <table className="report-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Primary Group</th>
                <th>Statement Section</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.id}>
                  <td>{g.name}</td>
                  <td className="muted">{g.primary_group}</td>
                  <td className="muted">{g.statement_section ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {tab === 'items' ? (
        <>
          <form
            className="master-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => {
                await api.createStockItem({
                  name: itemName,
                  baseUnit: itemUnit,
                  hsnSacCode: itemHsn || undefined,
                  gstRate: itemGst || '0',
                  valuationMethod: itemMethod,
                  reorderLevel: itemReorder || '0',
                });
                setItemName('');
                setItemHsn('');
                await afterSave('Stock item created.');
              });
            }}
          >
            <label className="field">
              <span className="field-label">Item Name</span>
              <input value={itemName} onChange={(e) => setItemName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">UOM</span>
              <input value={itemUnit} onChange={(e) => setItemUnit(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">HSN/SAC</span>
              <input value={itemHsn} onChange={(e) => setItemHsn(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">GST %</span>
              <input value={itemGst} onChange={(e) => setItemGst(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Valuation</span>
              <select
                value={itemMethod}
                onChange={(e) => setItemMethod(e.target.value as typeof itemMethod)}
              >
                <option value="FIFO">FIFO</option>
                <option value="Average">Average</option>
                <option value="LIFO">LIFO</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Reorder Level</span>
              <input value={itemReorder} onChange={(e) => setItemReorder(e.target.value)} />
            </label>
            <button type="submit" className="btn-sm primary">
              + Create Item
            </button>
          </form>

          <table className="report-table">
            <thead>
              <tr>
                <th>Item</th>
                <th>UOM</th>
                <th>HSN</th>
                <th>Valuation</th>
                <th className="num">GST %</th>
                <th className="num">Reorder Level</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id}>
                  <td>{i.name}</td>
                  <td className="muted">{i.base_unit}</td>
                  <td className="muted">{i.hsn_sac_code ?? '—'}</td>
                  <td>{i.valuation_method}</td>
                  <td className="num">
                    <span className="amount">{i.gst_rate}</span>
                  </td>
                  <td className="num">
                    <span className="amount">{i.reorder_level}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {tab === 'warehouses' ? (
        <>
          <form
            className="master-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => {
                await api.createWarehouse({ name: whName });
                setWhName('');
                await afterSave('Warehouse / Godown created.');
              });
            }}
          >
            <label className="field">
              <span className="field-label">Godown / Warehouse Name</span>
              <input value={whName} onChange={(e) => setWhName(e.target.value)} required />
            </label>
            <button type="submit" className="btn-sm primary">
              + Create Godown
            </button>
          </form>

          <table className="report-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Primary</th>
              </tr>
            </thead>
            <tbody>
              {warehouses.map((w) => (
                <tr key={w.id}>
                  <td>{w.name}</td>
                  <td>{w.isPrimary ? 'Primary' : 'Secondary'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {tab === 'cost-centres' ? (
        <>
          <form
            className="master-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => {
                await api.createCostCentre({ name: ccName, category: ccCat });
                setCcName('');
                await afterSave('Cost Centre created.');
              });
            }}
          >
            <label className="field">
              <span className="field-label">Cost Centre Name</span>
              <input value={ccName} onChange={(e) => setCcName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Category</span>
              <input value={ccCat} onChange={(e) => setCcCat(e.target.value)} />
            </label>
            <button type="submit" className="btn-sm primary">
              + Create Cost Centre
            </button>
          </form>

          <table className="report-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Category</th>
              </tr>
            </thead>
            <tbody>
              {costCentres.map((c) => (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td className="muted">{c.category}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {tab === 'budgets' ? (
        <>
          <form
            className="master-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => {
                await api.createBudget({
                  name: budName,
                  periodFrom: '2026-04-01',
                  periodTo: '2027-03-31',
                  ledgerId: budLedgerId,
                  amount: budAmt,
                });
                await afterSave('Budget saved.');
              });
            }}
          >
            <label className="field">
              <span className="field-label">Budget Name</span>
              <input value={budName} onChange={(e) => setBudName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Ledger</span>
              <select value={budLedgerId} onChange={(e) => setBudLedgerId(e.target.value)}>
                {props.ledgers.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Amount</span>
              <input value={budAmt} onChange={(e) => setBudAmt(e.target.value)} required />
            </label>
            <button type="submit" className="btn-sm primary">
              + Add Budget Line
            </button>
          </form>

          <table className="report-table">
            <thead>
              <tr>
                <th>Budget</th>
                <th>Ledger</th>
                <th>Period</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {budgets.map((b) => (
                <tr key={b.id}>
                  <td>{b.name}</td>
                  <td>{b.ledgerName}</td>
                  <td className="muted">
                    {b.periodFrom} to {b.periodTo}
                  </td>
                  <td className="num">
                    <span className="amount">{b.amount}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      {tab === 'tax-rates' ? (
        <>
          <form
            className="master-form"
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(async () => {
                await api.createTaxRate({
                  taxClassId: trClass,
                  label: trLabel,
                  effectiveFrom: trFrom,
                  cgstRate: trCgst,
                  sgstRate: trSgst,
                  igstRate: trIgst,
                });
                await afterSave('Tax rate added.');
              });
            }}
          >
            <label className="field">
              <span className="field-label">Class ID</span>
              <input value={trClass} onChange={(e) => setTrClass(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Label</span>
              <input value={trLabel} onChange={(e) => setTrLabel(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Effective From</span>
              <input value={trFrom} onChange={(e) => setTrFrom(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">CGST %</span>
              <input value={trCgst} onChange={(e) => setTrCgst(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">SGST %</span>
              <input value={trSgst} onChange={(e) => setTrSgst(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">IGST %</span>
              <input value={trIgst} onChange={(e) => setTrIgst(e.target.value)} />
            </label>
            <button type="submit" className="btn-sm primary">
              + Add Rate
            </button>
          </form>

          <table className="report-table">
            <thead>
              <tr>
                <th>Class</th>
                <th>Label</th>
                <th>Effective From</th>
                <th className="num">CGST %</th>
                <th className="num">SGST %</th>
                <th className="num">IGST %</th>
              </tr>
            </thead>
            <tbody>
              {taxRates.map((t) => (
                <tr key={t.id}>
                  <td>{t.taxClassId}</td>
                  <td>{t.label}</td>
                  <td>{t.effectiveFrom}</td>
                  <td className="num">
                    <span className="amount">{t.cgstRate}</span>
                  </td>
                  <td className="num">
                    <span className="amount">{t.sgstRate}</span>
                  </td>
                  <td className="num">
                    <span className="amount">{t.igstRate}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}
