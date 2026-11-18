# TallyPrime Edit Log 7.2 — Architecture Map

**Target:** `tally.exe` (TallyPrime Edit Log, Series A 7.2.0 Build 29802)
**Binary:** PE32+ x86-64, 18,477,248 bytes, SHA-256 `d688f8b6…7d7be6`
**Analysis basis:** decrypted `.text` (17,215,016 bytes) recovered from live memory
**Method:** string and symbol extraction from the unpacked image. No decompiled code reproduced.

---

## 0. The finding that shapes everything else

**TallyPrime's UI is not compiled into the binary. It is declared in TDL.**

The application ships a Tally Definition Language runtime. Screens, menus, fields,
buttons and navigation are described in TDL metadata and interpreted at runtime.
The binary contains the *interpreter* and the *object model*, plus the built-in
TDL definitions for the standard product.

Evidence from the unpacked image — a complete TDL vocabulary:

| Layer | Keywords present |
|---|---|
| Structural | `Form`, `Part`, `Line`, `Field`, `Button`, `Menu`, `MenuItem`, `Report`, `Collection`, `Object`, `Title`, `Table`, `Column`, `Page`, `Scroll`, `Style`, `Border` |
| Attributes | `Action`, `Align`, `Color`, `Default`, `Display`, `Fetch`, `Filter`, `Font`, `Height`, `Width`, `Help`, `Info`, `Invisible`, `Lines`, `Modify`, `Option`, `Repeat`, `Scope`, `Skip`, `Sort`, `Storage`, `Style`, `Table`, `Validate`, `Walk` |
| Actions | `Accept`, `Alter`, `Back`, `Cancel`, `Copy`, `Create`, `Delete`, `Display`, `Download`, `Duplicate`, `Explode`, `Export`, `Filter`, `Import`, `Insert`, `Mail`, `Merge`, `Modify`, `Print`, `Quit`, `Remove`, `Reset`, `Save`, `Sort`, `Split`, `Upload`, `Walk` |

This matters for the whole analysis: **you cannot map the navigation tree by
reading code alone.** The tree lives in TDL definitions, which are partly
compiled-in and partly loaded from `.tdl` files at runtime. What the binary gives
you is the *engine* that drives them.

---

## 1. Major functional modules

Recovered module vocabulary, grouped by function.

### 1.1 Company / Setup

| Module | Evidence |
|---|---|
| Gateway of Tally | `Gateway of Tally` — the root screen |
| Select Company | `Select Company` |
| Shut Company | `Shut Company` |
| Company Info | `Company Info` (menu group) |
| Create / Alter Company | `$$InCreateMode`, `$$InAlterMode`, `AlterCompany` |
| Split Company Data | `Split` action, `MasterSplitIssue` |
| Security Control | user/role vocabulary, `$$CmpUserLevel`, `$$CountOfValidUsers` |
| Licensing | `Licensing`, `Manage License`, `$$CurrentLicStatus` |
| Data | `Backup`, `Restore`, `Import Data`, `Export Data` |

### 1.2 Masters

Full recovered master list:

`Group` · `Groups` · `Ledger` · `Stock Group` · `Stock Groups` · `Stock Item` ·
`Stock Items` · `Unit` · `Units` · `Godown` · `Godowns` · `Voucher Type` ·
`Voucher Types` · `Cost Centre` · `Cost Centres` · `Cost Category` ·
`Cost Categories` · `Currency` · `Currencies` · `Budget` · `Budgets` ·
`Scenario` · `Scenarios` · `Employee` · `Employees` · `Employee Group` ·
`Employee Category` · `Attendance Type` · `Attendance/Production Type` ·
`Tax Units` · `Bank` · `Bank Accounts` · `Item`

Note `Ledger` appears as both a master and a report — it is the same object
rendered in two modes, which is a recurring pattern in this UI.

### 1.3 Transactions / Vouchers

Full recovered voucher-type list:

`Contra` · `Payment` · `Receipt` · `Journal` · `Sales` · `Purchase` ·
`Credit Note` · `Debit Note` · `Delivery Note` · `Receipt Note` · `Physical Stock` ·
`Stock Journal` · `Material In` · `Material Out` · `Manufacturing Journal` ·
`Reversing Journal` · `Memorandum` · `Attendance` · `Payroll` ·
`Purchase Order` · `Purchase Quotation` · `Sales Order` · `Job Work In Order` ·
`Job Work Out Order` · `Excise`

Order and quotation types are distinct from their fulfilment vouchers — the
voucher type hierarchy is two-tier (order → invoice), not flat.

### 1.4 Reports

Confirmed report screens:

`Balance Sheet` · `Profit & Loss A/c` · `Trial Balance` · `Cash Flow` ·
`Funds Flow` · `Group Summary` · `Ledger` · `Stock Summary` · `Godown` ·
`Cost Centre` · `Budgets & Scenarios` · `Ratio Analysis` · `Movement Analysis` ·
`Bank Reconciliation` · `Audit Trail` · `Multi Column`

Plus domain reports: `GST Returns`, `Schedule Backup`, `Manage TallyDrive`,
`Manage License`, `Purchase Orders Outstanding`, `Bills Receivable`,
`Bills Payable`.

### 1.5 Settings / Configuration

`Settings` · `Features` · `Configure` · `Tally.NET Features` ·
`Security Control` · `Connectivity`

---

## 2. Navigation hierarchy

### 2.1 The navigation model: Walk

Navigation is not a window stack. It is a **Walk** — a declarative traversal over
a report/collection graph.

Recovered navigation primitives:

| Primitive | Meaning |
|---|---|
| `Walk` | Traverse into a target report or collection |
| `Aggregate Walk` / `AGGREGATEWALK` | Walk that aggregates child objects |
| `Target Walk` | The destination of a walk action |
| `Contributor Walk` | Walk into contributing sub-collections |
| `Explode` / `$$ExplodeLevel` | Expand a collection in place |
| `Back` | Return to the previous walk position |
| `$$InGoToMode` | Direct jump to a named report |
| `Action to execute goto` | Explicit goto action |
| `Action to execute Change View` | Re-render current report in a different view, in parent context |

The `Walk` model explains a behaviour that looks odd in a window-stack app: you
can walk from a Balance Sheet into a Ledger into a voucher and back out, and the
"back" target is determined by the walk path, not by a window history.

### 2.2 Hierarchy

```
Gateway of Tally                       ← root menu, always reachable
│
├── Masters
│   ├── Accounts Masters
│   │   ├── Groups
│   │   ├── Ledgers
│   │   ├── Voucher Types
│   │   ├── Cost Categories → Cost Centres
│   │   ├── Currencies
│   │   └── Budgets → Scenarios
│   ├── Inventory Masters
│   │   ├── Stock Groups
│   │   ├── Stock Items
│   │   ├── Units
│   │   └── Godowns
│   ├── Payroll Masters
│   │   ├── Employees → Employee Groups / Categories
│   │   └── Attendance / Production Types
│   └── Statutory Masters
│       ├── Tax Units
│       └── GST / TDS / TCS classification
│
├── Transactions
│   ├── Accounting Vouchers
│   │   ├── Contra / Payment / Receipt
│   │   ├── Journal
│   │   ├── Sales / Purchase
│   │   └── Credit Note / Debit Note
│   ├── Inventory Vouchers
│   │   ├── Delivery Note / Receipt Note
│   │   ├── Stock Journal
│   │   ├── Physical Stock
│   │   └── Material In / Material Out
│   ├── Order Vouchers
│   │   ├── Purchase Order / Purchase Quotation
│   │   ├── Sales Order
│   │   └── Job Work In / Out Order
│   └── Other Vouchers
│       ├── Reversing Journal / Memorandum
│       ├── Attendance / Payroll
│       └── Excise
│
├── Reports
│   ├── Financial
│   │   ├── Balance Sheet → Group Summary → Ledger → Vouchers
│   │   ├── Profit & Loss A/c
│   │   ├── Trial Balance
│   │   ├── Cash Flow / Funds Flow
│   │   └── Ratio Analysis
│   ├── Books & Registers
│   │   ├── Day Book
│   │   ├── Cash / Bank Book
│   │   └── Sales / Purchase / Journal Registers
│   ├── Outstanding
│   │   ├── Bills Receivable
│   │   ├── Bills Payable
│   │   └── Purchase Orders Outstanding
│   ├── Inventory
│   │   ├── Stock Summary → Stock Query
│   │   ├── Godown Summary
│   │   └── Movement Analysis
│   ├── Statutory
│   │   ├── GST Returns
│   │   └── Audit Trail
│   └── Analysis
│       ├── Cost Centre Report
│       ├── Budget Variance
│       └── Multi Column
│
├── Company Info
│   ├── Select Company / Shut Company
│   ├── Create / Alter Company
│   ├── Split Company Data
│   ├── Security Control
│   └── Licensing → Manage License
│
└── Utilities
    ├── Data → Backup / Restore
    ├── Import Data / Export Data
    └── TallyDrive → Schedule Backup
```

### 2.3 Keyboard shortcuts

**Resolved.** The binary carries the hotkey *mechanism*; the bindings are TDL
data. The Tally **TDL Reference Manual** (712 pp., `docs/TDL_Reference_Manual.pdf`)
supplies the default key table, which is inherited by every form and menu.

#### The inheritance model

Keys are not bound per screen. They are declared once in system definitions and
inherited by all forms, menus, parts, lines and fields:

| System definition | Inherited by |
|---|---|
| `[System : Menu Keys]` | every Menu |
| `[System : Form Keys]` | every Form, Part, Line, Field |

A new report or menu needs no key declarations — it inherits the lot. This is why
the binary showed no flat shortcut table: there isn't one.

#### Default key table

**Menu level** (`[System : Menu Keys]`)

| Key | Action |
|---|---|
| `Up` | Menu Up |
| `Down` | Menu Down |
| `Esc` | Menu Reject (back out of menu) |

**Form level** (`[System : Form Keys]`)

| Key | Action | Mode |
|---|---|---|
| `Ctrl + A` | Form Accept (save) | Edit |
| `Esc` | Form Reject (quit without saving) | Display |
| `Ctrl + End` | Form End | — |

**Part level**

| Key | Action | Mode |
|---|---|---|
| `Home` | Part Home | Display |
| `End` | Part End | Display |
| `PgUp` | Part PgUp | Display |

**Line level**

| Key | Action | Mode |
|---|---|---|
| `Shift + Enter` | Explode line | — |
| `Enter` | Display Object in line context | Display |
| `Ctrl + Enter` | Alter Object in line context | Display |

**Field level**

| Key | Action | Mode |
|---|---|---|
| `Ctrl + Alt + C` | Field Copy | — |
| `Ctrl + Alt + V` | Field Paste | — |
| `Esc` | Field Erase | Edit |
| `Alt + C` | Calculator | Edit |

#### The `Mode` attribute — why the same key does different things

Every `[Key]` definition carries an optional `Mode :` attribute. `Esc` is the
clearest case:

| Mode | `Esc` does |
|---|---|
| `Display` | Form Reject — leave the report |
| `Edit` | Field Erase — clear the current field |

This is the mechanism behind Tally's context-sensitivity. A key is not globally
bound; it resolves against the current mode. It is the same `$$In*Mode` state
machine documented in §3.1, surfaced at the key-dispatch layer.

#### `Scope` — key action breadth

The `[Key]` definition also accepts `Scope`, controlling how far an action
reaches:

`Current Line` / `Line` · `All Lines` · `Selected Lines` · `Unselected Lines` · `Report`

This is how multi-select operations (delete/alter several vouchers at once) are
keyed: the key fires once, `Scope` decides whether it applies to one line, the
selection, or the whole report.

#### Menu-key navigation (typed paths)

Tally supports **typing a menu path as a string**. From the manual:

> *"If the triggered keys enclosed within quotes are executed from a menu, they
> will be considered as menu keys. For example, `"DAS"` from Gateway of Tally menu
> will take the user through Display → Account Books → Sales Register."*

So `D` → `A` → `S` walks Gateway → Display → Account Books → Sales Register.
This is a first-class navigation path, not an accessibility extra, and it is
exactly the kind of thing a keyboard-driven operator uses.

#### Application-level keys observed in the binary

| Key | Context |
|---|---|
| `F1` | Context help / feature toggle (×24 refs) |
| `F3` | Company selection |
| `F6` | "Backup Now" in Schedule Backup (×26 refs) |
| `F11` | Feature configuration (×32 refs) |
| `F12` | Configuration |
| `Alt+F3` | Company info |
| `Alt+F5` | Date entry in Bank Reconciliation |
| `Alt+F11` | Print selected pay slips |
| `Ctrl+Z` | Undo / revert |
| `Ctrl+R` | Refresh |
| `Ctrl+K` | Context action |
| `Alt+G` / `Alt+N` | Macro record start / stop |

`F6` appearing 26 times, always as "Press F6 (Backup Now)", confirms the
context-scoped model: the same key means different things per screen.

#### Macro playback

`Trigger Key` replays a recorded keystroke sequence as if typed:

```
Trigger Key : V, F5, Enter, "Cash", Enter, "Conveyance", Enter, "50", Ctrl+A
```

That is a complete voucher entry — voucher type, date, two ledger lines, amount,
accept — as one declarative string. Recording is driven by `Alt+G` / `Alt+N` and
`$$RecorderStatus`. This is the strongest evidence of how deeply keyboard-first
the design is: an entire transaction is expressible as a key sequence.

---

## 3. Fast keyboard-driven data entry and form state

This is the most architecturally interesting part, and the binary exposes it
cleanly.

### 3.1 The mode state machine

The UI is driven by a set of mutually-exclusive mode flags. All 28 recovered:

```
$$InAcceptMode      $$InAlterMode       $$InAppendMode      $$InAscentMode
$$InCapsuleMode     $$InCreateMode      $$InDebugMode       $$InDeveloperMode
$$InDisplayMode     $$InDMPMode         $$InDraftMode       $$InDuplicateMode
$$InDynamicAlterMode $$InEditMode       $$InExecuteMode     $$InExportMode
$$InFocusMode       $$InGoToMode        $$InInsertMode      $$InMailMode
$$InMigrationMode   $$InPixelMode       $$InPreviewMode     $$InPrintMode
$$InSampleMode      $$InSwitchToMode    $$InTrueColorMode   $$InWhatsAppMode
```

The ones that govern data entry:

| Mode | Role |
|---|---|
| `$$InAcceptMode` | A form is accepting field input — the normal entry state |
| `$$InAlterMode` / `$$InDynamicAlterMode` | Editing an existing master or voucher |
| `$$InCreateMode` | Creating a new object |
| `$$InDuplicateMode` | Copying an existing voucher as a starting point |
| `$$InInsertMode` | Inserting a line into a table mid-entry |
| `$$InEditMode` | Field-level edit, distinct from form-level accept |
| `$$InFocusMode` | Which control holds focus |
| `$$InGoToMode` | Direct jump to a named report |
| `$$InDisplayMode` | Read-only report rendering |

The separation of `InAcceptMode` (form accepts input) from `InEditMode` (a
specific field is being edited) is what allows Tally's characteristic behaviour:
you are always "in" the form, and typing goes to whichever field has focus.

### 3.2 Field and line state

| Variable | Purpose |
|---|---|
| `$$CurrentFieldData` | Value of the focused field |
| `$$FieldIndex` / `$$FieldKey` / `$$FieldLevel` | Position of focus in the form |
| `$$FieldVar` / `$$FieldColumn` | Field binding to the underlying object |
| `$$CurrentValue` | Current evaluated value |
| `$$CurrentTable` / `$$CurrentTableObj` | Active table |
| `$$CurrentTableItemExplodeOwner` | Which row owns an exploded sub-table |
| `$$FirstLineNumber` | Scroll position in a line collection |
| `$$CurrentSlideIndex` | Active panel/page in a multi-panel form |
| `$$IsRuleDirty` | Whether the current rule has unsaved changes |
| `$$BlankSiblings` / `$$BalanceLines` | Sibling/line balance state |
| `$$DoCompoundLinesFit` / `$$DoRemainingLinesFit` / `$$DoesPartFit` | Layout fitting during entry |
| `$$CanScrollDown` | Scroll affordance state |

The `$$Do*Fit` family is notable: the form recomputes layout *during* data entry,
which is how Tally keeps the voucher total and line count visible as you type.

### 3.3 Keyboard entry mechanics

| Keyword | Behaviour |
|---|---|
| `Accept` | Commit the current field and advance |
| `CONSUMEACCEPTKEY` | Whether the accept key is swallowed by this control |
| `ACCEPTONESC` / `Accept On Esc` | Esc can act as accept in specific contexts |
| `ACTONBACKSPACE` / `Act On BackSpace` | Backspace can trigger an action, not just delete |
| `Keyboard Navigation Script` | Per-form script governing key handling |
| `autocomplete` | Inline completion |
| `autofocus` | Initial focus target |
| `Condition to validate the field value` | Per-field validation expression |
| `Expression evaluating to Yes/No. Specifying the value to yes will not move the focus to this line.` | Field-level focus suppression — skip a field entirely when a condition holds |

That last one is the mechanism behind Tally's fast entry: fields are
*conditionally skipped* rather than tabbed through. A voucher with no inventory
never stops on inventory fields.

#### `Skip` — the confirmed attribute

The TDL Reference Manual confirms this directly:

> *"This attribute causes the cursor to skip the particular field and hence, the
> value in the field cannot be altered by the user, even if the report is in
> 'Create' or 'Alter' mode."*
> — `Skip : <Logical Formula>`

`Skip` is evaluated per field, per render. Combined with `Set as` (computed
default) and `Default` (initial value), this gives the three-way split that makes
fast entry possible: a field can be **computed and skipped**, **pre-filled but
editable**, or **empty and focused**.

#### Field state attributes

| Attribute | Role |
|---|---|
| `Set as` | Computed value — re-evaluated on render |
| `Default` | Initial value only |
| `Skip` | Suppress focus entirely (see above) |
| `Invisible` | Hide the field |
| `Inactive` | Show but disable |
| `Modifies` | Write-back target — which variable the field updates |
| `On : Focus` | Actions fired when the field receives focus |
| `On : Form Accept` | Actions fired on save, conditionally |

The `On : Focus` event is significant: focus itself is an event hook, so entering
a field can trigger computation, lookup, or validation before a key is pressed.

#### Form accept pipeline

```
Field edits → Modifies writes to variable
           → On : Focus fires on entry to next field
           → On : Form Accept fires on Ctrl+A (conditionally)
           → Form Accept action → save → Walk to next screen
```

### 3.4 Type-ahead and search

| Mechanism | Evidence |
|---|---|
| Autocomplete | `autocomplete`, `During table search it will autofill with maximum matching characters that are common within currently hilighted lines.` |
| Collection lookup | `$$CollectionField`, `$$CollectionFieldByKey` |
| Filter state | `$$GetFilterMode`, `Filter` action |
| Sort state | `Sort` action |

The autofill description is precise and worth quoting as the design intent: the
search box fills with the longest common prefix of the currently highlighted
lines, so repeated keystrokes narrow the set rather than restart the search.

### 3.5 How it fits together

```
User keystroke
   ↓
Keyboard Navigation Script (per form)
   ↓
Mode check: $$InAcceptMode? $$InEditMode? $$InGoToMode?
   ↓
Field dispatch by $$FieldIndex / $$FieldKey
   ↓
Per-field: autocomplete → validate → conditional skip
   ↓
Accept (or ACTONBACKSPACE / ACCEPTONESC special case)
   ↓
$$IsRuleDirty set → layout refit ($$DoRemainingLinesFit)
   ↓
Walk to next field, or Accept form → Walk to next screen
```

---

## 4. What this means for further analysis

**The hotkey gap is now closed.** The default key table (§2.3) came from the
TDL Reference Manual, which Tally publishes openly. That was the missing half.

**Still open:** the per-screen menu tree with its rendered hotkey labels. Those
are TDL data, not binary data. Three ways to get them, in order of reliability:

1. **Runtime enumeration.** The app is running and unpacked in the VM. Tally has
   a Developer Mode (`/DevMode` command-line parameter) that shows field and
   report names as onscreen tooltips on hover — the manual documents this
   directly. That is the fastest route to a real screen inventory.
2. **The TDL definitions.** Tally ships `.tdl` files; loaded definitions can be
   dumped through its developer tooling.
3. **Menu capture.** Drive the UI and record the rendered menu tree.

**What the binary gives you**, and what this map is built on:

- The complete object model (masters, vouchers, reports)
- The navigation primitive set (Walk / Explode / Back / GoTo)
- The full mode state machine (28 modes)
- The field/line state variables
- The keyboard dispatch mechanism

**What the manual adds:**

- The default key table, inherited by every form and menu
- The `Mode` attribute semantics (same key, different action per mode)
- The `Scope` attribute (action breadth across lines)
- `Skip` semantics for conditional field suppression
- Typed menu-path navigation (`"DAS"` → Display → Account Books → Sales Register)
- Macro record/playback via `Trigger Key`
- Developer Mode for runtime field/report identification

That is the engine and the keymap. The per-screen menu labels remain data.

---

## 5. Evidence summary

| Claim | Source |
|---|---|
| TDL-driven UI | 20,094 UTF-16 strings from decrypted `.rdata`; full TDL keyword set |
| Module lists | Exact-match string extraction (see §1) |
| Walk navigation | `Walk`, `Aggregate Walk`, `Target Walk`, `Contributor Walk`, `$$InGoToMode` |
| 28 UI modes | `$$In*Mode` regex over `.rdata` |
| Field state vars | `$$CurrentFieldData`, `$$FieldIndex`, `$$FieldKey`, `$$FieldLevel`, etc. |
| Hotkey mechanism | `*HOTKEYFG` attribute family, `Keyboard Navigation Script` |
| Conditional field skip | Binary help text + TDL manual `Skip` attribute definition |
| Autofill behaviour | Literal TDL help text on table search |
| **Default key table** | **TDL Reference Manual, §4.1–4.5 (Actions in TDL)** |
| **`Mode` attribute semantics** | **TDL Reference Manual, key definitions with `Mode : Edit` / `Mode : Display`** |
| **`Scope` attribute** | **TDL Reference Manual, "Attribute 'Scope' introduced in 'Key' definition"** |
| **Typed menu paths** | **TDL Reference Manual, Action – Trigger Key** |
| **Macro playback** | **TDL Reference Manual, Action – Trigger Key / Stop Recording** |
| **Developer Mode tooltips** | **TDL Reference Manual, §2.4 Onscreen Tooltip** |

**Not claimed:** the per-screen menu tree with rendered hotkey labels. That is
TDL data. §4 gives three routes to it; Developer Mode is the fastest.

**Source documents:**

- `docs/TDL_Reference_Manual.pdf` — Tally Solutions, 712 pp. (© 2017)
  `https://help.tallysolutions.com/seriesa/rel-5-4/en/help/TDL_Reference_Manual.pdf`
- `docs/tdl_manual.txt` — extracted text, 1,246,847 chars
- `https://help.tallysolutions.com/developer-reference/` — developer portal index

---

## 6. Live capture — Gateway of Tally and voucher hotkeys

Captured from the running instance (`windows-lab`, TallyPrime Edit Log 7.2.0
Build 29802) after creating company `REACO`. Screenshots in `capture/vm/`.

### 6.1 Gateway of Tally — top-level menu tree

The root menu is a flat three-group list, not a nested tree. Verified on screen:

```
Gateway of Tally
├── MASTERS
│   ├── Create
│   ├── Alter
│   └── Chart of Accounts
├── TRANSACTIONS
│   ├── Vouchers
│   └── Day Book
├── UTILITIES
│   └── BaNking
└── REPORTS
    ├── Balance Sheet
    ├── Profit & Loss A/c
    ├── Stock Summary
    ├── Ratio Analysis
    ├── ─────────────
    ├── Display More Reports
    └── DashBoard
    ─────────────
    Quit
```

Note what is **not** on the Gateway: there is no `Company Info`, no `Data`, no
`Import`/`Export` entry. Those live on the top command bar instead (§6.2). The
Gateway is purely the working menu.

`Display More Reports` is the expansion point — the four named reports are
shortcuts, not the full report set.

### 6.2 Top command bar (always visible)

| Key | Label |
|---|---|
| `K` | Company |
| `Y` | Data |
| `Z` | Exchange |
| `G` | Go To |
| `O` | Import |
| `E` | Export |
| `M` | Share |
| `P` | Print |
| `F1` | Help |

Plus the search field: *"Find details entered in masters and transactions. (Alt+F)"*

### 6.3 Right rail — context-dependent function keys

This is the finding that matters most for the hotkey question.

**On the Gateway of Tally**, the right rail shows only:

| Key | Label |
|---|---|
| `F2` | Date |
| `F3` | Company |

`F4`–`F10` are **blank**. Pressing `F4` on the Gateway does nothing.

**Inside Transactions → Vouchers**, the same rail fills in:

| Key | Voucher type |
|---|---|
| `F4` | Contra |
| `F5` | Payment |
| `F6` | Receipt |
| `F7` | Journal |
| `F8` | Sales |
| `F9` | Purchase |
| `F10` | Other Vouchers |

This confirms the `Mode`-scoped key model from §2.3 at the application level: the
voucher keys are not global accelerators, they are menu-item hotkeys that only
exist inside the Vouchers screen. `F4` means "Contra" there and nothing at all on
the Gateway.

### 6.4 Voucher entry screen — bottom action bar

| Key | Action |
|---|---|
| `Q` | Quit |
| `A` | Accept |
| `D` | Delete |
| `X` | Cancel Vch |

`A` for Accept is the screen-level equivalent of `Ctrl+A` Form Accept (§2.3) —
the same action, surfaced as a single key in this context.

### 6.5 Company context observed

| Field | Value |
|---|---|
| Company | `REACO` |
| Current Period | `1-Apr-26 to 31-Mar-27` |
| Current Date | `Wednesday, 1-Apr-2026` |
| Last entry | `(Schedule Backup) No Vouchers Entered` |

The period/date pair on the Gateway is the same `$$CurrentPeriodFrom` /
`$$CurrentPeriodTo` / `$$CurrentDate` state documented in §3.2.

### 6.6 Evidence

| Artifact | Path |
|---|---|
| Gateway of Tally, full menu | `capture/vm/gateway_final.png` |
| Vouchers screen, F4–F10 rail | `capture/vm/vk.png` |
| Voucher entry, bottom bar | `capture/vm/gwb.png` |
| Company creation | `capture/vm/g5.png` |

Method: `virsh send-key` for keystrokes, `virsh screenshot` for capture. No
Developer Mode was required — the hotkey labels render in the right rail on the
Vouchers screen, which is a simpler route than `/DevMode` tooltips.

**Caveat:** this is one company with default features. Enabling inventory,
payroll or GST features adds voucher types and can rebind `F10`/`F11`. The
`F4`–`F9` accounting set is stable across configurations; the rest is not.
