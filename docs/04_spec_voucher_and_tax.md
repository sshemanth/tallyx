# Voucher Entry, GST Calculation & Ledger Posting — Functional Specification

**Target:** TallyPrime Edit Log 7.2 (Series A 7.2.0 Build 29802)
**Basis:** decrypted `.text` (17,215,016 B), live memory dump, TDL Reference Manual (712 pp.), `02_tally_data_schemas.md`
**Scope:** clean-room functional behaviour and domain formulas only. No proprietary code, no licensing or encryption internals.
**Date:** 2026-11-19

---

## 0. Scope note

This document specifies **what the system must do**, derived from observed behaviour
and documented semantics. It contains no decompiled source and no implementation
from the target binary. Where a rule is inferred rather than directly evidenced,
it is marked **[INFERRED]**.

---

## 1. Voucher entry flow

### 1.1 Entry points

Voucher screens are reached from **Transactions → Vouchers**, where the function
keys are bound (verified live, `01_architecture_map.md` §6.3):

| Key | Voucher type | Class |
|---|---|---|
| `F4` | Contra | Accounting |
| `F5` | Payment | Accounting |
| `F6` | Receipt | Accounting |
| `F7` | Journal | Accounting |
| `F8` | Sales | Accounting-cum-Inventory |
| `F9` | Purchase | Accounting-cum-Inventory |
| `F10` | Other Vouchers | submenu |

These keys are **context-scoped**: on the Gateway of Tally, `F4`–`F10` are blank
and pressing them does nothing. They exist only inside the Vouchers screen.

### 1.2 The entry sequence

A voucher screen is a **form** in `$$InAcceptMode`. The user moves through fields
by accepting each one; the form is saved by `Ctrl+A` (Form Accept).

```
Open (F8 etc.)
  ↓
Date field          — defaults to current date; must be in an open period
  ↓
Voucher Number      — auto or manual per numbering method (§3)
  ↓
Party / Ledger      — type-ahead over the ledger collection
  ↓
[for item vouchers] Item lines
  ↓
Amount / Quantity   — per line, with running subtotal
  ↓
Narration           — optional
  ↓
Ctrl+A → validate → post
```

**Field advance is not Tab.** Each field is accepted with `Enter`, which commits
the value and moves focus. Fields can be **skipped entirely** when a condition
holds (`Skip` attribute, §5.4) — a voucher with no inventory never stops on
inventory fields. This is the mechanism behind fast entry.

### 1.3 Accept vs. reject

| Action | Key | Behaviour |
|---|---|---|
| Form Accept | `Ctrl+A` | Validate, then post |
| Form Reject | `Esc` (Display mode) | Leave without saving |
| Field Erase | `Esc` (Edit mode) | Clear current field |
| Quit | `Q` | Leave the voucher screen |
| Cancel Vch | `X` | Mark cancelled (retained, not deleted) |

The same `Esc` key means different things by mode — this is the `Mode` attribute
on key definitions (`01_architecture_map.md` §2.3).

### 1.4 What "accept" means

Accept is **not** a save of the screen state. It is a transaction boundary:

1. Validate the whole voucher (§5)
2. Assign the voucher number (§3)
3. Write the journal entries (§4)
4. Update derived state (§4.3)
5. Write the audit record (§4.4)

All five succeed or none do.

---

## 2. Calculation model

### 2.1 Precision

**Amounts carry 4 decimal places.** This is stated explicitly in the manual's
data-type table:

> *"Currency/Amount — This would have a precision of 4 decimal places... If Tally
> sends the number in 5 decimal places, DLL will round it off to 4 decimal places."*

| Type | Precision |
|---|---|
| `Amount` | 4 dp |
| `Rate` | 4 dp |
| `Quantity` | up to 4 dp (unit-dependent) |
| `Rate of Exchange` | 4 dp |

**Storage must be exact decimal, never binary float.** A float ledger produces
reconciliation drift that is untraceable after a few thousand entries.

**Validation on precision:** the binary carries `DecimalNotAppr` with the message
*"Number of decimal places is more than 4"* — so >4 dp is rejected at entry, not
silently rounded.

### 2.2 Rounding modes

Four modes are evidenced in the binary:

| Mode | Binary string | Behaviour |
|---|---|---|
| Normal | `Normal Rounding` / `RoundOff` | Round half away from zero |
| Upward | `Upward Rounding` / `RoundUp` | Always toward +∞ (ceiling) |
| Downward | `Downward Rounding` / `RoundDown` | Always toward −∞ (floor) |
| As Total Amount | `As Total Amount Rounding` | Round the invoice total, not each line |

Plus `As Rounding` and `RoundingAdjustments` — a rounding *ledger* that absorbs
the difference so the voucher still balances.

**The rounding adjustment is the critical detail.** If the invoice total rounds
from ₹11,800.47 to ₹11,800, the ₹0.47 must go somewhere or debits ≠ credits.
It posts to a configured **Round Off ledger** as a balancing line.

```
Σ line amounts  = 11,800.47
rounded total   = 11,800.00
rounding line   =      0.47   (to Round Off ledger)
```

### 2.3 Calculation order

The order matters because each step feeds the next. Discounts before tax,
tax on the discounted value, rounding last.

```
1. Quantity × Rate                    → gross line amount
2. − Discount (line level)            → net line amount
3. Σ net line amounts                 → subtotal
4. − Discount (invoice level)         → assessable value
5. + Tax (CGST/SGST or IGST + Cess)   → tax amount
6. assessable value + tax             → invoice total
7. Apply rounding mode                → rounded total
8. Rounding difference                → Round Off ledger line
```

**Discount base is configurable.** The binary exposes `On Current SubTotal`,
`On Item Discount`, and `BothPercentageAndAmount` — meaning a discount can be
computed on the running subtotal or on the already-discounted line, and can be
expressed as a percentage, an amount, or both.

**[INFERRED]** Discounts apply *before* tax. This is standard GST practice
(tax is on the transaction value net of discount) and is consistent with
`On Assessable Value` appearing as a separate tax base in the binary.

### 2.4 Assessable value

```
assessable_value = Σ (qty × rate − line_discount) − invoice_discount
```

This is the base on which GST is computed. The binary names it `Taxable Value`
and `On Assessable Value`.

### 2.5 GST resolution

**Rate lookup is date-effective.** A rate record applies when:

```
record.EffectiveFrom <= voucher.Date
```

and among all matching records, the one with the **latest** `EffectiveFrom` wins.

```
applicable_rate = max(records where EffectiveFrom <= voucher_date, key=EffectiveFrom)
```

This is why GST rate changes are modelled as new dated records rather than edits —
historical vouchers must keep computing at the rate that applied on their date.

**Intra-state vs. inter-state** is determined by comparing the supplier's state
code against the place of supply:

```
if supplier_state_code == place_of_supply_state_code:
    CGST = assessable × CGST_rate
    SGST = assessable × SGST_rate
    IGST = 0
else:
    IGST = assessable × IGST_rate
    CGST = SGST = 0
```

**Exactly one of (CGST+SGST) or IGST may be non-zero.** This is an invariant, not
a convention — a voucher with both is invalid.

**Cess** is additive and independent of the CGST/SGST/IGST split:

```
cess = assessable × cess_rate
total_tax = CGST + SGST + IGST + cess
```

**Rounding of tax:** tax amounts round per the configured mode, applied per tax
component (not on the sum), so that the CGST and SGST lines each carry a valid
2-decimal figure and their sum equals the IGST equivalent.

### 2.6 Worked example

Sales invoice, intra-state, ₹10,000 assessable, 9% CGST + 9% SGST, 1% line discount:

```
qty 10 × rate 1,000.00        = 10,000.00
− line discount 1%            =    100.00
net line                      =  9,900.00
subtotal                      =  9,900.00
− invoice discount            =      0.00
assessable value              =  9,900.00

CGST @ 9%  = 891.00
SGST @ 9%  = 891.00
cess       =   0.00
total tax  = 1,782.00

invoice total                 = 11,682.00
rounding (normal, 2dp)        =      0.00
```

Ledger entries produced:

| Ledger | Side | Amount |
|---|---|---|
| Party (Debtor) | Dr | 11,682.00 |
| Sales | Cr | 9,900.00 |
| CGST | Cr | 891.00 |
| SGST | Cr | 891.00 |

`Σ Dr = 11,682.00`, `Σ Cr = 11,682.00`. Balanced.

---

## 3. Voucher numbering

### 3.1 Three methods

Evidenced in the binary:

| Method | Behaviour |
|---|---|
| `Automatic` | System assigns the next number |
| `Manual` | User types the number; uniqueness enforced |
| `Automatic (Manual Override)` | System proposes; user may override |

Plus `No Numbering` (numbering disabled) and `Auto Renumber` (see §3.4).

### 3.2 Gap-free assignment

**Requirement:** voucher numbers must be contiguous with no gaps, because GST
returns reference them and a gap implies a missing document.

**The naive approach fails.** A database sequence increments even when the
transaction rolls back, leaving gaps. So does `MAX(number)+1` outside a lock,
under concurrency.

**Correct mechanism — locked counter inside the transaction:**

```
BEGIN
  SELECT next_number FROM voucher_number_series
   WHERE series_id = ? AND period_id = ?
   FOR UPDATE                      -- row lock, blocks concurrent posters
  ...
  UPDATE voucher_number_series
     SET next_number = next_number + 1
   WHERE series_id = ? AND period_id = ?
  INSERT voucher (number = <the value read>)
COMMIT
```

The `FOR UPDATE` serialises concurrent posters on the same series. If the
transaction rolls back, the counter rolls back with it — no gap.

**Cost:** this serialises posting per series. That is acceptable: posting is
short, and gap-free numbering is a statutory requirement, not an optimisation
target.

### 3.3 Prefix, suffix, and format

A numbering series carries a format template. The binary exposes series
configuration with `MultipleVchnumbseriesHasSameName`,
`MultipleVchnumbseriesMarkedDefault`, and `VchnumbseriesWithEmptyName` as
validation errors — so series are named objects with uniqueness constraints.

Format components:

| Component | Example |
|---|---|
| Prefix | `INV/` |
| Number | `0001` (zero-padded, width configurable) |
| Suffix | `/26-27` (financial year) |
| Separator | `/` |

Result: `INV/0001/26-27`

### 3.4 Period reset

Numbering resets per **financial period**, not per calendar year. The series
record is keyed by `(series_id, period_id)`, so a new period starts at 1.

### 3.5 Renumbering on insert/delete

The binary carries this message:

> *"This activity may lead to renumbering of the subsequent vouchers, if the
> Numbering behaviour on insertion/deletion option under automatic voucher
> numbering method is set to Renumber Vouchers."*

So there are two behaviours on inserting a voucher mid-sequence:

| Behaviour | Effect |
|---|---|
| **Renumber Vouchers** | All subsequent numbers shift up by one |
| **Keep Gaps** | The inserted voucher takes the next free number; a gap remains |

Renumbering is the default because gap-free is the statutory requirement. It is
also expensive — it rewrites every subsequent voucher number, and the binary
notes that affected vouchers must be **resaved**.

**Design recommendation:** renumbering should be an explicit, audited operation,
not a silent side effect of an insert. It rewrites historical documents.

### 3.6 Cancel vs. delete

| Action | Effect on numbering |
|---|---|
| **Cancel** (`X`) | Voucher retained with `IsCancelled = Yes`. **Number is not reused.** |
| **Delete** | Voucher removed. Number becomes a gap, or triggers renumber. |

Cancellation is the correct operation for a statutory document — the number stays
consumed, and the cancellation is itself auditable.

---

## 4. Double-entry invariants and save side effects

### 4.1 The invariant

```
Σ (Dr amounts) == Σ (Cr amounts)
```

Enforced **per voucher**, at accept time. Not per line, not per ledger.

**`Amount` carries `DrCr`.** Money is a signed value with an explicit side
(`02_tally_data_schemas.md` §1.2). The invariant is therefore:

```
Σ amount where side = Dr  ==  Σ amount where side = Cr
```

Additional invariants:

| Invariant | Rule |
|---|---|
| Minimum entries | A voucher needs ≥ 2 ledger entries |
| No zero lines | Every entry amount ≠ 0 |
| Tax exclusivity | CGST+SGST xor IGST |
| Cost centre balance | Σ cost centre allocations == ledger entry amount, when the ledger has cost centres enabled |
| Bill allocation | Σ bill allocations == ledger entry amount, when the ledger is bill-wise |

### 4.2 Posting

Each accepted voucher produces journal entries. The voucher is the document; the
entries are the accounting fact.

```
voucher (Sales, ₹11,682)
  ├── entry: Party      Dr 11,682.00
  ├── entry: Sales      Cr  9,900.00
  ├── entry: CGST       Cr    891.00
  └── entry: SGST       Cr    891.00
```

### 4.3 Side effects on save

Five things happen, in this order:

**1. Ledger balances**

Balances are **derived**, never stored as truth. `ClosingBalance` is a method,
not a column (`02_tally_data_schemas.md` §2.3). Materialised views refresh on
commit; they can always be rebuilt from the journal.

**2. Bill-by-bill allocations**

If the party ledger has `IsBillWiseOn = Yes`, the entry must carry bill
allocations summing to the entry amount:

```
Σ bill_allocations.amount == ledger_entry.amount
```

For a Sales voucher, a `New Ref` bill is created. For a Receipt, an `Against Ref`
allocation settles an existing bill.

**3. Stock summaries**

For Accounting-cum-Inventory vouchers, inventory entries move stock:

```
stock_ledger += (item, warehouse, batch, qty_in/qty_out, rate)
```

Cost of goods sold is computed **at posting time** from the valuation method,
not at report time. The resulting COGS posts to the ledger.

**4. Audit flags**

| Field | Set when |
|---|---|
| `EnteredBy` | On create |
| `AlteredBy` | On any subsequent modification |
| `AlterId` | Incremented on every change (monotonic) |
| `IsCancelled` | On cancel |

Tally's Edit Log is `AlterId` + `AlteredBy` — a sequence, not a hash chain
(`RECONCILIATION.md` §1.2).

**5. Derived recomputation**

The binary exposes `Recompute`, `ReCompute`, `Recompute Query`,
`RecomputePendingVch` — so posting triggers recomputation of dependent state
(ledger balances, stock summaries, tax summaries). This should be **idempotent**
and rebuildable.

### 4.4 Transaction boundary

All five side effects occur in **one transaction**. A voucher that posts entries
but fails to update stock is corrupt. The order above is the dependency order;
the atomicity is the requirement.

---

## 5. Validation and edge cases

### 5.1 The silent-block problem

Tally's `Validate` attribute is a **hard block with no message**. From the manual:

> *"Unless the given condition for 'Validate' is satisfied, the user cannot move
> further, i.e., the cursor remains placed on the current field without moving to
> the subsequent field. **It does not display any error message.**"*

This is a usability defect. The specification below **keeps the block and adds
the message** — the rule is right, the silence is not.

### 5.2 Validation rules

| # | Condition | Message |
|---|---|---|
| V1 | `Σ Dr ≠ Σ Cr` | "Debits (₹X) do not equal credits (₹Y). Difference: ₹Z." |
| V2 | Voucher date outside `BooksFrom..PeriodTo` | "Date {d} is outside the company's books ({from} to {to})." |
| V3 | Voucher date in a locked period | "Period {from}–{to} is locked. Reopen it to post this voucher." |
| V4 | Duplicate voucher number in series | "Voucher number {n} already exists in series {s} for this period." |
| V5 | Both CGST/SGST and IGST non-zero | "A voucher cannot carry both intra-state (CGST/SGST) and inter-state (IGST) tax." |
| V6 | Party GSTIN missing for B2B | "Party GSTIN is required for a registered dealer. Enter it on the ledger master." |
| V7 | HSN missing on taxable item | "HSN code is required for item {i} when GST is enabled." |
| V8 | Bill allocations ≠ entry amount | "Bill allocations total ₹X but the ledger entry is ₹Y." |
| V9 | Cost centre allocations ≠ entry amount | "Cost centre allocations total ₹X but the ledger entry is ₹Y." |
| V10 | Fewer than 2 ledger entries | "A voucher needs at least two ledger entries." |
| V11 | Zero-amount entry | "Ledger entry for {ledger} has zero amount." |
| V12 | Amount > 4 decimal places | "Amount has more than 4 decimal places." |
| V13 | Outward qty > available | "Insufficient stock for {item} at {godown}. Available: {q}, required: {r}." |
| V14 | Batch required but missing | "Batch number is required for item {i}." |
| V15 | Expiry required but missing | "Expiry date is required for batch {b} of item {i}." |
| V16 | Rate missing on outward movement | "Rate is required for outward movement of {item}." |
| V17 | Post-dated without effective date | "Post-dated voucher requires an effective date." |
| V18 | Effective date < voucher date | "Effective date {e} cannot be earlier than voucher date {d}." |

### 5.3 Negative stock

Negative stock is a **warning**, not a block, when the company permits it:

```
if available_qty < required_qty:
    if allow_negative_stock:
        WARN "Stock for {item} will go negative ({available} → {available - required})."
    else:
        BLOCK V13
```

The distinction matters: some businesses legitimately invoice before goods arrive.

### 5.4 Conditional field skipping

Fields are skipped, not tabbed through, when a condition holds:

```
Skip : <logical formula>
```

Semantics (from the manual): *"causes the cursor to skip the particular field and
hence, the value in the field cannot be altered by the user, even if the report is
in 'Create' or 'Alter' mode."*

Example: an inventory field is skipped entirely when the voucher has no inventory
component. This is the core of fast entry.

### 5.5 Out-of-period handling

| Situation | Behaviour |
|---|---|
| Date before `BooksFrom` | Block (V2) |
| Date after period end | Block (V2) |
| Date in locked period | Block (V3) |
| Date in a future period | Allowed if period exists; else block |

### 5.6 Cancel vs. delete semantics

| | Cancel | Delete |
|---|---|---|
| Voucher retained | Yes | No |
| Number reused | **No** | Yes (or gap) |
| Audit record | Yes | Yes |
| Statutory validity | Correct for a document | Only for genuine data entry errors |

For a posted statutory document, **cancel is the only correct operation.**

---

## 6. Summary of the posting pipeline

```
User opens voucher (F4–F9)
  ↓
Fields accepted one by one (Enter), skipped when conditional
  ↓
Ctrl+A
  ↓
VALIDATE (§5.2)  ── fail ──→ message, cursor stays
  ↓ pass
ASSIGN NUMBER (§3.2) — locked counter, in-transaction
  ↓
COMPUTE (§2.3) — qty×rate → discount → assessable → tax → round
  ↓
BUILD ENTRIES (§4.2) — Dr/Cr per ledger
  ↓
CHECK INVARIANT (§4.1) — Σ Dr == Σ Cr
  ↓
WRITE (one transaction):
   journal entries
   bill allocations
   stock ledger
   audit flags
   recompute derived state
  ↓
COMMIT
```

---

## 7. Evidence summary

| Claim | Source |
|---|---|
| F4–F9 voucher bindings, context-scoped | Live capture, `01_architecture_map.md` §6.3 |
| `Ctrl+A` Form Accept | TDL Manual §4.2 Form Actions |
| `Esc` mode-dependent behaviour | TDL Manual key definitions with `Mode : Edit` / `Mode : Display` |
| 4-decimal Amount precision | TDL Manual data-type table (p. 26) |
| `DecimalNotAppr` "more than 4 decimal places" | Binary `.rdata` |
| Normal/Upward/Downward/As-Total rounding | Binary: `Normal Rounding`, `Upward Rounding`, `Downward Rounding`, `As Total Amount Rounding` |
| `$$Round`, `$$RoundUp`, `$$RoundDown` | Binary function names |
| `RoundingAdjustments` ledger | Binary |
| Discount bases (`On Current SubTotal`, `On Item Discount`) | Binary |
| `Taxable Value`, `On Assessable Value` | Binary |
| CGST/SGST/IGST/Cess fields | Binary: `CGST`, `IGST`, `Education Cess`, `Health and Education Cess` |
| Numbering methods | Binary: `Automatic`, `Manual`, `Automatic (Manual Override)`, `No Numbering`, `Auto Renumber` |
| Renumber-on-insert behaviour | Binary message text (quoted §3.5) |
| Numbering series validation | Binary: `MultipleVchnumbseriesHasSameName`, `VchnumbseriesMarkedDefault` |
| `AlterId` / `AlteredBy` audit | `02_tally_data_schemas.md` §2.5 |
| `Recompute` family | Binary: `Recompute`, `ReCompute`, `RecomputePendingVch` |
| Silent `Validate` block | TDL Manual §3.1 (quoted §5.1) |
| `Skip` semantics | TDL Manual, `Skip` attribute definition |

**Not claimed:** the exact internal formula for discount-on-subtotal ordering, the
precise rounding tie-break for each mode beyond "half away from zero" for Normal,
or any behaviour not evidenced above. Items marked **[INFERRED]** are flagged
inline.
