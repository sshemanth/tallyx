/**
 * Inline coach for the voucher screen.
 *
 * The Gateway guide gets a new user to the right screen; this explains the
 * screen itself. Each voucher type gets its own short "fill it in this order"
 * strip, because the fields differ and a generic hint helps nobody. It is
 * dismissible per voucher type and the choice is remembered.
 */

import type { DraftVoucherType } from './voucherDraft.js';

const STORAGE_PREFIX = 'tallyx.coach.';

export interface VoucherCoachCopy {
  readonly title: string;
  readonly steps: readonly string[];
  readonly gotcha: string;
}

const COACH: Record<DraftVoucherType, VoucherCoachCopy> = {
  Sales: {
    title: 'Raising a customer invoice',
    steps: [
      'Pick the customer in Party Account. If they are not listed yet, add them under Masters first.',
      'Add a line: choose the item (or leave it as service), then quantity and rate.',
      'Check the Tax column. Picking an item fills the GST rate automatically; override it only if the item is exempt.',
      'Set Place of Supply to the customer’s state. Same state as you means CGST + SGST, a different state means IGST.',
      'Press Ctrl+A to post. The invoice number is assigned automatically with no gaps.',
    ],
    gotcha:
      'A posted voucher is never edited or deleted. To correct one, cancel it and raise a fresh one, so the audit trail stays intact.',
  },
  Purchase: {
    title: 'Recording a supplier bill',
    steps: [
      'Pick the supplier in Party Account.',
      'Add the lines you were billed for, with quantity and rate from their invoice.',
      'Enter their bill number in Bill Ref so it can be matched later, and set Due Date for ageing.',
      'Set Place of Supply to the supplier’s state so input tax is split correctly.',
      'Press Ctrl+A to post.',
    ],
    gotcha:
      'Enter the supplier’s own bill number in Bill Ref. That is what GSTR-2B matching and the ageing report look for.',
  },
  Receipt: {
    title: 'Money coming in',
    steps: [
      'Set Deposit To to the bank or cash account the money landed in.',
      'Pick the customer paying you in Party Account.',
      'Enter the amount received.',
      'Add the cheque or UTR number in Cheque / Inst No so it can be reconciled against the bank statement.',
      'Press Ctrl+A to post.',
    ],
    gotcha:
      'If the customer is paying a specific invoice, fill Bill Ref with that invoice number so the bill is marked settled.',
  },
  Payment: {
    title: 'Money going out',
    steps: [
      'Set Account to the bank or cash account the money left from.',
      'Pick who you paid in Party Account.',
      'Enter the amount paid.',
      'Add the cheque or UTR number in Cheque / Inst No.',
      'Press Ctrl+A to post.',
    ],
    gotcha:
      'Paying a supplier bill? Put their bill number in Bill Ref, otherwise the bill stays open in the ageing report.',
  },
  Contra: {
    title: 'Moving money between your own accounts',
    steps: [
      'Set Account to the account the money left.',
      'Pick the destination account in Party Account.',
      'Enter the amount.',
      'Press Ctrl+A to post.',
    ],
    gotcha:
      'Contra is only for your own accounts: cash to bank, bank to bank. It is not for paying anyone.',
  },
  Journal: {
    title: 'A manual double entry',
    steps: [
      'Each line needs a ledger, a Dr or Cr side, and an amount.',
      'Debits must equal credits exactly before the voucher can post.',
      'Add a second line with the opposite side for the same amount.',
      'Use Narration to say why, in plain words. Future-you will read it.',
      'Press Ctrl+A to post.',
    ],
    gotcha:
      'If the totals bar shows a difference, the voucher will not post. That is deliberate: the ledger never goes out of balance.',
  },
  'Credit Note': {
    title: 'Crediting a customer',
    steps: [
      'Pick the customer in Party Account.',
      'Add the lines being returned or credited.',
      'Set Place of Supply to match the original invoice so the tax reverses correctly.',
      'Press Ctrl+A to post.',
    ],
    gotcha:
      'A credit note must reference the original sale. Put the original invoice number in Bill Ref.',
  },
  'Debit Note': {
    title: 'Debiting a supplier',
    steps: [
      'Pick the supplier in Party Account.',
      'Add the lines being adjusted.',
      'Set Place of Supply to the supplier’s state.',
      'Press Ctrl+A to post.',
    ],
    gotcha: 'Reference the original purchase bill in Bill Ref so the adjustment is traceable.',
  },
  'Sales Order': {
    title: 'A customer order, not yet a sale',
    steps: [
      'Pick the customer in Party Account.',
      'Add the items and quantities they ordered.',
      'Press Ctrl+A to save the order.',
    ],
    gotcha:
      'An order moves no stock and posts nothing to the ledger. The sale happens when you raise the invoice or delivery note.',
  },
  'Purchase Order': {
    title: 'An order to a supplier, not yet a bill',
    steps: [
      'Pick the supplier in Party Account.',
      'Add the items and quantities you are ordering.',
      'Press Ctrl+A to save the order.',
    ],
    gotcha:
      'A purchase order posts nothing to the books. Record the supplier bill when the goods actually arrive.',
  },
  'Delivery Note': {
    title: 'Goods leaving your godown',
    steps: [
      'Pick the customer in Party Account.',
      'Add the items and quantities being dispatched.',
      'Choose the godown the stock leaves from.',
      'Press Ctrl+A to post.',
    ],
    gotcha: 'A delivery note moves stock but raises no invoice. Bill the customer separately.',
  },
  'Receipt Note': {
    title: 'Goods arriving into your godown',
    steps: [
      'Pick the supplier in Party Account.',
      'Add the items and quantities received.',
      'Choose the godown the stock lands in.',
      'Press Ctrl+A to post.',
    ],
    gotcha:
      'A receipt note moves stock but records no payable. Enter the supplier bill when their invoice arrives.',
  },
};

export function coachCopy(type: DraftVoucherType): VoucherCoachCopy {
  // Every DraftVoucherType has an entry; the fallback keeps a future voucher
  // type from crashing the screen before its copy is written.
  return COACH[type] ?? COACH.Journal;
}

export function isCoachDismissed(type: DraftVoucherType): boolean {
  try {
    return globalThis.localStorage?.getItem(`${STORAGE_PREFIX}${type}`) === '1';
  } catch {
    return false;
  }
}

export function dismissCoach(type: DraftVoucherType): void {
  try {
    globalThis.localStorage?.setItem(`${STORAGE_PREFIX}${type}`, '1');
  } catch {
    // Private mode: the coach simply reappears next visit.
  }
}

export function restoreCoach(type: DraftVoucherType): void {
  try {
    globalThis.localStorage?.removeItem(`${STORAGE_PREFIX}${type}`);
  } catch {
    // Ignore.
  }
}
