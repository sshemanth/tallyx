/**
 * Report screens — Trial Balance, P&L, Balance Sheet, Stock Summary.
 *
 * These are read-only, so they are ordinary controlled React components:
 * there is no keystroke path to optimise. Data arrives pre-computed from the
 * report engines; these components only render.
 */

import { useMemo } from 'react';

import type { BalanceSheet, ProfitAndLoss } from '../../reports/financialStatements.js';
import type { StockSummary } from '../../reports/stockSummary.js';
import type { TrialBalance } from '../../reports/trialBalance.js';
import { toDecimalString } from '../../domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Shared
// ─────────────────────────────────────────────────────────────────────────

function Amount(props: { value: number; className?: string }): JSX.Element {
  const negative = props.value < 0;
  return (
    <span className={`amount ${negative ? 'negative' : ''} ${props.className ?? ''}`.trim()}>
      {toDecimalString(Math.abs(props.value))}
    </span>
  );
}

function ReportHeader(props: {
  title: string;
  subtitle: string;
  companyName: string;
}): JSX.Element {
  return (
    <header className="report-header">
      <h1>{props.title}</h1>
      <p className="report-subtitle">
        {props.companyName} · {props.subtitle}
      </p>
    </header>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Trial Balance
// ─────────────────────────────────────────────────────────────────────────

export interface TrialBalanceScreenProps {
  readonly companyName: string;
  readonly report: TrialBalance;
  readonly onBack: () => void;
  readonly onSelectLedger?: ((ledgerId: string) => void) | undefined;
}

export function TrialBalanceScreen(props: TrialBalanceScreenProps): JSX.Element {
  const { report } = props;

  return (
    <div className="report-screen">
      <ReportHeader
        title="Trial Balance"
        subtitle={`as of ${report.asOfDate}`}
        companyName={props.companyName}
      />

      <table className="report-table">
        <thead>
          <tr>
            <th>Ledger</th>
            <th>Group</th>
            <th className="num">Debit</th>
            <th className="num">Credit</th>
          </tr>
        </thead>
        <tbody>
          {report.groups.map((group) => (
            <GroupRows
              key={group.displayGroup}
              group={group}
              onSelectLedger={props.onSelectLedger}
            />
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={2}>Total</td>
            <td className="num">
              <Amount value={report.totalDebits} />
            </td>
            <td className="num">
              <Amount value={report.totalCredits} />
            </td>
          </tr>
        </tfoot>
      </table>

      <p className={`report-flag ${report.balanced ? 'ok' : 'bad'}`}>
        {report.balanced
          ? 'Balanced'
          : `Unbalanced by ${toDecimalString(report.difference)}`}
      </p>

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

function GroupRows(props: {
  group: TrialBalance['groups'][number];
  onSelectLedger?: ((ledgerId: string) => void) | undefined;
}): JSX.Element {
  return (
    <>
      <tr className="group-row">
        <td colSpan={4}>{props.group.displayGroup}</td>
      </tr>
      {props.group.rows.map((row) => (
        <tr
          key={row.ledgerId}
          className={props.onSelectLedger ? 'clickable-row' : undefined}
          onClick={() => props.onSelectLedger?.(row.ledgerId)}
        >
          <td className="indent">{row.ledgerName}</td>
          <td className="muted">{row.groupName}</td>
          <td className="num">
            {row.closingSide === 'Dr' ? <Amount value={row.closingAmount} /> : null}
          </td>
          <td className="num">
            {row.closingSide === 'Cr' ? <Amount value={row.closingAmount} /> : null}
          </td>
        </tr>
      ))}
      <tr className="subtotal-row">
        <td colSpan={2}>Subtotal</td>
        <td className="num">
          <Amount value={props.group.totalDebits} />
        </td>
        <td className="num">
          <Amount value={props.group.totalCredits} />
        </td>
      </tr>
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Profit & Loss
// ─────────────────────────────────────────────────────────────────────────

export interface ProfitAndLossScreenProps {
  readonly companyName: string;
  readonly report: ProfitAndLoss;
  readonly onBack: () => void;
  readonly onSelectLedger?: ((ledgerId: string) => void) | undefined;
}

export function ProfitAndLossScreen(props: ProfitAndLossScreenProps): JSX.Element {
  const { report } = props;

  return (
    <div className="report-screen">
      <ReportHeader
        title="Profit & Loss"
        subtitle={`${report.startDate} to ${report.endDate}`}
        companyName={props.companyName}
      />

      <table className="report-table">
        <tbody>
          <Section
            title="Direct Income"
            group={report.directIncome}
            onSelectLedger={props.onSelectLedger}
          />
          <Section
            title="Direct Expense"
            group={report.directExpense}
            onSelectLedger={props.onSelectLedger}
          />
          <tr className="total-row">
            <td>Gross Profit</td>
            <td className="num">
              <Amount value={report.grossProfit} />
            </td>
          </tr>

          <Section
            title="Indirect Income"
            group={report.indirectIncome}
            onSelectLedger={props.onSelectLedger}
          />
          <Section
            title="Indirect Expense"
            group={report.indirectExpense}
            onSelectLedger={props.onSelectLedger}
          />

          <tr className="total-row">
            <td>Operating Profit</td>
            <td className="num">
              <Amount value={report.operatingProfit} />
            </td>
          </tr>
          <tr className="grand-total-row">
            <td>Net {report.isLoss ? 'Loss' : 'Profit'}</td>
            <td className="num">
              <Amount value={report.netProfit} />
            </td>
          </tr>
        </tbody>
      </table>

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

function Section(props: {
  title: string;
  group: ProfitAndLoss['directIncome'];
  onSelectLedger?: ((ledgerId: string) => void) | undefined;
}): JSX.Element {
  if (props.group.lines.length === 0) return <></>;
  return (
    <>
      <tr className="group-row">
        <td colSpan={2}>{props.title}</td>
      </tr>
      {props.group.lines.map((line) => (
        <tr
          key={line.ledgerId}
          className={props.onSelectLedger ? 'clickable-row' : undefined}
          onClick={() => props.onSelectLedger?.(line.ledgerId)}
        >
          <td className="indent">{line.ledgerName}</td>
          <td className="num">
            <Amount value={line.amount} />
          </td>
        </tr>
      ))}
      <tr className="subtotal-row">
        <td>Total {props.title}</td>
        <td className="num">
          <Amount value={props.group.total} />
        </td>
      </tr>
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Balance Sheet
// ─────────────────────────────────────────────────────────────────────────

export interface BalanceSheetScreenProps {
  readonly companyName: string;
  readonly report: BalanceSheet;
  readonly onBack: () => void;
  readonly onSelectLedger?: ((ledgerId: string) => void) | undefined;
}

export function BalanceSheetScreen(props: BalanceSheetScreenProps): JSX.Element {
  const { report } = props;

  return (
    <div className="report-screen">
      <ReportHeader
        title="Balance Sheet"
        subtitle={`as of ${report.asOfDate}`}
        companyName={props.companyName}
      />

      <div className="balance-columns">
        <div className="balance-column">
          <h2>Assets</h2>
          <table className="report-table">
            <tbody>
              <BsSection
                title="Fixed Assets"
                group={report.fixedAssets}
                onSelectLedger={props.onSelectLedger}
              />
              <BsSection
                title="Investments"
                group={report.investments}
                onSelectLedger={props.onSelectLedger}
              />
              <BsSection
                title="Current Assets"
                group={report.currentAssets}
                onSelectLedger={props.onSelectLedger}
              />
              <BsSection
                title="Loans & Advances"
                group={report.loansAndAdvances}
                onSelectLedger={props.onSelectLedger}
              />
              <tr className="grand-total-row">
                <td>Total Assets</td>
                <td className="num">
                  <Amount value={report.totalAssets} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div className="balance-column">
          <h2>Liabilities & Equity</h2>
          <table className="report-table">
            <tbody>
              <BsSection
                title="Capital"
                group={report.capital}
                onSelectLedger={props.onSelectLedger}
              />
              <BsSection
                title="Reserves & Surplus"
                group={report.reservesAndSurplus}
                onSelectLedger={props.onSelectLedger}
              />
              <tr className="subtotal-row">
                <td>Net Profit for period</td>
                <td className="num">
                  <Amount value={report.netProfitForPeriod} />
                </td>
              </tr>
              <BsSection
                title="Loans"
                group={report.loans}
                onSelectLedger={props.onSelectLedger}
              />
              <BsSection
                title="Current Liabilities"
                group={report.currentLiabilities}
                onSelectLedger={props.onSelectLedger}
              />
              <tr className="total-row">
                <td>Total Liabilities</td>
                <td className="num">
                  <Amount value={report.totalLiabilities} />
                </td>
              </tr>
              <tr className="total-row">
                <td>Total Equity</td>
                <td className="num">
                  <Amount value={report.totalEquity} />
                </td>
              </tr>
              <tr className="grand-total-row">
                <td>Liabilities + Equity</td>
                <td className="num">
                  <Amount value={report.totalLiabilitiesAndEquity} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <p className={`report-flag ${report.balanced ? 'ok' : 'bad'}`}>
        {report.balanced
          ? 'Balanced'
          : `Unbalanced by ${toDecimalString(report.difference)}`}
      </p>

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

function BsSection(props: {
  title: string;
  group: BalanceSheet['fixedAssets'];
  onSelectLedger?: ((ledgerId: string) => void) | undefined;
}): JSX.Element {
  if (props.group.lines.length === 0) return <></>;
  return (
    <>
      <tr className="group-row">
        <td colSpan={2}>{props.title}</td>
      </tr>
      {props.group.lines.map((line) => (
        <tr
          key={line.ledgerId}
          className={props.onSelectLedger ? 'clickable-row' : undefined}
          onClick={() => props.onSelectLedger?.(line.ledgerId)}
        >
          <td className="indent">{line.ledgerName}</td>
          <td className="num">
            <Amount value={line.amount} />
          </td>
        </tr>
      ))}
      <tr className="subtotal-row">
        <td>Total {props.title}</td>
        <td className="num">
          <Amount value={props.group.total} />
        </td>
      </tr>
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Stock Summary
// ─────────────────────────────────────────────────────────────────────────

export interface StockSummaryScreenProps {
  readonly companyName: string;
  readonly report: StockSummary;
  readonly onBack: () => void;
}

export function StockSummaryScreen(props: StockSummaryScreenProps): JSX.Element {
  const { report } = props;

  const rows = useMemo(() => report.items.filter((i) => i.closingQty !== 0), [report.items]);

  return (
    <div className="report-screen">
      <ReportHeader
        title="Stock Summary"
        subtitle={`as of ${report.asOfDate}`}
        companyName={props.companyName}
      />

      <table className="report-table">
        <thead>
          <tr>
            <th>Item</th>
            <th>HSN</th>
            <th className="num">Qty</th>
            <th>Unit</th>
            <th className="num">Rate</th>
            <th className="num">Value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => (
            <tr key={item.itemId}>
              <td>{item.itemName}</td>
              <td className="muted">{item.hsnSacCode ?? '—'}</td>
              <td className="num">
                <Amount value={item.closingQty} />
              </td>
              <td className="muted">{item.baseUnit}</td>
              <td className="num">
                <Amount value={item.averageRate} />
              </td>
              <td className="num">
                <Amount value={item.closingValue} />
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="grand-total-row">
            <td colSpan={5}>Total Closing Value</td>
            <td className="num">
              <Amount value={report.totalClosingValue} />
            </td>
          </tr>
        </tfoot>
      </table>

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}
