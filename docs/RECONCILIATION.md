# Reconciliation — Design vs. Tally-Derived Schema

**Files reconciled:**
- `03_system_design.md` (622 lines) — clean-room design written *before* the schema analysis
- `02_tally_data_schemas.md` (546 lines) — schema derived *from* the Tally binary + manual

**Date:** 2026-11-19
**Verdict:** the two documents disagree on five substantive points. The schema
document is the more accurate description of how Tally actually works; the design
document is the better *target* in three of those five cases. Neither should be
deleted — they answer different questions.

---

## 0. Why they diverge

The design document was written from first principles against the feature list.
The schema document was written from evidence: the decrypted binary, the TDL
Reference Manual, and the installed data files.

So the divergences are not errors so much as **a design opinion meeting a
description of reality**. Where they differ, the question is not "which is right"
but "which should we build."

---

## 1. Conflict register

### 1.1 Money representation — **real conflict, schema wins**

| Document | Position |
|---|---|
| Design §2 | `debit` / `credit` as two columns, exactly one non-zero, `NUMERIC(19,4)` |
| Schema §1.2, §5 | `Amount` carries `DrCr` as a sub-type — money is a signed value with an explicit side |

**Assessment:** these are two different models, and the design document's is the
weaker one.

Two-column debit/credit is a legitimate accounting pattern — it is what most
ledgers use, and it makes "exactly one is non-zero" enforceable with a check
constraint. But it forces every consumer to compute the sign:

```sql
-- every report needs this
CASE WHEN debit > 0 THEN debit ELSE -credit END
```

Tally's model stores the sign with the value. That is why `OpeningBalance` and
`ClosingBalance` are typed `Amount (DrCr)` and not `Amount`.

**Resolution:** adopt the schema's model. One `amount NUMERIC(19,4)` plus a
`side` enum (`Dr`/`Cr`), or a signed `amount` with a documented convention. Keep
the design's `NUMERIC(19,4)` precision — that part was right.

**Action:** amend design §2 and §3.1.

---

### 1.2 Audit trail — **real conflict, design wins (deliberately)**

| Document | Position |
|---|---|
| Design §1.3 | Hash-chained append-only log: `entry_hash = SHA256(previous_hash ‖ …)` |
| Schema §2.5 | Tally's actual fields: `EnteredBy`, `AlteredBy`, `AlterId` (monotonic sequence) |

**Assessment:** this is the most important divergence, and it is not a mistake in
either document.

I checked whether Tally implements a hash chain. **It does not.** The binary
contains `SHA256`/`SHA512` and `SVShaHash`, but those are used for
licensing/signature work, not for a tamper-evident audit log. Tally's Edit Log is
a **sequence-numbered change record** — `AlterId` increments, `AlteredBy` records
who, and the log is append-only *by convention and access control*, not
cryptographically.

So:
- The schema document correctly describes Tally.
- The design document describes something **stronger than Tally**.

**Resolution:** keep both, clearly labelled. The design's hash chain is a genuine
differentiator — it makes "unalterable" a provable claim rather than an
access-control promise. But it is **not** what Tally does, and the schema document
should not be read as contradicting it.

**Action:** add a cross-reference. Schema §2.5 gains a note that `AlterId` is
Tally's mechanism and that a hash chain is an *addition*, not a description.
Design §1.3 gains a note that this exceeds Tally's model.

---

### 1.3 Voucher → ledger linkage — **apparent conflict, actually compatible**

| Document | Position |
|---|---|
| Design §3.2 | `voucher` → `journal_entry` → `journal_line[]` (three layers) |
| Schema §3 | `Voucher` → `LedgerEntry[]` directly (two layers) |

**Assessment:** not a real conflict. The design inserts an explicit
`journal_entry` between voucher and lines; Tally collapses them, because a
voucher *is* its entry.

The design's three-layer model exists to support cases where one voucher produces
multiple journal entries (payroll runs, forex revaluation, depreciation). Tally
handles those as separate vouchers.

**Resolution:** keep the three-layer model for the design — it is more flexible
and costs little. But document that for ordinary vouchers the mapping is 1:1, so
the extra layer is not overhead in the common case.

**Action:** no change required. Add a clarifying sentence to design §3.2.

---

### 1.4 Period locking — **design-only, schema silent**

| Document | Position |
|---|---|
| Design §1.4 | Explicit `period_lock` record; postings into locked periods rejected at DB level |
| Schema §4.2 | Mentions "closed period → reject" as a validation rule, but defines no lock entity |

**Assessment:** the schema document states the *rule* but never models the
*mechanism*. That is a gap in the schema document, not a disagreement.

**Resolution:** the design's `fiscal_period` entity should be added to the schema
document's entity list. Tally does have period control (the Gateway shows
`Current Period: 1-Apr-26 to 31-Mar-27`), so this is a real Tally concept that
the schema document under-specified.

**Action:** add `FiscalPeriod` to schema §2.

---

### 1.5 Validation feedback — **design wins**

| Document | Position |
|---|---|
| Design §… (implicit) | Reject with a message |
| Schema §4.4 | Tally's `Validate` is a **silent hard block** — cursor refuses to advance, no error shown |

**Assessment:** the schema document is describing Tally accurately (quoted from
the manual). The design document never addressed it.

**Resolution:** the design should explicitly adopt "block **and** explain." Silent
validation is a usability defect. The schema document already says this in §4.4.

**Action:** no conflict — the schema document already recommends the improvement.

---

## 2. Coverage comparison

What each document covers that the other does not.

### Only in `03_system_design.md`

| Topic | Why it matters |
|---|---|
| Stack choice (Postgres, deferred constraints) | Schema doc is storage-agnostic |
| Multi-user concurrency (optimistic locking, advisory locks) | Schema doc does not address concurrency |
| Permission model (RBAC, row-level security) | Schema doc has no security model |
| Branch sync topology | Schema doc is single-node |
| Backup and restore drills | Schema doc does not cover operations |
| Banking (feeds, reconciliation engine, payment files) | Schema doc has no banking entities |
| Payroll | Schema doc has no payroll entities |
| Build order and phasing | Schema doc has no sequencing |
| Scope cuts (LIFO, branch replication, etc.) | Schema doc is descriptive, not prescriptive |

### Only in `02_tally_data_schemas.md`

| Topic | Why it matters |
|---|---|
| **SDB container + AES-256 encryption** | Design doc assumes plaintext Postgres; Tally's files are encrypted |
| Exact field lists with types, required flags, defaults | Design doc has column sketches, not full schemas |
| `Amount`/`Quantity`/`Rate` compound type system | Design doc treats money as a scalar |
| Bill allocation model (`BillwiseDetails`) | Design doc mentions bill-by-bill but does not model it |
| Six voucher entry collections + three voucher classes | Design doc has one line type |
| Inventory entry fields (batch, expiry, godown, tracking number) | Design doc has a simplified stock ledger |
| GST rate resolution by `EffectiveFrom` | Design doc has a tax interface, not rate records |
| GSTR-1/GSTR-2 return field set | Not in design doc |
| `Validate`/`Unique`/`Notify`/`Control`/`Skip` semantics | Not in design doc |
| Gap-free numbering requirement | Design doc does not mention it |

---

## 3. What to do

### 3.1 Immediate edits (small, high value)

1. **Design §2 + §3.1** — replace two-column debit/credit with signed `Amount` +
   side. Keep `NUMERIC(19,4)`.
2. **Design §1.3** — add: *"This exceeds Tally's model. Tally uses a monotonic
   `AlterId` sequence; the hash chain is an addition, not a description."*
3. **Schema §2.5** — add: *"`AlterId`/`AlteredBy` are Tally's audit mechanism. A
   hash-chained log is a stronger alternative, documented in `03_system_design.md` §1.3."*
4. **Schema §2** — add `FiscalPeriod` entity (period lock record).
5. **Design §3.2** — add: *"For ordinary vouchers the voucher↔journal_entry
   mapping is 1:1; the extra layer exists for payroll, forex revaluation and
   depreciation."*

### 3.2 Structural recommendation

**Keep both files. Do not merge.**

They serve different purposes and merging them would lose information:

| File | Question it answers |
|---|---|
| `02_tally_data_schemas.md` | *How does Tally model this?* — descriptive, evidence-based |
| `03_system_design.md` | *How should we build this?* — prescriptive, opinionated |

A merged document would have to constantly qualify every statement with "Tally
does X, we do Y," which is exactly the distinction worth preserving.

**Renamed for clarity — done.** The original numbering (`02_` twice) was confusing:

```
01_architecture_map.md       how the UI works
02_tally_data_schemas.md     how the data works   (was 02_data_schemas.md)
03_system_design.md          how we build it      (was 02_system_design.md)
```

A clean progression: UI → data → build. All cross-references updated.

### 3.3 What I would not do

- **Do not** retrofit the design document with every Tally field. It is a design,
  not a spec; field-level detail belongs in the schema document.
- **Do not** add the hash chain to the schema document. That document describes
  Tally, and Tally does not have one.
- **Do not** reconcile the stack choice — the schema document is deliberately
  storage-agnostic, which is correct for a reverse-engineering artifact.

---

## 4. The one thing worth flagging loudly

The design document's §1.3 claims the hash-chained Edit Log is *"the single most
defensible feature in the whole system."*

That claim survives this reconciliation, and is strengthened by it: Tally — a
40-year-old product with an Edit Log feature — uses a sequence number and access
control, not cryptography. A hash chain is a real, cheap differentiator against
the incumbent.

But it is also a **claim about behaviour that must be true**, not a marketing
line. If the chain is not verified on read, or if the application can write
around it, it is theatre. Build the verification, not just the chain.
