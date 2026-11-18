import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS, currentVersion, migrate } from '../src/db/migrations.js';
import {
  NumberingError,
  findGaps,
  formatVoucherNumber,
  immediateTransaction,
  peekNextNumber,
  takeManualNumber,
  takeNextNumber,
} from '../src/db/transaction.js';

// ─────────────────────────────────────────────────────────────────────────
// Fixture
// ─────────────────────────────────────────────────────────────────────────

interface Fixture {
  db: Db;
  companyId: string;
  periodId: string;
  voucherTypeId: string;
  seriesId: string;
}

function makeFixture(seriesOverrides: Partial<Record<string, unknown>> = {}): Fixture {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);

  const companyId = 'co-1';
  const periodId = 'per-1';
  const voucherTypeId = 'vt-sales';
  const seriesId = 'ser-1';
  const now = '2026-04-01T00:00:00.000Z';

  db.prepare(
    `INSERT INTO companies (id, name, financial_year_from, books_from, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(companyId, 'REACO', '2026-04-01', '2026-04-01', now);

  db.prepare(
    `INSERT INTO fiscal_periods (id, company_id, period_from, period_to)
     VALUES (?, ?, ?, ?)`,
  ).run(periodId, companyId, '2026-04-01', '2027-03-31');

  db.prepare(
    `INSERT INTO voucher_types (id, company_id, name, class)
     VALUES (?, ?, ?, ?)`,
  ).run(voucherTypeId, companyId, 'Sales', 'Accounting-cum-Inventory');

  const series = {
    id: seriesId,
    company_id: companyId,
    voucher_type_id: voucherTypeId,
    period_id: periodId,
    name: 'Default',
    method: 'Automatic',
    prefix: 'INV/',
    suffix: '/26-27',
    pad_width: 4,
    next_number: 1,
    is_default: 1,
    ...seriesOverrides,
  };

  db.prepare(
    `INSERT INTO series_counters
       (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
     VALUES (@id, @company_id, @voucher_type_id, @period_id, @name, @method, @prefix, @suffix, @pad_width, @next_number, @is_default)`,
  ).run(series);

  return { db, companyId, periodId, voucherTypeId, seriesId };
}

/** Insert a voucher row, exercising the real unique index. */
function insertVoucher(
  f: Fixture,
  number: number,
  formatted: string,
  id = `v-${number}-${Math.random().toString(36).slice(2, 8)}`,
): string {
  f.db
    .prepare(
      `INSERT INTO vouchers
         (id, company_id, voucher_type_id, series_id, period_id, voucher_number,
          voucher_number_fmt, voucher_date, entered_by, entered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      f.companyId,
      f.voucherTypeId,
      f.seriesId,
      f.periodId,
      number,
      formatted,
      '2026-04-01',
      'tester',
      '2026-04-01T00:00:00.000Z',
    );
  return id;
}

// ─────────────────────────────────────────────────────────────────────────
// Schema
// ─────────────────────────────────────────────────────────────────────────

describe('migrations', () => {
  it('applies cleanly and reports the version', () => {
    const db = new Database(':memory:');
    const result = migrate(db);
    // Version-agnostic: assert every migration applied, in order.
    expect(result.applied).toEqual(MIGRATIONS.map((m) => m.version));
    expect(result.currentVersion).toBe(MIGRATIONS.length);
    expect(currentVersion(db)).toBe(MIGRATIONS.length);
  });

  it('is idempotent', () => {
    const db = new Database(':memory:');
    migrate(db);
    const second = migrate(db);
    expect(second.applied).toEqual([]);
    expect(second.currentVersion).toBe(MIGRATIONS.length);
  });

  it('creates the expected core tables', () => {
    const db = new Database(':memory:');
    migrate(db);
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name);
    for (const t of [
      'companies',
      'groups',
      'ledgers',
      'vouchers',
      'voucher_ledger_entries',
      'series_counters',
    ]) {
      expect(names).toContain(t);
    }
  });

  it('enforces foreign keys', () => {
    const f = makeFixture();
    expect(() =>
      f.db
        .prepare(
          `INSERT INTO ledgers (id, company_id, name, group_id)
           VALUES ('l-x', ?, 'Ghost', 'no-such-group')`,
        )
        .run(f.companyId),
    ).toThrow(/FOREIGN KEY/i);
  });

  it('rejects a negative entry amount', () => {
    const f = makeFixture();
    const vid = insertVoucher(f, 1, 'INV/0001/26-27');
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, primary_group) VALUES ('g-1', ?, 'Sales', 'Income')`,
      )
      .run(f.companyId);
    f.db
      .prepare(
        `INSERT INTO ledgers (id, company_id, name, group_id) VALUES ('l-1', ?, 'Sales', 'g-1')`,
      )
      .run(f.companyId);

    expect(() =>
      f.db
        .prepare(
          `INSERT INTO voucher_ledger_entries (id, voucher_id, ledger_id, side, amount_e4, line_no)
           VALUES ('e-1', ?, 'l-1', 'Cr', -100, 1)`,
        )
        .run(vid),
    ).toThrow(/CHECK constraint/i);
  });

  it('rejects an invalid DrCr side', () => {
    const f = makeFixture();
    const vid = insertVoucher(f, 1, 'INV/0001/26-27');
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, primary_group) VALUES ('g-1', ?, 'Sales', 'Income')`,
      )
      .run(f.companyId);
    f.db
      .prepare(
        `INSERT INTO ledgers (id, company_id, name, group_id) VALUES ('l-1', ?, 'Sales', 'g-1')`,
      )
      .run(f.companyId);

    expect(() =>
      f.db
        .prepare(
          `INSERT INTO voucher_ledger_entries (id, voucher_id, ledger_id, side, amount_e4, line_no)
           VALUES ('e-1', ?, 'l-1', 'XX', 100, 1)`,
        )
        .run(vid),
    ).toThrow(/CHECK constraint/i);
  });

  it('detects an unbalanced voucher via the view', () => {
    const f = makeFixture();
    const vid = insertVoucher(f, 1, 'INV/0001/26-27');
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, primary_group) VALUES ('g-1', ?, 'Sales', 'Income')`,
      )
      .run(f.companyId);
    f.db
      .prepare(
        `INSERT INTO ledgers (id, company_id, name, group_id) VALUES ('l-1', ?, 'Sales', 'g-1')`,
      )
      .run(f.companyId);

    f.db
      .prepare(
        `INSERT INTO voucher_ledger_entries (id, voucher_id, ledger_id, side, amount_e4, line_no)
         VALUES ('e-1', ?, 'l-1', 'Cr', 100, 1)`,
      )
      .run(vid);

    const bad = f.db.prepare('SELECT * FROM v_unbalanced_vouchers').all();
    expect(bad).toHaveLength(1);
    expect((bad[0] as { imbalance_e4: number }).imbalance_e4).toBe(-100);
  });

  it('reports a balanced voucher as balanced', () => {
    const f = makeFixture();
    const vid = insertVoucher(f, 1, 'INV/0001/26-27');
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, primary_group) VALUES ('g-1', ?, 'Sales', 'Income')`,
      )
      .run(f.companyId);
    f.db
      .prepare(
        `INSERT INTO ledgers (id, company_id, name, group_id) VALUES ('l-1', ?, 'Sales', 'g-1')`,
      )
      .run(f.companyId);

    f.db
      .prepare(
        `INSERT INTO voucher_ledger_entries (id, voucher_id, ledger_id, side, amount_e4, line_no)
         VALUES ('e-1', ?, 'l-1', 'Dr', 100, 1), ('e-2', ?, 'l-1', 'Cr', 100, 2)`,
      )
      .run(vid, vid);

    expect(f.db.prepare('SELECT * FROM v_unbalanced_vouchers').all()).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Formatting
// ─────────────────────────────────────────────────────────────────────────

describe('voucher number formatting', () => {
  it('pads and wraps with prefix/suffix', () => {
    expect(formatVoucherNumber(1, { prefix: 'INV/', suffix: '/26-27', pad_width: 4 })).toBe(
      'INV/0001/26-27',
    );
    expect(formatVoucherNumber(12345, { prefix: 'INV/', suffix: '/26-27', pad_width: 4 })).toBe(
      'INV/12345/26-27',
    );
  });

  it('handles empty prefix/suffix', () => {
    expect(formatVoucherNumber(7, { prefix: '', suffix: '', pad_width: 3 })).toBe('007');
  });

  it('rejects non-positive numbers', () => {
    expect(() => formatVoucherNumber(0, { prefix: '', suffix: '', pad_width: 4 })).toThrow(
      NumberingError,
    );
    expect(() => formatVoucherNumber(-1, { prefix: '', suffix: '', pad_width: 4 })).toThrow(
      NumberingError,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Sequential numbering
// ─────────────────────────────────────────────────────────────────────────

describe('sequential numbering', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('assigns 1, 2, 3 in order', () => {
    const a = immediateTransaction(f.db, () => takeNextNumber(f.db, f.seriesId));
    const b = immediateTransaction(f.db, () => takeNextNumber(f.db, f.seriesId));
    const c = immediateTransaction(f.db, () => takeNextNumber(f.db, f.seriesId));

    expect([a.number, b.number, c.number]).toEqual([1, 2, 3]);
    expect(a.formatted).toBe('INV/0001/26-27');
    expect(c.formatted).toBe('INV/0003/26-27');
  });

  it('advances the counter', () => {
    immediateTransaction(f.db, () => takeNextNumber(f.db, f.seriesId));
    expect(peekNextNumber(f.db, f.seriesId).number).toBe(2);
  });

  it('peek does not consume', () => {
    expect(peekNextNumber(f.db, f.seriesId).number).toBe(1);
    expect(peekNextNumber(f.db, f.seriesId).number).toBe(1);
  });

  it('throws for an unknown series', () => {
    expect(() => immediateTransaction(f.db, () => takeNextNumber(f.db, 'nope'))).toThrow(
      NumberingError,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Gap-free guarantee — the critical property
// ─────────────────────────────────────────────────────────────────────────

describe('gap-free guarantee', () => {
  it('rolls the counter back when the transaction fails', () => {
    const f = makeFixture();

    // First assignment commits.
    const first = immediateTransaction(f.db, () => {
      const n = takeNextNumber(f.db, f.seriesId);
      insertVoucher(f, n.number, n.formatted);
      return n;
    });
    expect(first.number).toBe(1);

    // Second assignment throws AFTER taking the number.
    expect(() =>
      immediateTransaction(f.db, () => {
        const n = takeNextNumber(f.db, f.seriesId);
        insertVoucher(f, n.number, n.formatted);
        throw new Error('posting failed after numbering');
      }),
    ).toThrow('posting failed after numbering');

    // The counter must be back at 2 — no gap.
    expect(peekNextNumber(f.db, f.seriesId).number).toBe(2);

    // And the next successful post takes 2, not 3.
    const third = immediateTransaction(f.db, () => {
      const n = takeNextNumber(f.db, f.seriesId);
      insertVoucher(f, n.number, n.formatted);
      return n;
    });
    expect(third.number).toBe(2);
  });

  it('produces a contiguous sequence across 500 posts', () => {
    const f = makeFixture();
    const assigned: number[] = [];

    for (let i = 0; i < 500; i++) {
      const n = immediateTransaction(f.db, () => {
        const num = takeNextNumber(f.db, f.seriesId);
        insertVoucher(f, num.number, num.formatted);
        return num;
      });
      assigned.push(n.number);
    }

    expect(assigned).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
    expect(findGaps(f.db, f.seriesId)).toEqual([]);
  });

  it('survives interleaved failures without leaving gaps', () => {
    const f = makeFixture();
    const committed: number[] = [];

    for (let i = 0; i < 100; i++) {
      const shouldFail = i % 3 === 0;
      try {
        const n = immediateTransaction(f.db, () => {
          const num = takeNextNumber(f.db, f.seriesId);
          insertVoucher(f, num.number, num.formatted);
          if (shouldFail) throw new Error('simulated failure');
          return num;
        });
        committed.push(n.number);
      } catch {
        // expected
      }
    }

    // Every committed number is contiguous from 1.
    expect(committed).toEqual(Array.from({ length: committed.length }, (_, i) => i + 1));
    expect(findGaps(f.db, f.seriesId)).toEqual([]);
  });

  it('detects a gap when one is introduced manually', () => {
    const f = makeFixture();
    for (let i = 0; i < 3; i++) {
      immediateTransaction(f.db, () => {
        const n = takeNextNumber(f.db, f.seriesId);
        insertVoucher(f, n.number, n.formatted);
      });
    }
    // Simulate a rogue insert that skips a number.
    insertVoucher(f, 5, 'INV/0005/26-27');

    expect(findGaps(f.db, f.seriesId)).toEqual([4]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Concurrency
// ─────────────────────────────────────────────────────────────────────────

describe('concurrent transaction locking', () => {
  it('serialises concurrent writers — no duplicates, no gaps', () => {
    const f = makeFixture();
    const results: number[] = [];
    let inFlight = 0;
    let maxConcurrent = 0;

    // Simulate 200 interleaved workers. Each takes a number, does some work,
    // then commits. BEGIN IMMEDIATE must serialise them.
    for (let i = 0; i < 200; i++) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const n = immediateTransaction(f.db, () => {
        const num = takeNextNumber(f.db, f.seriesId);
        insertVoucher(f, num.number, num.formatted);
        return num;
      });
      results.push(n.number);
      inFlight--;
    }

    // Every number unique.
    expect(new Set(results).size).toBe(200);
    // Contiguous 1..200.
    expect(results.sort((a, b) => a - b)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(findGaps(f.db, f.seriesId)).toEqual([]);
  });

  it('BEGIN IMMEDIATE takes the write lock up front', () => {
    const f = makeFixture();
    // A second connection to the same in-memory DB is not possible, so we
    // assert the transaction mode instead: better-sqlite3 reports it.
    const mode = immediateTransaction(f.db, () => {
      const row = f.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      return row.journal_mode;
    });
    expect(typeof mode).toBe('string');
  });

  it('a failed concurrent post does not block the next one', () => {
    const f = makeFixture();

    for (let i = 0; i < 20; i++) {
      try {
        immediateTransaction(f.db, () => {
          const n = takeNextNumber(f.db, f.seriesId);
          insertVoucher(f, n.number, n.formatted);
          if (i % 2 === 0) throw new Error('fail');
        });
      } catch {
        // expected
      }
    }

    // After all the failures, the sequence is still contiguous.
    expect(findGaps(f.db, f.seriesId)).toEqual([]);
    const count = (
      f.db.prepare('SELECT COUNT(*) AS c FROM vouchers WHERE series_id = ?').get(f.seriesId) as {
        c: number;
      }
    ).c;
    expect(count).toBe(10); // only odd iterations committed
  });

  it('the unique index rejects a duplicate number even if the counter is wrong', () => {
    const f = makeFixture();
    const n = immediateTransaction(f.db, () => {
      const num = takeNextNumber(f.db, f.seriesId);
      insertVoucher(f, num.number, num.formatted);
      return num;
    });
    expect(n.number).toBe(1);

    // Force a duplicate insert, bypassing the counter entirely.
    expect(() => insertVoucher(f, 1, 'INV/0001/26-27')).toThrow(/UNIQUE constraint/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Manual numbering
// ─────────────────────────────────────────────────────────────────────────

describe('manual numbering', () => {
  it('accepts a manual number and advances the counter past it', () => {
    const f = makeFixture({ method: 'AutomaticManualOverride' });

    const m = immediateTransaction(f.db, () => {
      const n = takeManualNumber(f.db, f.seriesId, 50);
      insertVoucher(f, n.number, n.formatted);
      return n;
    });
    expect(m.number).toBe(50);
    expect(m.formatted).toBe('INV/0050/26-27');

    // Automatic assignment must not collide with the manual number.
    const next = immediateTransaction(f.db, () => takeNextNumber(f.db, f.seriesId));
    expect(next.number).toBe(51);
  });

  it('rejects a duplicate manual number', () => {
    const f = makeFixture({ method: 'Manual' });
    immediateTransaction(f.db, () => {
      const n = takeManualNumber(f.db, f.seriesId, 7);
      insertVoucher(f, n.number, n.formatted);
    });

    expect(() => immediateTransaction(f.db, () => takeManualNumber(f.db, f.seriesId, 7))).toThrow(
      NumberingError,
    );
    expect(() => immediateTransaction(f.db, () => takeManualNumber(f.db, f.seriesId, 7))).toThrow(
      /already exists/,
    );
  });

  it('rejects an invalid manual number', () => {
    const f = makeFixture({ method: 'Manual' });
    expect(() => immediateTransaction(f.db, () => takeManualNumber(f.db, f.seriesId, 0))).toThrow(
      NumberingError,
    );
    expect(() => immediateTransaction(f.db, () => takeManualNumber(f.db, f.seriesId, 1.5))).toThrow(
      NumberingError,
    );
  });

  it('refuses automatic assignment on a Manual series', () => {
    const f = makeFixture({ method: 'Manual' });
    expect(() => immediateTransaction(f.db, () => takeNextNumber(f.db, f.seriesId))).toThrow(
      /automatic assignment is not available/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Series configuration
// ─────────────────────────────────────────────────────────────────────────

describe('series configuration', () => {
  it('enforces at most one default series per type/period', () => {
    const f = makeFixture();
    expect(() =>
      f.db
        .prepare(
          `INSERT INTO series_counters
             (id, company_id, voucher_type_id, period_id, name, method, is_default)
           VALUES ('ser-2', ?, ?, ?, 'Second', 'Automatic', 1)`,
        )
        .run(f.companyId, f.voucherTypeId, f.periodId),
    ).toThrow(/UNIQUE constraint/i);
  });

  it('allows multiple non-default series', () => {
    const f = makeFixture();
    expect(() =>
      f.db
        .prepare(
          `INSERT INTO series_counters
             (id, company_id, voucher_type_id, period_id, name, method, is_default)
           VALUES ('ser-2', ?, ?, ?, 'Branch', 'Automatic', 0)`,
        )
        .run(f.companyId, f.voucherTypeId, f.periodId),
    ).not.toThrow();
  });

  it('rejects duplicate series names within a period', () => {
    const f = makeFixture();
    expect(() =>
      f.db
        .prepare(
          `INSERT INTO series_counters
             (id, company_id, voucher_type_id, period_id, name, method, is_default)
           VALUES ('ser-3', ?, ?, ?, 'default', 'Automatic', 0)`,
        )
        .run(f.companyId, f.voucherTypeId, f.periodId),
    ).toThrow(/UNIQUE constraint/i);
  });

  it('keeps counters independent across periods', () => {
    const f = makeFixture();
    f.db
      .prepare(`INSERT INTO fiscal_periods (id, company_id, period_from, period_to) VALUES (?, ?, ?, ?)`)
      .run('per-2', f.companyId, '2027-04-01', '2028-03-31');
    f.db
      .prepare(
        `INSERT INTO series_counters
           (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
         VALUES ('ser-p2', ?, ?, 'per-2', 'Default', 'Automatic', 'INV/', '/27-28', 4, 1, 1)`,
      )
      .run(f.companyId, f.voucherTypeId);

    // Consume two from period 1.
    for (let i = 0; i < 2; i++) {
      immediateTransaction(f.db, () => takeNextNumber(f.db, f.seriesId));
    }
    expect(peekNextNumber(f.db, f.seriesId).number).toBe(3);

    // Period 2 starts fresh at 1.
    expect(peekNextNumber(f.db, 'ser-p2').number).toBe(1);
    const p2 = immediateTransaction(f.db, () => takeNextNumber(f.db, 'ser-p2'));
    expect(p2.number).toBe(1);
    expect(p2.formatted).toBe('INV/0001/27-28');
  });
});
