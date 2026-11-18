#!/usr/bin/env node
/**
 * CLI runner — spin up the accounting engine from a terminal.
 *
 * Wires the pieces together: SQLite, migrations 1-6, a sample company, and
 * the report engines. No Electron, no browser — this is the fastest way to
 * prove the whole stack works end to end.
 *
 * Usage:
 *   npx tsx src/cli.ts init                  create + migrate a database
 *   npx tsx src/cli.ts seed                  create a sample company and vouchers
 *   npx tsx src/cli.ts trial-balance         print a trial balance
 *   npx tsx src/cli.ts pnl                   print a profit & loss
 *   npx tsx src/cli.ts balance-sheet         print a balance sheet
 *   npx tsx src/cli.ts stock                 print a stock summary
 *   npx tsx src/cli.ts gstr1                 print a GSTR-1
 *   npx tsx src/cli.ts statement <ledger>    print an account statement
 *   npx tsx src/cli.ts demo                  init + seed + every report
 */

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import Database from 'better-sqlite3';

import { MIGRATIONS, migrate } from './db/migrations.js';
import { saveVoucher } from './db/voucherRepository.js';
import type { LedgerEntry, VoucherResult } from './domain/calculator.js';
import { fromDecimal, toDecimalString } from './domain/money.js';
import { generateAccountStatement, describeAccountStatement } from './reports/accountStatement.js';
import {
  describeBalanceSheet,
  describeProfitAndLoss,
  generateBalanceSheet,
  generateProfitAndLoss,
} from './reports/financialStatements.js';
import { describeGstr1, generateGstr1 } from './reports/gstr1.js';
import { describeStockSummary, generateStockSummary } from './reports/stockSummary.js';
import { describeTrialBalance, generateTrialBalance } from './reports/trialBalance.js';

// ─────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────

const DEFAULT_DB = resolve(process.cwd(), '.data', 'ledger.db');

function dbPath(): string {
  return process.env['LEDGER_DB'] ?? DEFAULT_DB;
}

function openDb(): Database.Database {
  const path = dbPath();
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  return db;
}

// ─────────────────────────────────────────────────────────────────────────
// Commands
// ─────────────────────────────────────────────────────────────────────────

function cmdInit(): void {
  const db = openDb();
  const result = migrate(db);
  console.log(`Database: ${dbPath()}`);
  console.log(`Schema version: ${result.currentVersion} of ${MIGRATIONS.length}`);
  console.log(
    result.applied.length > 0
      ? `Applied migrations: ${result.applied.join(', ')}`
      : 'Already up to date.',
  );
  db.close();
}

interface SeedIds {
  companyId: string;
  periodId: string;
  voucherTypeId: string;
  seriesId: string;
}

function seed(db: Database.Database): SeedIds {
  const companyId = 'demo-co';
  const periodId = 'demo-period';
  const voucherTypeId = 'demo-vt-journal';
  const seriesId = 'demo-series';
  const now = '2026-04-01T00:00:00.000Z';

  const existing = db.prepare('SELECT id FROM companies WHERE id = ?').get(companyId);
  if (existing) {
    console.log('Sample company already exists; skipping seed.');
    return { companyId, periodId, voucherTypeId, seriesId };
  }

  db.prepare(
    `INSERT INTO companies
       (id, name, financial_year_from, books_from, created_at, state_code, gstin, gst_registration_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'Regular')`,
  ).run(companyId, 'Demo Trading Co', '2026-04-01', '2026-04-01', now, '29', '29ABCDE1234F1ZW');

  db.prepare(
    `INSERT INTO fiscal_periods (id, company_id, period_from, period_to)
     VALUES (?, ?, '2026-04-01', '2027-03-31')`,
  ).run(periodId, companyId);

  db.prepare(
    `INSERT INTO voucher_types (id, company_id, name, class)
     VALUES (?, ?, 'Journal', 'Accounting')`,
  ).run(voucherTypeId, companyId);

  // A separate Sales voucher type, so GSTR-1 (which filters on
  // voucher_type.name = 'Sales') has something to report.
  const salesTypeId = 'demo-vt-sales';
  const salesSeriesId = 'demo-series-sales';
  db.prepare(
    `INSERT INTO voucher_types (id, company_id, name, class)
     VALUES (?, ?, 'Sales', 'Accounting-cum-Inventory')`,
  ).run(salesTypeId, companyId);
  db.prepare(
    `INSERT INTO series_counters
       (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
     VALUES (?, ?, ?, ?, 'Default', 'Automatic', 'INV/', '', 4, 1, 1)`,
  ).run(salesSeriesId, companyId, salesTypeId, periodId);

  db.prepare(
    `INSERT INTO series_counters
       (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
     VALUES (?, ?, ?, ?, 'Default', 'Automatic', 'JV/', '', 4, 1, 1)`,
  ).run(seriesId, companyId, voucherTypeId, periodId);

  // ── Chart of accounts ────────────────────────────────────────────────
  const insertGroup = db.prepare(
    `INSERT INTO groups (id, company_id, name, primary_group, is_revenue, statement_section)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertGroup.run('g-ca', companyId, 'Current Assets', 'Assets', 0, 'Current Assets');
  insertGroup.run('g-fa', companyId, 'Fixed Assets', 'Assets', 0, 'Fixed Assets');
  insertGroup.run('g-cap', companyId, 'Capital Account', 'Liabilities', 0, 'Capital');
  insertGroup.run('g-cl', companyId, 'Current Liabilities', 'Liabilities', 0, 'Current Liabilities');
  insertGroup.run('g-di', companyId, 'Direct Income', 'Income', 1, 'Direct Income');
  insertGroup.run('g-de', companyId, 'Direct Expense', 'Expense', 1, 'Direct Expense');
  insertGroup.run('g-ie', companyId, 'Indirect Expense', 'Expense', 0, 'Indirect Expense');

  const insertLedger = db.prepare(
    `INSERT INTO ledgers
       (id, company_id, name, group_id, opening_side, opening_amount_e4, tax_ledger_type, party_gstin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertLedger.run('l-cash', companyId, 'Cash', 'g-ca', 'Dr', fromDecimal('200000'), null, null);
  insertLedger.run('l-bank', companyId, 'Bank', 'g-ca', null, 0, null, null);
  insertLedger.run('l-debtors', companyId, 'ABC Ltd', 'g-ca', null, 0, null, '29ABCDE1234F1ZW');
  insertLedger.run('l-plant', companyId, 'Plant & Machinery', 'g-fa', null, 0, null, null);
  insertLedger.run('l-capital', companyId, 'Capital A/c', 'g-cap', 'Cr', fromDecimal('200000'), null, null);
  insertLedger.run('l-creditors', companyId, 'Supplier Co', 'g-cl', null, 0, null, null);
  insertLedger.run('l-gst', companyId, 'GST Payable', 'g-cl', null, 0, 'CGST', null);
  insertLedger.run('l-sales', companyId, 'Sales', 'g-di', null, 0, null, null);
  insertLedger.run('l-purchases', companyId, 'Purchases', 'g-de', null, 0, null, null);
  insertLedger.run('l-rent', companyId, 'Rent', 'g-ie', null, 0, null, null);

  // ── Inventory masters ────────────────────────────────────────────────
  db.prepare(
    `INSERT INTO warehouses (id, company_id, name, is_primary)
     VALUES ('wh-main', ?, 'Main Godown', 1)`,
  ).run(companyId);

  const insertItem = db.prepare(
    `INSERT INTO stock_items
       (id, company_id, name, base_unit, hsn_sac_code, gst_rate_e4, valuation_method)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insertItem.run('item-laptop', companyId, 'Laptop', 'NOS', '8471', fromDecimal('18'), 'FIFO');
  insertItem.run('item-chair', companyId, 'Office Chair', 'NOS', '9403', fromDecimal('18'), 'FIFO');

  // ── Vouchers ─────────────────────────────────────────────────────────
  const post = (
    date: string,
    lines: ReadonlyArray<readonly [string, 'Dr' | 'Cr', string]>,
    narration: string,
    kind: 'journal' | 'sales' = 'journal',
    inventory?: ReadonlyArray<{ itemId: string; qty: string; rate: string; amount: string }>,
  ): void => {
    const entries: LedgerEntry[] = lines.map(([ledgerId, side, amt]) => ({
      ledgerId,
      amount:
        side === 'Dr'
          ? { side: 'Dr' as const, value: fromDecimal(amt) }
          : { side: 'Cr' as const, value: fromDecimal(amt) },
    }));

    const result: VoucherResult = {
      lines: [],
      subtotal: 0,
      invoiceDiscount: 0,
      totalAssessable: 0,
      tax: { cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 },
      rawTotal: 0,
      roundedTotal: 0,
      roundOff: 0,
      entries,
      balanced: true,
    };

    saveVoucher(db, {
      result,
      companyId,
      voucherTypeId: kind === 'sales' ? salesTypeId : voucherTypeId,
      seriesId: kind === 'sales' ? salesSeriesId : seriesId,
      periodId,
      voucherDate: date,
      enteredBy: 'cli',
      narration,
      partyLedgerId: kind === 'sales' ? 'l-debtors' : undefined,
      placeOfSupply: kind === 'sales' ? '29' : undefined,
      now: `${date}T00:00:00.000Z`,
      inventoryEntries: inventory?.map((i) => ({
        itemId: i.itemId,
        warehouseId: 'wh-main',
        quantity: fromDecimal(i.qty),
        direction: kind === 'sales' ? ('Out' as const) : ('In' as const),
        rate: fromDecimal(i.rate),
        amount: fromDecimal(i.amount),
      })),
    });
  };

  post(
    '2026-04-05',
    [['l-purchases', 'Dr', '60000'], ['l-creditors', 'Cr', '60000']],
    'Opening stock purchase',
    'journal',
    [
      { itemId: 'item-laptop', qty: '10', rate: '5000', amount: '50000' },
      { itemId: 'item-chair', qty: '10', rate: '1000', amount: '10000' },
    ],
  );
  post(
    '2026-04-12',
    [['l-debtors', 'Dr', '118000'], ['l-sales', 'Cr', '100000'], ['l-gst', 'Cr', '18000']],
    'Sales to ABC Ltd',
    'sales',
    [{ itemId: 'item-laptop', qty: '4', rate: '12500', amount: '50000' }],
  );
  post('2026-04-18', [['l-rent', 'Dr', '12000'], ['l-cash', 'Cr', '12000']], 'April rent');
  post('2026-04-25', [['l-bank', 'Dr', '118000'], ['l-debtors', 'Cr', '118000']], 'Receipt from ABC Ltd');
  post('2026-05-02', [['l-plant', 'Dr', '75000'], ['l-bank', 'Cr', '75000']], 'Plant purchase');

  console.log('Seeded demo company with 5 vouchers.');
  return { companyId, periodId, voucherTypeId, seriesId };
}

function cmdSeed(): void {
  const db = openDb();
  migrate(db);
  seed(db);
  db.close();
}

const FY = { startDate: '2026-04-01', endDate: '2027-03-31' } as const;

function cmdTrialBalance(): void {
  const db = openDb();
  const report = generateTrialBalance(db, {
    companyId: 'demo-co',
    asOfDate: FY.endDate,
  });
  console.log(describeTrialBalance(report));
  db.close();
}

function cmdPnl(): void {
  const db = openDb();
  const report = generateProfitAndLoss(db, { companyId: 'demo-co', ...FY });
  console.log(describeProfitAndLoss(report));
  db.close();
}

function cmdBalanceSheet(): void {
  const db = openDb();
  const report = generateBalanceSheet(db, { companyId: 'demo-co', ...FY });
  console.log(describeBalanceSheet(report));
  db.close();
}

function cmdStock(): void {
  const db = openDb();
  const report = generateStockSummary(db, {
    companyId: 'demo-co',
    asOfDate: FY.endDate,
  });
  console.log(describeStockSummary(report));
  db.close();
}

function cmdGstr1(): void {
  const db = openDb();
  const report = generateGstr1(db, { companyId: 'demo-co', startDate: '2026-04-01', endDate: '2026-04-30' });
  console.log(describeGstr1(report));
  db.close();
}

function cmdStatement(ledgerId: string): void {
  const db = openDb();
  const report = generateAccountStatement(db, {
    companyId: 'demo-co',
    ledgerId,
    startDate: FY.startDate,
    endDate: FY.endDate,
  });
  console.log(describeAccountStatement(report));
  db.close();
}

function cmdDemo(): void {
  const db = openDb();
  migrate(db);
  seed(db);

  console.log('\n' + '='.repeat(72));
  console.log('TRIAL BALANCE');
  console.log('='.repeat(72));
  console.log(describeTrialBalance(generateTrialBalance(db, { companyId: 'demo-co', asOfDate: FY.endDate })));

  console.log('\n' + '='.repeat(72));
  console.log('PROFIT & LOSS');
  console.log('='.repeat(72));
  console.log(describeProfitAndLoss(generateProfitAndLoss(db, { companyId: 'demo-co', ...FY })));

  console.log('\n' + '='.repeat(72));
  console.log('BALANCE SHEET');
  console.log('='.repeat(72));
  console.log(describeBalanceSheet(generateBalanceSheet(db, { companyId: 'demo-co', ...FY })));

  console.log('\n' + '='.repeat(72));
  console.log('ACCOUNT STATEMENT — ABC Ltd');
  console.log('='.repeat(72));
  console.log(
    describeAccountStatement(
      generateAccountStatement(db, {
        companyId: 'demo-co',
        ledgerId: 'l-debtors',
        startDate: FY.startDate,
        endDate: FY.endDate,
      }),
    ),
  );

  console.log('\n' + '='.repeat(72));
  console.log('GSTR-1 — April 2026');
  console.log('='.repeat(72));
  console.log(describeGstr1(generateGstr1(db, { companyId: 'demo-co', startDate: '2026-04-01', endDate: '2026-04-30' })));

  db.close();
  console.log(`\nDatabase at ${dbPath()}`);
}

// ─────────────────────────────────────────────────────────────────────────
// Entry
// ─────────────────────────────────────────────────────────────────────────

function usage(): void {
  console.log(`Ledger CLI — clean-room accounting engine

Usage: npx tsx src/cli.ts <command>

Commands:
  init                     create and migrate the database
  seed                     create a sample company with vouchers
  trial-balance            print a trial balance
  pnl                      print a profit & loss statement
  balance-sheet            print a balance sheet
  stock                    print a stock summary
  gstr1                    print a GSTR-1 for April 2026
  statement <ledgerId>     print an account statement
  demo                     init + seed + every report

Environment:
  LEDGER_DB                database path (default: .data/ledger.db)
`);
}

function main(argv: readonly string[]): number {
  const command = argv[0];

  switch (command) {
    case 'init':
      cmdInit();
      return 0;
    case 'seed':
      cmdSeed();
      return 0;
    case 'trial-balance':
      cmdTrialBalance();
      return 0;
    case 'pnl':
      cmdPnl();
      return 0;
    case 'balance-sheet':
      cmdBalanceSheet();
      return 0;
    case 'stock':
      cmdStock();
      return 0;
    case 'gstr1':
      cmdGstr1();
      return 0;
    case 'statement': {
      const ledgerId = argv[1];
      if (!ledgerId) {
        console.error('Usage: statement <ledgerId>');
        return 1;
      }
      cmdStatement(ledgerId);
      return 0;
    }
    case 'demo':
      cmdDemo();
      return 0;
    default:
      usage();
      return command === undefined ? 0 : 1;
  }
}

process.exitCode = main(process.argv.slice(2));

export { main };
