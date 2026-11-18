# TallyPrime Edit Log 7.2 — Data Schemas (Clean-Room)

**Target:** `tally.exe` 7.2.0 Build 29802 + storage layer
**Analysis basis:** decrypted `.text` (17,215,016 B), live memory dump, installed data files, TDL Reference Manual (712 pp.)
**Date:** 2026-11-19

---

## 0. Headline finding: the persistence layer is encrypted

Before any schema: **you cannot read Tally's data files directly.**

The storage format is Tally's own **SDB** container, and the payload is
AES-256-CBC encrypted. Evidence:

| Finding | Evidence |
|---|---|
| Container magic | `\x89SDB\r\n\x1a\n` at offset 0 of `tallyapp.dat` and `capsules/tally.tip` |
| Payload entropy | **7.9994** (`tallyapp.dat`), **7.9966** (`tally.tip`) — indistinguishable from random |
| Header vs body | 64-byte header is structured (37 distinct byte values); body is 7.996 entropy |
| Key identifier | `TSDBK1800` — Tally SDB key 1800 |
| Key file naming | `TSDBK1800_%06d.001`, `TSDBK1800_%06d_%d.001` |
| Cipher | `BOBAES256CBC` (AES-256-CBC), `SCBPKCS7` (PKCS#7 padding) |
| API | `$$EncryptStr`, `$$DecryptStr`, `$$EncryptURLStr` |

SDB header structure (`tallyapp.dat`, 12,781,256 bytes):

| Offset | Value | Interpretation |
|---|---|---|
| `0x00` | `89 53 44 42 0d 0a 1a 0a` | magic `\x89SDB\r\n\x1a\n` |
| `0x0c` | `2` | format version |
| `0x10` | `2` | page/block type |
| `0x14` | `56` | header size (0x38) |
| `0x18` | `6` / `4` | page count / section count (varies by file) |
| `0x24` | `65536` | **page size = 64 KiB** |
| `0x28` | `126362` | page count |

**Consequence for this analysis:** the schema below is reconstructed from the
*object model the binary and TDL expose*, not from reading data pages. That is
the honest basis, and it is sufficient — the object model is the contract; the
SDB format is an implementation detail behind encryption.

**What this means practically:** a clean-room reimplementation does not need to
read Tally's files. It needs to model the same objects. That is what follows.

---

## 1. Type system

TDL defines business types, not just primitives. This matters — `Amount` is not
a float, and `Quantity` carries units.

### 1.1 Simple types

| TDL type | Storage | Notes |
|---|---|---|
| `String` | variable | |
| `Number` | integer | |
| `Date` | date | Tally uses `YYYYMMDD` internally; period-bounded |
| `Logical` | boolean | `Yes`/`No` |

### 1.2 Compound types

| TDL type | Sub-types | Meaning |
|---|---|---|
| `Amount` | Base / Direct Base, Forex, Rate of Exchange, **DrCr** | Money **with a sign convention** |
| `Quantity` | Number, Primary/Base Units, Secondary/Alternate/Tail Units | Quantity with UOM pair |
| `Rate` | Price, Unit Symbol, Rate of Exchange | Price per unit |
| `Rate of Exchange` | — | FX rate |
| `Aggregate` | — | Computed rollup |

**`Amount` carries `DrCr`.** This is the single most important type decision in
the whole schema: money is not a bare number, it is a signed value with an
explicit debit/credit side. A clean-room model that stores `amount NUMERIC`
without the side loses information and will mis-sign somewhere.

---

## 2. Core entities

Object types confirmed from the binary and manual. Tally classifies data objects
as **internal** (platform-provided) and **user-defined (TDL)**. The internal set:

> Company, Group, Ledger, Stock, Stock Item, Voucher Type, Cost Centre,
> Cost Category, Budget, Bill, Unit of Measure

### 2.1 Company

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `Name` | String | **Y** | — | Unique across the installation |
| `Alias` | String | N | — | Alternate display name |
| `Parent` | Group ref | N | — | For group companies (consolidation) |
| `FinancialYearFrom` | Date | **Y** | 1-Apr | Period start |
| `BooksFrom` | Date | **Y** | FY start | When books actually begin |
| `FormalName`, `Address`, `PinCode`, `State`, `Country` | String | N | — | Statutory address block |
| `Currency` | Currency ref | **Y** | ₹ INR | Base currency |
| `GSTRegistrationType` | Enum | N | `Unregistered` | `Regular`, `Composition`, `Unregistered`, `Consumer` |
| `GSTIN` | String(15) | Cond. | — | Required if type ≠ Unregistered |
| `PAN` | String(10) | N | — | |
| `TAN` | String(10) | N | — | Required for TDS |
| `IsInventoryOn` | Logical | N | No | Feature flag |
| `IsPayrollOn` | Logical | N | No | Feature flag |

**Validation:**
- `GSTIN` required and format-checked (`^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$`) when `GSTRegistrationType ≠ Unregistered`
- `FinancialYearFrom` must be the 1st of a month
- `BooksFrom ≥ FinancialYearFrom`
- Name unique per installation (case-insensitive, trimmed)

### 2.2 Group

Hierarchical chart-of-accounts node. Every ledger hangs off exactly one group.

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `Name` | String | **Y** | — | Unique within company |
| `Parent` | Group ref | **Y** | — | Root groups have a built-in parent |
| `PrimaryGroup` | Enum | **Y** | derived | `Assets`, `Liabilities`, `Income`, `Expense` |
| `IsRevenue` | Logical | N | from parent | P&L vs Balance Sheet classification |
| `AffectsGrossProfit` | Logical | N | from parent | |
| `IsCalculable` | Logical | N | Yes | Whether it aggregates |
| `IsSubLedger` | Logical | N | No | |

**Validation:**
- `Parent` must exist; **no cycles** (a group cannot be its own ancestor)
- `PrimaryGroup` inherited from parent; cannot contradict it
- Cannot delete a group with child groups or ledgers
- Name unique within company

### 2.3 Ledger (Account)

The account object. This is where most business rules live.

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `Name` | String | **Y** | — | Unique within company |
| `Parent` | Group ref | **Y** | — | Must be a leaf-eligible group |
| `OpeningBalance` | Amount (DrCr) | N | 0 | Signed |
| `ClosingBalance` | Amount (DrCr) | **derived** | — | Never stored as truth |
| `IsBillWiseOn` | Logical | N | No | Enables bill-by-bill |
| `BillByBill` | Collection | N | — | See §2.4 |
| `IsCostCentresOn` | Logical | N | No | |
| `AffectsStock` | Logical | N | No | Inventory values affected |
| `InventoryValuesAffected` | Logical | N | No | For Journal/Payment/Receipt |
| `IsPartyLedger` | Logical | **derived** | — | True if parent is a Debtor/Creditor group |
| `CreditPeriod` | Number (days) | N | 0 | For aging |
| `CreditLimit` | Amount | N | 0 | 0 = unlimited |
| `InterestRate` | Rate | N | 0 | For overdue interest |
| `GSTRegistrationType` | Enum | N | inherit | Party GST status |
| `PartyGSTIN` | String(15) | Cond. | — | Required for B2B |
| `Currency` | Currency ref | N | company base | For forex ledgers |
| `IsActive` | Logical | N | Yes | Soft delete |

**Validation:**
- `Parent` must exist and be a Group
- `OpeningBalance` sign must be consistent with group's `PrimaryGroup` (a Debtor cannot open with a credit balance without a warning)
- `IsBillWiseOn = Yes` requires parent group to be a Debtor/Creditor group
- `PartyGSTIN` required when `GSTRegistrationType` is `Regular`/`Composition`
- Cannot delete a ledger with any journal entries
- Name unique within company

### 2.4 Bill Allocation (BillwiseDetails)

Secondary object under Ledger and under each voucher's ledger entry.

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `Name` | String | **Y** | — | Bill/invoice reference |
| `BillDate` | Date | **Y** | voucher date | |
| `BillCreditPeriod` | Number (days) | N | ledger default | |
| `OpeningBalance` | Amount (DrCr) | N | 0 | |
| `DueDate` | Date | **derived** | `BillDate + CreditPeriod` | |
| `BillType` | Enum | **Y** | `New Ref` | `New Ref`, `Against Ref`, `Advance`, `On Account` |
| `Amount` | Amount | **Y** | — | Allocation amount |

**Validation:**
- `BillType = Against Ref` requires a matching open `New Ref` bill on the same ledger
- Sum of allocations against a bill ≤ bill amount
- `BillDate` ≤ voucher date for `New Ref`

### 2.5 Voucher

The transaction document. Base info + two entry collections.

**Base information** (common to all voucher types):

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `Date` | Date | **Y** | current date | Must fall in an open period |
| `VoucherType` | VoucherType ref | **Y** | — | |
| `VoucherNumber` | String | **Y** | auto | Per-type sequence, gap-free |
| `Reference` | String | N | — | External doc ref |
| `Narration` | String | N | — | |
| `PartyLedgerName` | Ledger ref | Cond. | — | Required for party vouchers |
| `PlaceOfSupply` | String | Cond. | — | Required for GST inter-state |
| `NatureOfTransaction` | Enum | N | derived | GST classification |
| `IsOptional` | Logical | N | No | Optional/reversing voucher |
| `IsPostDated` | Logical | N | No | |
| `EffectiveDate` | Date | Cond. | = Date | Required if post-dated |
| `IsCancelled` | Logical | N | No | |
| `EnteredBy` | User ref | **Y** | session user | Audit |
| `AlteredBy` | User ref | N | — | Audit |
| `AlterId` | Number | **Y** | monotonic | Audit trail sequence |

**Note on the audit mechanism.** `AlterId` + `AlteredBy` is Tally's Edit Log: a
monotonic sequence plus the acting user, append-only by access control. It is
**not** cryptographically chained — the binary's `SHA256`/`SHA512` are used for
licensing and signatures, not for a tamper-evident log. A hash-chained log is a
stronger alternative, documented in `03_system_design.md` §1.3 and
`RECONCILIATION.md` §1.2. This document describes what Tally does; it does not
claim Tally is tamper-evident.

**Entry collections** — six, per the manual:

| Collection | Used by |
|---|---|
| `Ledger Entries` | Accounting + Accounting-cum-Inventory |
| `All Ledger Entries` | same, including nested |
| `Inventory Entries` | Inventory + Accounting-cum-Inventory |
| `All Inventory Entries` | same, including nested |
| `Inventory Entries In` | Inward movements |
| `Inventory Entries Out` | Outward movements |

**Voucher classification** (this drives which collections are valid):

| Class | Voucher types | Accounting | Inventory |
|---|---|---|---|
| Accounting | Receipt, Payment, Contra, Journal | ✅ | ❌ |
| Inventory | Stock Journal, Physical Stock | ❌ | ✅ |
| Accounting-cum-Inventory | Purchase Order, Receipt Note, Rejection In, Debit Note, Purchase, Sales Order, Delivery Note, Rejection Out, Credit Note, Sales | ✅ | ✅ |

### 2.6 Ledger Entry (the accounting line)

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `LedgerName` | Ledger ref | **Y** | — | |
| `Amount` | Amount (DrCr) | **Y** | — | **Signed** — this is the debit/credit |
| `BillAllocations` | Collection | Cond. | — | Required if ledger `IsBillWiseOn` |
| `CostCategoryAllocations` | Collection | Cond. | — | Required if ledger `IsCostCentresOn` |
| `BankAllocations` | Collection | Cond. | — | For bank ledgers |
| `IsDeemedPositive` | Logical | N | derived | Sign override |

**`CostCategoryAllocation`** (nested): `Name`, `Amount`, `CostCentreAllocations[]`
**`CostCentreAllocation`** (nested): `Name`, `Amount`

### 2.7 Inventory Entry

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `StockItemName` | StockItem ref | **Y** | — | |
| `Quantity` | Quantity | **Y** | — | With UOM |
| `Rate` | Rate | Cond. | — | Required for out/in with valuation |
| `Amount` | Amount | **derived** | `Qty × Rate` | |
| `GodownName` | Godown ref | Cond. | default godown | Required if multi-godown |
| `BatchName` | String | Cond. | — | Required if item is batch-tracked |
| `ExpiryDate` | Date | Cond. | — | Required if batch has expiry |
| `ManufacturingDate` | Date | N | — | |
| `TrackingNumber` | String | N | — | For delivery/receipt notes |
| `OrderDueDate` | Date | N | — | For order vouchers |
| `Discount` | Amount | N | 0 | |
| `ActualQty` | Quantity | N | = Quantity | For billing vs actual |

**Validation:**
- `BatchName` required when the stock item has `IsBatchWiseOn = Yes`
- `ExpiryDate` required when batch tracking includes expiry
- `GodownName` required when the company has more than one godown
- Outward quantity cannot exceed available stock unless negative stock is permitted
- `Rate` required for outward movements (valuation needs a cost)

### 2.8 Stock Item

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `Name` | String | **Y** | — | Unique within company |
| `Parent` | StockGroup ref | **Y** | — | |
| `BaseUnits` | Unit ref | **Y** | — | Primary UOM |
| `AdditionalUnits` | Unit ref | N | — | Secondary UOM |
| `Conversion` | Number | Cond. | 1 | Required if AdditionalUnits set |
| `OpeningBalance` | Quantity | N | 0 | |
| `OpeningRate` | Rate | N | 0 | |
| `OpeningValue` | Amount | **derived** | `Qty × Rate` | |
| `IsBatchWiseOn` | Logical | N | No | |
| `HasExpiryDate` | Logical | N | No | |
| `IsCostingOn` | Logical | N | No | |
| `ValuationMethod` | Enum | Cond. | `Average` | `FIFO`, `LIFO`, `Average`, `Standard` |
| `ReorderLevel` | Quantity | N | 0 | |
| `MinimumStock` | Quantity | N | 0 | |
| `HSNCode` | String | Cond. | — | Required for GST |
| `GSTRate` | Rate | Cond. | — | Required for GST |
| `IsActive` | Logical | N | Yes | |

**Validation:**
- `Conversion` required and > 0 when `AdditionalUnits` is set
- `ValuationMethod` cannot change once stock movements exist
- `HSNCode` required when company has GST enabled
- `ReorderLevel ≥ MinimumStock`
- Cannot delete an item with stock movements

### 2.9 Unit of Measure

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `Name` | String | **Y** | — | e.g. `Nos`, `Kgs` |
| `Symbol` | String | **Y** | — | |
| `FormalName` | String | N | — | |
| `IsSimpleUnit` | Logical | **Y** | Yes | Simple vs compound |
| `BaseUnit` | Unit ref | Cond. | — | For compound |
| `AdditionalUnit` | Unit ref | Cond. | — | For compound |
| `Conversion` | Number | Cond. | — | For compound |

### 2.10 Voucher Type

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `Name` | String | **Y** | — | e.g. `Sales`, `GST Sales` |
| `Parent` | VoucherType ref | N | — | Inheritance |
| `Class` | Enum | **Y** | — | `Accounting`, `Inventory`, `Accounting-cum-Inventory` |
| `NumberOfCopies` | Number | N | 1 | Print |
| `IsActive` | Logical | N | Yes | |
| `UseForPos` | Logical | N | No | |
| `UseForJobWork` | Logical | N | No | |
| `IsOptional` | Logical | N | No | |
| `DefaultLedger` | Ledger ref | N | — | Pre-fill |

### 2.11 Tax / GST rules

GST is not a single entity — it is a set of rate and classification records.

**GST Registration / Rate:**

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `RegistrationType` | Enum | **Y** | `Unregistered` | `Regular`, `Composition`, `Unregistered`, `Consumer`, `SEZ`, `Overseas` |
| `GSTIN` | String(15) | Cond. | — | Required if Regular/Composition |
| `StateCode` | String(2) | **derived** | GSTIN[0:2] | Drives CGST+SGST vs IGST |
| `EffectiveFrom` | Date | **Y** | — | Rates are dated |
| `HSNCode` | String | Cond. | — | For goods |
| `SACCode` | String | Cond. | — | For services |
| `CGSTRate` | Rate | N | 0 | Intra-state |
| `SGSTRate` | Rate | N | 0 | Intra-state |
| `IGSTRate` | Rate | N | 0 | Inter-state |
| `CessRate` | Rate | N | 0 | |

**Tax ledger classification** (binary evidence: `CGST`, `IGST`, `GSTR1*`, `GSTR2*`):

The binary carries the full GSTR-1 and GSTR-2 return schema as field names —
`GSTR1B2B`, `GSTR1B2CL`, `GSTR1CDNR`, `GSTR1EXP`, `GSTR1HSNSUMMARY`,
`GSTR1DOCSUMMARY`, `GSTR1TXPD`, `GSTR2AB2B`, `GSTR2AIMPG`, `GSTR2AISD`, and the
amendment variants (`*A` suffix). That is the return structure, not the
transaction structure — useful for report design, not for the core schema.

**Validation:**
- `CGST + SGST` applies when supplier state == place of supply; `IGST` otherwise
- Exactly one of (CGST+SGST) or IGST may be non-zero for a given rate record
- Rate records are **dated** — resolution picks the latest `EffectiveFrom ≤ voucher date`
- `GSTIN` checksum validated (15th character)

### 2.12 Cost Centre / Cost Category / Budget

| Entity | Fields |
|---|---|
| `Cost Category` | `Name` (Y), `AllocateRevenueItems` (N, No), `AllocateNonRevenueItems` (N, No) |
| `Cost Centre` | `Name` (Y), `Parent` (Y), `Category` (Y) |
| `Budget` | `Name` (Y), `Parent` (N), `PeriodFrom` (Y), `PeriodTo` (Y), `BudgetAmounts[]` |

**Validation:** cost centre allocations on a voucher must sum to the ledger entry
amount when the ledger has `IsCostCentresOn = Yes`.

### 2.13 Fiscal Period

Missing from the first pass of this document — added during reconciliation
(`RECONCILIATION.md` §1.4). Tally enforces period boundaries (the Gateway displays
`Current Period: 1-Apr-26 to 31-Mar-27`), so the lock must be modelled.

| Field | Type | Req | Default | Notes |
|---|---|---|---|---|
| `PeriodFrom` | Date | **Y** | FY start | |
| `PeriodTo` | Date | **Y** | FY end | |
| `IsLocked` | Logical | **Y** | No | Postings rejected when Yes |
| `LockedBy` | User ref | Cond. | — | Required when `IsLocked` |
| `LockedOn` | Date | Cond. | — | Required when `IsLocked` |
| `UnlockReason` | String | Cond. | — | Required to reopen |

**Validation:**
- `PeriodFrom < PeriodTo`
- Periods for a company must not overlap
- A voucher dated inside a locked period is rejected at save
- Reopening a locked period requires elevated permission and writes an audit record

---

## 3. Relationships

```
Company
 ├──1:N── Group ──1:N── Ledger
 │                        ├──1:N── BillAllocation
 │                        └──1:N── LedgerEntry ──1:N── CostCategoryAllocation
 │                                                          └──1:N── CostCentreAllocation
 ├──1:N── VoucherType ──1:N── Voucher
 │                              ├──1:N── LedgerEntry  (collection: Ledger Entries)
 │                              └──1:N── InventoryEntry (collection: Inventory Entries)
 ├──1:N── StockGroup ──1:N── StockItem ──1:N── Batch
 ├──1:N── Godown
 ├──1:N── Unit
 └──1:N── CostCategory ──1:N── CostCentre
```

**The critical relationship — Voucher → Ledger Entries:**

A voucher does **not** link to "a ledger". It links to **N ledger entries**, each
of which points at one ledger and carries a signed amount. The accounting
consequence is the *sum* of those entries.

```
Voucher (Sales, ₹11,800)
  ├── LedgerEntry → "ABC Ltd" (Debtor)     Dr  11,800
  ├── LedgerEntry → "Sales"                Cr  10,000
  ├── LedgerEntry → "CGST"                 Cr     900
  └── LedgerEntry → "SGST"                 Cr     900
```

**Invariant:** `Σ Dr == Σ Cr` for every voucher. This is the rule the whole
system rests on.

**Voucher → Inventory Entries** is independent of the ledger side. A Sales
voucher has both; a Receipt voucher has only ledger entries; a Stock Journal has
only inventory entries.

**Order cycle linkage** (not in the base schema but required):
`Purchase Order → Receipt Note → Purchase` and
`Sales Order → Delivery Note → Sales` link via a `TrackingNumber` on the
inventory entry, not via a voucher-to-voucher FK. That is worth knowing — it
means partial fulfilment is tracked per line, not per document.

---

## 4. Validation rules

### 4.1 The accounting invariant

| Rule | Enforcement |
|---|---|
| **Debits equal credits** | Per voucher, on accept. `Σ Dr − Σ Cr == 0` |
| Minimum two ledger entries | A voucher with one entry is invalid |
| No zero-amount entries | Each entry must be non-zero |

This is enforced at **accept time**, not at entry time — you can have an
unbalanced voucher on screen; you cannot save one.

### 4.2 Date boundaries

| Rule | Behaviour |
|---|---|
| Voucher date within company `BooksFrom`..period end | Reject |
| Voucher date in a **closed period** | Reject |
| Post-dated voucher requires `EffectiveDate` | Reject if missing |
| `BillDate ≤ VoucherDate` for `New Ref` | Reject |
| `EffectiveDate ≥ VoucherDate` for post-dated | Reject |

### 4.3 Unique naming

| Entity | Uniqueness scope |
|---|---|
| Company | Installation-wide |
| Ledger, Group, Stock Item, Voucher Type, Cost Centre | Per company |
| Voucher Number | Per voucher type, per company, per period — **gap-free** |
| Bill Name | Per ledger |

Gap-free numbering is a statutory requirement in India. It cannot be a database
sequence (those leave gaps on rollback); it must be a locked counter incremented
inside the posting transaction.

### 4.4 Field-level validation semantics

The manual is precise about how `Validate` behaves, and it is unusual:

> *"This attribute checks if the given condition is satisfied. Unless the given
> condition for 'Validate' is satisfied, the user cannot move further, i.e., the
> cursor remains placed on the current field without moving to the subsequent
> field. **It does not display any error message.**"*

That is a hard block with **no feedback**. A clean-room design should improve on
this — block *and* explain — but the semantics are worth noting: validation is
enforced by refusing to advance focus, not by a modal.

Related field attributes:

| Attribute | Behaviour |
|---|---|
| `Validate` | Condition must hold or focus cannot advance. Silent. |
| `Unique` | Value must be unique in scope |
| `Notify` | Warning, does not block |
| `Control` | Form/report-level gating |
| `Skip` | Field cannot receive focus at all |
| `Inactive` | Shown but disabled |

### 4.5 Referential integrity

| Rule |
|---|
| Cannot delete a Group with children or ledgers |
| Cannot delete a Ledger with journal entries |
| Cannot delete a Stock Item with movements |
| Cannot delete a Voucher Type in use |
| Cannot change `ValuationMethod` once movements exist |
| Cannot change a Ledger's `Parent` across `PrimaryGroup` boundaries without adjustment |

### 4.6 Inventory-specific

| Rule |
|---|
| Outward qty ≤ available qty (unless negative stock allowed) |
| `BatchName` required if item is batch-wise |
| `ExpiryDate` required if batch tracking includes expiry |
| `Rate` required for outward movements |
| `GodownName` required if >1 godown exists |
| `Conversion > 0` if `AdditionalUnits` set |

### 4.7 Tax-specific

| Rule |
|---|
| CGST+SGST xor IGST (never both) |
| Rate resolved by `EffectiveFrom ≤ voucher date` |
| `PartyGSTIN` required for B2B (`RegistrationType = Regular`) |
| `HSNCode` required when GST enabled and item is goods |
| GSTIN checksum valid |

---

## 5. What this means for a clean-room implementation

**Do not try to read Tally's SDB files.** They are AES-256 encrypted with a
key file (`TSDBK1800_*.001`) that is itself protected. The effort is better spent
modelling the objects, which are fully documented and which the binary exposes.

**Model `Amount` as `(value, DrCr)`**, not a bare decimal. This is the single
highest-leverage decision. Tally's entire reporting layer assumes money carries a
side; a model without it will need sign-fixing logic scattered everywhere.

**Model the voucher as a document over N ledger entries**, not as a row with
debit/credit columns. The N-entry model is what makes multi-line vouchers, tax
splits and cost-centre allocations fall out naturally.

**Keep `ClosingBalance` derived.** Tally exposes it as a method, not a stored
field. Storing it invites drift between the balance and the entries that produce
it.

**Gap-free numbering needs an explicit lock**, not a sequence.

**Validation is silent-block in Tally.** Keep the block, add the message.

---

## 6. Evidence summary

| Claim | Source |
|---|---|
| SDB container + AES-256 | `\x89SDB` magic in installed `.dat`/`.tip`; entropy 7.9994; `TSDBK1800`, `BOBAES256CBC` in binary |
| 64 KiB page size | Header offset `0x24` = `65536` in both files |
| Type system | TDL Reference Manual §4.5, Table 2.1 |
| Object types | Manual §1.2 "Tally Objects Types"; binary object vocabulary |
| Voucher structure + 6 collections | Manual §2 "The Structure of a Voucher Object" (pp. 152–153) |
| Voucher classification | Manual §1.1–1.3 (pp. 151–152) |
| `Validate` semantics | Manual §3.1 "Field Level Attribute - Validate" (p. 146) |
| `Unique`, `Notify`, `Control` | Manual TOC pp. 147–149 |
| Bill allocation model | Manual §2880 `$(Ledger,@@PartyLedger).BillAllocations[1].OpeningBalance`; binary `BillAllocations` |
| GST return schema | Binary field names `GSTR1B2B` … `GSTR2BISDCDN` |
| Field names (`OPENINGBALANCE`, `CLOSINGBALANCE`, `VCHKEY`, `VCHNUMBER`) | Binary `.rdata`, 1,973 uppercase attribute symbols |

**Not claimed:** exact byte layout of SDB pages, the key derivation for
`TSDBK1800`, or any field not evidenced above. The data files are encrypted;
everything here comes from the object model, which is the actual contract.
