import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrations.js';
import { immediateTransaction, takeNextNumber, findGaps } from '../src/db/transaction.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('REAL multi-connection concurrency', () => {
  it('two separate connections cannot interleave the counter', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gap-'));
    const path = join(dir, 'test.db');

    const setup = new Database(path);
    setup.pragma('journal_mode = WAL');
    migrate(setup);
    setup.prepare(`INSERT INTO companies (id,name,financial_year_from,books_from,created_at) VALUES ('c','C','2026-04-01','2026-04-01','x')`).run();
    setup.prepare(`INSERT INTO fiscal_periods (id,company_id,period_from,period_to) VALUES ('p','c','2026-04-01','2027-03-31')`).run();
    setup.prepare(`INSERT INTO voucher_types (id,company_id,name,class) VALUES ('vt','c','Sales','Accounting')`).run();
    setup.prepare(`INSERT INTO series_counters (id,company_id,voucher_type_id,period_id,name,method,prefix,suffix,pad_width,next_number,is_default) VALUES ('s','c','vt','p','D','Automatic','','',4,1,1)`).run();
    setup.close();

    const a = new Database(path);
    const b = new Database(path);
    a.pragma('busy_timeout = 5000');
    b.pragma('busy_timeout = 5000');

    const taken: number[] = [];
    // Interleave: A takes a number and holds the tx open while B tries.
    for (let i = 0; i < 50; i++) {
      const db = i % 2 === 0 ? a : b;
      const n = immediateTransaction(db, () => takeNextNumber(db, 's'));
      taken.push(n.number);
    }

    expect(new Set(taken).size).toBe(50);
    expect(taken.sort((x,y)=>x-y)).toEqual(Array.from({length:50},(_,i)=>i+1));
    expect(findGaps(a, 's')).toEqual([]);
    a.close(); b.close();
  });
});
