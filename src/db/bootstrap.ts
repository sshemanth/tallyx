/**
 * Shared database bootstrap and demo seed.
 *
 * Extracted from the CLI so the server and the CLI use the same seed and
 * the same migration path. Two copies of seed data drift; one does not.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import Database from 'better-sqlite3';

import { migrate } from './migrations.js';
import { ensureDemoGoldData } from './companyService.js';
import {
  type BillAllocationInput,
  type LedgerEntryMetaInput,
  type PersistedVoucher,
  saveVoucher,
} from './voucherRepository.js';
import type { LedgerEntry, VoucherResult } from '../domain/calculator.js';
import { fromDecimal } from '../domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Connection
// ─────────────────────────────────────────────────────────────────────────

export const DEFAULT_DB_PATH = resolve(process.cwd(), '.data', 'ledger.db');

export function resolveDbPath(): string {
  return process.env['LEDGER_DB'] ?? DEFAULT_DB_PATH;
}

/** Open the database, creating the directory and applying migrations. */
export function openDatabase(path: string = resolveDbPath()): Database.Database {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

// ─────────────────────────────────────────────────────────────────────────
// Demo seed
// ─────────────────────────────────────────────────────────────────────────

export const DEMO_COMPANY_ID = 'demo-co';
export const DEMO_PERIOD_ID = 'demo-period';

export interface SeedResult {
  readonly companyId: string;
  readonly created: boolean;
}

/**
 * Seed the demo company on boot, except in production.
 *
 * The demo seed creates well-known accounts with published passwords. That is
 * useful locally and dangerous on a public deployment, so production starts
 * with an empty database and real sign-ups only.
 */
export function maybeSeedDemoOnStartup(
  db: Database.Database,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (env['NODE_ENV'] === 'production') return false;
  const rowCount = (db.prepare('SELECT COUNT(*) AS c FROM companies').get() as { c: number }).c;
  if (rowCount > 0) return false;
  seedDemoCompany(db);
  return true;
}

interface VoucherTypeSeed {
  readonly id: string;
  readonly seriesId: string;
  readonly name: string;
  readonly class: 'Accounting' | 'Inventory' | 'Accounting-cum-Inventory';
  readonly prefix: string;
}

const DEMO_VOUCHER_TYPES: readonly VoucherTypeSeed[] = [
  { id: 'demo-vt-contra', seriesId: 'demo-series-contra', name: 'Contra', class: 'Accounting', prefix: 'CN/' },
  { id: 'demo-vt-payment', seriesId: 'demo-series-payment', name: 'Payment', class: 'Accounting', prefix: 'PAY/' },
  { id: 'demo-vt-receipt', seriesId: 'demo-series-receipt', name: 'Receipt', class: 'Accounting', prefix: 'RCT/' },
  { id: 'demo-vt-journal', seriesId: 'demo-series', name: 'Journal', class: 'Accounting', prefix: 'JV/' },
  { id: 'demo-vt-sales', seriesId: 'demo-series-sales', name: 'Sales', class: 'Accounting-cum-Inventory', prefix: 'INV/' },
  { id: 'demo-vt-purchase', seriesId: 'demo-series-purchase', name: 'Purchase', class: 'Accounting-cum-Inventory', prefix: 'PUR/' },
  { id: 'demo-vt-credit-note', seriesId: 'demo-series-credit-note', name: 'Credit Note', class: 'Accounting-cum-Inventory', prefix: 'CRN/' },
  { id: 'demo-vt-debit-note', seriesId: 'demo-series-debit-note', name: 'Debit Note', class: 'Accounting-cum-Inventory', prefix: 'DBN/' },
  { id: 'demo-vt-sales-order', seriesId: 'demo-series-sales-order', name: 'Sales Order', class: 'Inventory', prefix: 'SO/' },
  { id: 'demo-vt-purchase-order', seriesId: 'demo-series-purchase-order', name: 'Purchase Order', class: 'Inventory', prefix: 'PO/' },
  { id: 'demo-vt-delivery-note', seriesId: 'demo-series-delivery-note', name: 'Delivery Note', class: 'Inventory', prefix: 'DLV/' },
  { id: 'demo-vt-receipt-note', seriesId: 'demo-series-receipt-note', name: 'Receipt Note', class: 'Inventory', prefix: 'GRN/' },
];

/** Ensure all standard TallyPrime masters, series, and tax rates exist for the demo company. */
function ensureDemoMasters(db: Database.Database, companyId: string, periodId: string): void {
  const insertVt = db.prepare(
    `INSERT OR IGNORE INTO voucher_types (id, company_id, name, class)
     VALUES (?, ?, ?, ?)`,
  );
  const insertSeries = db.prepare(
    `INSERT OR IGNORE INTO series_counters
       (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
     VALUES (?, ?, ?, ?, 'Default', 'Automatic', ?, '', 4, 1, 1)`,
  );
  for (const vt of DEMO_VOUCHER_TYPES) {
    insertVt.run(vt.id, companyId, vt.name, vt.class);
    insertSeries.run(vt.seriesId, companyId, vt.id, periodId, vt.prefix);
  }

  // Chart of accounts groups
  const insertGroup = db.prepare(
    `INSERT OR IGNORE INTO groups (id, company_id, name, primary_group, is_revenue, statement_section)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertGroup.run('g-ca', companyId, 'Current Assets', 'Assets', 0, 'Current Assets');
  insertGroup.run('g-fa', companyId, 'Fixed Assets', 'Assets', 0, 'Fixed Assets');
  insertGroup.run('g-cap', companyId, 'Capital Account', 'Liabilities', 0, 'Capital');
  insertGroup.run('g-cl', companyId, 'Current Liabilities', 'Liabilities', 0, 'Current Liabilities');
  insertGroup.run('g-di', companyId, 'Direct Income', 'Income', 1, 'Direct Income');
  insertGroup.run('g-ii', companyId, 'Indirect Income', 'Income', 0, 'Indirect Income');
  insertGroup.run('g-de', companyId, 'Direct Expense', 'Expense', 1, 'Direct Expense');
  insertGroup.run('g-ie', companyId, 'Indirect Expense', 'Expense', 0, 'Indirect Expense');

  // Ledgers
  const insertLedger = db.prepare(
    `INSERT OR IGNORE INTO ledgers
       (id, company_id, name, group_id, opening_side, opening_amount_e4,
        is_bill_wise_on, is_cost_centres_on, credit_period_days, credit_limit_e4, interest_rate_e4,
        tax_ledger_type, party_gstin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertLedger.run('l-cash', companyId, 'Cash', 'g-ca', 'Dr', fromDecimal('200000'), 0, 0, 0, 0, 0, null, null);
  insertLedger.run('l-bank', companyId, 'Bank', 'g-ca', null, 0, 0, 0, 0, 0, 0, null, null);
  insertLedger.run(
    'l-debtors',
    companyId,
    'ABC Ltd',
    'g-ca',
    null,
    0,
    1,
    0,
    15,
    fromDecimal('500000'),
    fromDecimal('18'),
    null,
    '29ABCDE1234F1ZW',
  );
  insertLedger.run(
    'l-interstate',
    companyId,
    'Mumbai Traders',
    'g-ca',
    null,
    0,
    1,
    0,
    30,
    fromDecimal('500000'),
    fromDecimal('18'),
    null,
    '27ABCDE1234F1Z0',
  );
  insertLedger.run('l-consumer', companyId, 'Walk-in Consumer', 'g-ca', null, 0, 0, 0, 0, 0, 0, null, null);
  insertLedger.run('l-plant', companyId, 'Plant & Machinery', 'g-fa', null, 0, 0, 0, 0, 0, 0, null, null);
  insertLedger.run('l-capital', companyId, 'Capital A/c', 'g-cap', 'Cr', fromDecimal('200000'), 0, 0, 0, 0, 0, null, null);
  insertLedger.run(
    'l-creditors',
    companyId,
    'Supplier Co',
    'g-cl',
    null,
    0,
    1,
    0,
    15,
    fromDecimal('500000'),
    fromDecimal('18'),
    null,
    '29ABCDE1234F1ZW',
  );
  insertLedger.run('l-gst', companyId, 'GST Payable', 'g-cl', null, 0, 0, 0, 0, 0, 0, 'CGST', null);
  insertLedger.run('l-cgst', companyId, 'CGST', 'g-cl', null, 0, 0, 0, 0, 0, 0, 'CGST', null);
  insertLedger.run('l-sgst', companyId, 'SGST', 'g-cl', null, 0, 0, 0, 0, 0, 0, 'SGST', null);
  insertLedger.run('l-igst', companyId, 'IGST', 'g-cl', null, 0, 0, 0, 0, 0, 0, 'IGST', null);
  insertLedger.run('l-cess', companyId, 'Cess', 'g-cl', null, 0, 0, 0, 0, 0, 0, 'Cess', null);
  insertLedger.run('l-sales', companyId, 'Sales', 'g-di', null, 0, 0, 1, 0, 0, 0, null, null);
  insertLedger.run('l-interest', companyId, 'Interest Received', 'g-ii', null, 0, 0, 0, 0, 0, 0, null, null);
  insertLedger.run('l-purchases', companyId, 'Purchases', 'g-de', null, 0, 0, 1, 0, 0, 0, null, null);
  insertLedger.run('l-rent', companyId, 'Rent', 'g-ie', null, 0, 0, 1, 0, 0, 0, null, null);
  insertLedger.run('l-roundoff', companyId, 'Round Off', 'g-ie', null, 0, 0, 0, 0, 0, 0, null, null);

  // Backfill bill-wise / interest attributes if an older seed already existed
  db.prepare(
    `UPDATE ledgers
     SET is_bill_wise_on = 1, credit_period_days = 15, credit_limit_e4 = ?, interest_rate_e4 = ?
     WHERE id IN ('l-debtors', 'l-creditors') AND company_id = ?`,
  ).run(fromDecimal('500000'), fromDecimal('18'), companyId);

  // Warehouses
  const insertWh = db.prepare(
    `INSERT OR IGNORE INTO warehouses (id, company_id, name, is_primary)
     VALUES (?, ?, ?, ?)`,
  );
  insertWh.run('wh-main', companyId, 'Main Godown', 1);
  insertWh.run('wh-branch', companyId, 'Branch Godown', 0);

  // Stock items
  const insertItem = db.prepare(
    `INSERT OR IGNORE INTO stock_items
       (id, company_id, name, base_unit, hsn_sac_code, gst_rate_e4, valuation_method, reorder_level_e4)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertItem.run('item-laptop', companyId, 'Laptop', 'NOS', '8471', fromDecimal('18'), 'FIFO', fromDecimal('8'));
  insertItem.run('item-chair', companyId, 'Office Chair', 'NOS', '9403', fromDecimal('18'), 'FIFO', fromDecimal('5'));
  db.prepare(`UPDATE stock_items SET reorder_level_e4 = ? WHERE id = 'item-laptop' AND reorder_level_e4 = 0`).run(
    fromDecimal('8'),
  );
  db.prepare(`UPDATE stock_items SET reorder_level_e4 = ? WHERE id = 'item-chair' AND reorder_level_e4 = 0`).run(
    fromDecimal('5'),
  );

  // Dated GST rates
  const insertTaxRate = db.prepare(
    `INSERT OR IGNORE INTO tax_rates
       (id, company_id, tax_class_id, label, hsn_sac_code, effective_from, cgst_rate_e4, sgst_rate_e4, igst_rate_e4, cess_rate_e4)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertTaxRate.run('tr-gst5', companyId, 'GST-5', 'GST 5%', null, '2017-07-01', fromDecimal('2.5'), fromDecimal('2.5'), fromDecimal('5'), 0);
  insertTaxRate.run('tr-gst12', companyId, 'GST-12', 'GST 12%', null, '2017-07-01', fromDecimal('6'), fromDecimal('6'), fromDecimal('12'), 0);
  insertTaxRate.run('tr-gst18', companyId, 'GST-18', 'GST 18%', '8471', '2017-07-01', fromDecimal('9'), fromDecimal('9'), fromDecimal('18'), 0);
  insertTaxRate.run('tr-gst28', companyId, 'GST-28', 'GST 28%', null, '2017-07-01', fromDecimal('14'), fromDecimal('14'), fromDecimal('28'), 0);
  insertTaxRate.run('tr-exempt', companyId, 'EXEMPT', 'Exempt 0%', null, '2017-07-01', 0, 0, 0, 0);

  // Cost centres
  const insertCc = db.prepare(
    `INSERT OR IGNORE INTO cost_centres (id, company_id, name, category)
     VALUES (?, ?, ?, ?)`,
  );
  insertCc.run('cc-sales', companyId, 'Sales & Marketing', 'Department');
  insertCc.run('cc-eng', companyId, 'Engineering', 'Department');
  insertCc.run('cc-ops', companyId, 'Operations', 'Department');

  // Budgets
  const insertBudget = db.prepare(
    `INSERT OR IGNORE INTO budgets (id, company_id, name, period_from, period_to, ledger_id, amount_e4)
     VALUES (?, ?, ?, '2026-04-01', '2027-03-31', ?, ?)`,
  );
  insertBudget.run('bud-rent', companyId, 'FY26-27 Operating Budget', 'l-rent', fromDecimal('144000'));
  insertBudget.run('bud-purchases', companyId, 'FY26-27 Operating Budget', 'l-purchases', fromDecimal('300000'));
  insertBudget.run('bud-sales', companyId, 'FY26-27 Operating Budget', 'l-sales', fromDecimal('500000'));

  ensureDemoGoldData(db, companyId);
}

/**
 * Create the demo company with a chart of accounts and a rich set of
 * TallyPrime demo vouchers. Idempotent: a second call backfills any new
 * master tables without duplicating vouchers.
 */
export function seedDemoCompany(db: Database.Database): SeedResult {
  const companyId = DEMO_COMPANY_ID;
  const periodId = DEMO_PERIOD_ID;
  const now = '2026-04-01T00:00:00.000Z';

  const existing = db.prepare('SELECT id FROM companies WHERE id = ?').get(companyId);
  if (existing) {
    ensureDemoMasters(db, companyId, periodId);
    return { companyId, created: false };
  }

  db.prepare(
    `INSERT INTO companies
       (id, name, financial_year_from, books_from, created_at, state_code, gstin, gst_registration_type, is_inventory_on, is_payroll_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'Regular', 1, 1)`,
  ).run(companyId, 'Demo Trading Co', '2026-04-01', '2026-04-01', now, '29', '29ABCDE1234F1ZW');

  db.prepare(
    `INSERT INTO fiscal_periods (id, company_id, period_from, period_to)
     VALUES (?, ?, '2026-04-01', '2027-03-31')`,
  ).run(periodId, companyId);

  ensureDemoMasters(db, companyId, periodId);

  // ── Vouchers ─────────────────────────────────────────────────────────
  interface InvLine {
    itemId: string;
    qty: string;
    rate: string;
    amount: string;
    direction?: 'In' | 'Out';
    warehouseId?: string;
  }

  const seriesByType = new Map(DEMO_VOUCHER_TYPES.map((vt) => [vt.name, vt] as const));

  const post = (
    date: string,
    lines: ReadonlyArray<readonly [string, 'Dr' | 'Cr', string]>,
    narration: string,
    vtName: string,
    opts?: {
      partyLedgerId?: string;
      placeOfSupply?: string;
      reference?: string;
      inventory?: readonly InvLine[];
      billAllocations?: readonly BillAllocationInput[];
      entryMeta?: readonly (LedgerEntryMetaInput | undefined)[];
    },
  ): PersistedVoucher => {
    const vt = seriesByType.get(vtName)!;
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

    const defaultDir: 'In' | 'Out' =
      vtName === 'Sales' || vtName === 'Delivery Note' ? 'Out' : 'In';

    return saveVoucher(db, {
      result,
      companyId,
      voucherTypeId: vt.id,
      seriesId: vt.seriesId,
      periodId,
      voucherDate: date,
      enteredBy: 'seed',
      narration,
      reference: opts?.reference,
      partyLedgerId: opts?.partyLedgerId,
      placeOfSupply: opts?.placeOfSupply,
      now: `${date}T00:00:00.000Z`,
      billAllocations: opts?.billAllocations,
      entryMeta: opts?.entryMeta,
      inventoryEntries: opts?.inventory?.map((i) => ({
        itemId: i.itemId,
        warehouseId: i.warehouseId ?? 'wh-main',
        quantity: fromDecimal(i.qty),
        direction: i.direction ?? defaultDir,
        rate: fromDecimal(i.rate),
        amount: fromDecimal(i.amount),
      })),
    });
  };

  // 1. Purchase with GST ITC + stock In + Payable bill
  post(
    '2026-04-05',
    [
      ['l-purchases', 'Dr', '60000'],
      ['l-cgst', 'Dr', '5400'],
      ['l-sgst', 'Dr', '5400'],
      ['l-creditors', 'Cr', '70800'],
    ],
    'Opening stock purchase',
    'Purchase',
    {
      partyLedgerId: 'l-creditors',
      placeOfSupply: '29',
      reference: 'SUP-001',
      inventory: [
        { itemId: 'item-laptop', qty: '10', rate: '5000', amount: '50000' },
        { itemId: 'item-chair', qty: '10', rate: '1000', amount: '10000' },
      ],
      billAllocations: [
        {
          entryIndex: 3,
          billName: 'PUR-001',
          billDate: '2026-04-05',
          dueDate: '2026-04-20',
          billType: 'New Ref',
          amount: fromDecimal('70800'),
        },
      ],
      entryMeta: [{ costCentreId: 'cc-ops' }, undefined, undefined, undefined],
    },
  );

  // 2. B2B Sales #1 (will be settled by receipt)
  const inv1 = post(
    '2026-04-12',
    [
      ['l-debtors', 'Dr', '118000'],
      ['l-sales', 'Cr', '100000'],
      ['l-cgst', 'Cr', '9000'],
      ['l-sgst', 'Cr', '9000'],
    ],
    'Sales to ABC Ltd',
    'Sales',
    {
      partyLedgerId: 'l-debtors',
      placeOfSupply: '29',
      reference: 'PO-101',
      inventory: [{ itemId: 'item-laptop', qty: '4', rate: '25000', amount: '100000' }],
      billAllocations: [
        {
          entryIndex: 0,
          billName: 'INV-001',
          billDate: '2026-04-12',
          dueDate: '2026-04-27',
          billType: 'New Ref',
          amount: fromDecimal('118000'),
        },
      ],
      entryMeta: [undefined, { costCentreId: 'cc-sales' }, undefined, undefined],
    },
  );
  const inv1BillId = inv1.entries[0]?.billAllocations[0]?.id;

  // 3. Payment: April Rent with Cost Centre
  post(
    '2026-04-18',
    [
      ['l-rent', 'Dr', '12000'],
      ['l-cash', 'Cr', '12000'],
    ],
    'April rent',
    'Payment',
    {
      entryMeta: [{ costCentreId: 'cc-ops' }, undefined],
    },
  );

  // 4. Receipt from ABC Ltd settling INV-001, reconciled on bank statement
  post(
    '2026-04-25',
    [
      ['l-bank', 'Dr', '118000'],
      ['l-debtors', 'Cr', '118000'],
    ],
    'Receipt from ABC Ltd',
    'Receipt',
    {
      partyLedgerId: 'l-debtors',
      billAllocations: [
        {
          entryIndex: 1,
          billName: 'INV-001',
          billDate: '2026-04-25',
          billType: 'Against Ref',
          amount: fromDecimal('118000'),
          againstBillId: inv1BillId,
        },
      ],
      entryMeta: [
        {
          instrumentNumber: 'CHQ-1001',
          instrumentDate: '2026-04-25',
          bankDate: '2026-04-26',
        },
        undefined,
      ],
    },
  );

  // 5. B2B Sales #2 (open receivable for aging & interest demo, triggers laptop reorder level)
  post(
    '2026-04-28',
    [
      ['l-debtors', 'Dr', '59000'],
      ['l-sales', 'Cr', '50000'],
      ['l-cgst', 'Cr', '4500'],
      ['l-sgst', 'Cr', '4500'],
    ],
    'Laptop batch 2 to ABC Ltd',
    'Sales',
    {
      partyLedgerId: 'l-debtors',
      placeOfSupply: '29',
      reference: 'PO-109',
      inventory: [{ itemId: 'item-laptop', qty: '2', rate: '25000', amount: '50000' }],
      billAllocations: [
        {
          entryIndex: 0,
          billName: 'INV-002',
          billDate: '2026-04-28',
          dueDate: '2026-05-13',
          billType: 'New Ref',
          amount: fromDecimal('59000'),
        },
      ],
      entryMeta: [undefined, { costCentreId: 'cc-sales' }, undefined, undefined],
    },
  );

  // 6. B2CS Walk-in Consumer Sale (populates B2CS table in GSTR-1)
  post(
    '2026-04-29',
    [
      ['l-consumer', 'Dr', '5900'],
      ['l-sales', 'Cr', '5000'],
      ['l-cgst', 'Cr', '450'],
      ['l-sgst', 'Cr', '450'],
    ],
    'Counter sale to Walk-in Consumer',
    'Sales',
    {
      partyLedgerId: 'l-consumer',
      placeOfSupply: '29',
      inventory: [{ itemId: 'item-chair', qty: '1', rate: '5000', amount: '5000' }],
      entryMeta: [undefined, { costCentreId: 'cc-sales' }, undefined, undefined],
    },
  );

  // 7. Payment: Plant & Machinery via cheque (unreconciled for BRS demo)
  post(
    '2026-05-02',
    [
      ['l-plant', 'Dr', '75000'],
      ['l-bank', 'Cr', '75000'],
    ],
    'Plant purchase',
    'Payment',
    {
      entryMeta: [
        undefined,
        {
          instrumentNumber: 'CHQ-2004',
          instrumentDate: '2026-05-02',
        },
      ],
    },
  );

  return { companyId, created: true };
}
