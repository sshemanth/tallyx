/**
 * App shell — TallyPrime Gateway, sidebar navigation, navigation history stack,
 * keyboard dispatcher (F1–F9, Ctrl+A, Esc, Alt+C, Alt+G, typed menu paths),
 * and full drill-down across vouchers, reports, GST, banking, and masters.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type AuthUser,
  type Company,
  type CompanySummary,
  type CostCentre,
  type FiscalPeriod,
  type Ledger,
  type RatioAnalysisReport,
  type StockItem,
  type SubscriptionSummary,
  type TaxRateMaster,
  type VoucherType,
  type Warehouse,
  api,
  getActiveCompanyId,
  onAuthRequired,
  setApiContext,
} from './api.js';
import {
  DEFAULT_ENABLED_MODULES,
  type ModuleId,
  TALLYX_MODULES,
  normalizeModules,
} from './modules.js';
import {
  type Intent,
  type MenuPathResult,
  type ScreenState,
  attachDispatcher,
} from '../ui/dispatcher.js';
import { VoucherScreen } from '../ui/components/VoucherScreen.js';
import { FirstRunGuide, type GuideStep, useGuideDismissed } from './FirstRunGuide.js';
import {
  BalanceSheetScreen,
  ProfitAndLossScreen,
  StockSummaryScreen,
  TrialBalanceScreen,
} from '../ui/components/ReportScreens.js';
import type { DraftVoucherType, VoucherDraft } from '../ui/voucherDraft.js';
import type { LedgerMapping, TaxRateRecord, TaxRegistry } from '../domain/calculator.js';
import { fromDecimal } from '../domain/money.js';
import { CalculatorPane, type GoToAction, GoToModal } from './Overlays.js';
import {
  AuditLogView,
  BillsAndInterestView,
  BrsView,
  CostCentresAndBudgetsView,
  DayBookView,
  Gstr1View,
  Gstr3bView,
  RatioAnalysisView,
  StockAgeingView,
  VoucherDetailView,
} from './ErpViews.js';
import {
  AuthModal,
  AutomationAndComplianceView,
  BillingView,
  CompaniesAndConsolidatedView,
  ManufacturingAndPricingView,
  PayrollView,
} from './GoldViews.js';
import { MastersView } from './MastersView.js';

// ─────────────────────────────────────────────────────────────────────────
// Navigation model
// ─────────────────────────────────────────────────────────────────────────

type Screen =
  | { kind: 'home' }
  | { kind: 'voucher'; voucherType: DraftVoucherType }
  | { kind: 'trial-balance' }
  | { kind: 'pnl' }
  | { kind: 'balance-sheet' }
  | { kind: 'stock' }
  | { kind: 'stock-ageing' }
  | { kind: 'gstr1' }
  | { kind: 'gstr3b' }
  | { kind: 'statement'; ledgerId?: string }
  | { kind: 'daybook'; voucherTypeFilter?: string }
  | { kind: 'voucher-detail'; voucherId: string }
  | { kind: 'bills' }
  | { kind: 'brs' }
  | { kind: 'cost-centres' }
  | { kind: 'ratios' }
  | { kind: 'audit' }
  | { kind: 'masters' }
  | { kind: 'companies' }
  | { kind: 'payroll' }
  | { kind: 'manufacturing' }
  | { kind: 'automation' }
  | { kind: 'billing' };

const PRIMARY_VOUCHERS: ReadonlyArray<{
  key: string;
  label: string;
  type: DraftVoucherType;
  modules: readonly ModuleId[];
}> = [
  { key: 'F4', label: 'Contra', type: 'Contra', modules: ['accounting'] },
  { key: 'F5', label: 'Payment', type: 'Payment', modules: ['accounting', 'purchase'] },
  { key: 'F6', label: 'Receipt', type: 'Receipt', modules: ['accounting', 'invoicing'] },
  { key: 'F7', label: 'Journal', type: 'Journal', modules: ['accounting'] },
  { key: 'F8', label: 'Sales', type: 'Sales', modules: ['invoicing', 'sales'] },
  { key: 'F9', label: 'Purchase', type: 'Purchase', modules: ['purchase', 'invoicing'] },
];

const SECONDARY_VOUCHERS: ReadonlyArray<{
  label: string;
  type: DraftVoucherType;
  modules: readonly ModuleId[];
}> = [
  { label: 'Credit Note', type: 'Credit Note', modules: ['invoicing', 'sales'] },
  { label: 'Debit Note', type: 'Debit Note', modules: ['purchase', 'invoicing'] },
  { label: 'Sales Order', type: 'Sales Order', modules: ['sales'] },
  { label: 'Purchase Order', type: 'Purchase Order', modules: ['purchase'] },
  { label: 'Delivery Note', type: 'Delivery Note', modules: ['sales', 'inventory'] },
  { label: 'Receipt Note', type: 'Receipt Note', modules: ['purchase', 'inventory'] },
];

const REPORT_NAV: ReadonlyArray<{
  key?: string;
  label: string;
  screen: Screen;
  modules: readonly ModuleId[];
}> = [
  { key: 'F1', label: 'Trial Balance', screen: { kind: 'trial-balance' }, modules: ['accounting'] },
  { key: 'F2', label: 'Profit & Loss', screen: { kind: 'pnl' }, modules: ['accounting'] },
  { key: 'F3', label: 'Balance Sheet', screen: { kind: 'balance-sheet' }, modules: ['accounting'] },
  { key: 'F4', label: 'Stock Summary', screen: { kind: 'stock' }, modules: ['inventory'] },
  { label: 'Stock Ageing & Reorder', screen: { kind: 'stock-ageing' }, modules: ['inventory'] },
  { key: 'F10', label: 'Ratio Analysis', screen: { kind: 'ratios' }, modules: ['analytics'] },
];

const REGISTER_NAV: ReadonlyArray<{
  key?: string;
  label: string;
  screen: Screen;
  modules: readonly ModuleId[];
}> = [
  { key: 'F7', label: 'Day Book', screen: { kind: 'daybook' }, modules: ['accounting'] },
  { key: 'F6', label: 'Account Statement', screen: { kind: 'statement' }, modules: ['accounting', 'sales'] },
  { label: 'Bills & Interest', screen: { kind: 'bills' }, modules: ['invoicing', 'sales', 'purchase'] },
  { label: 'Bank Reconciliation', screen: { kind: 'brs' }, modules: ['accounting'] },
  { label: 'Cost Centres & Budgets', screen: { kind: 'cost-centres' }, modules: ['analytics'] },
];

const STATUTORY_NAV: ReadonlyArray<{
  key?: string;
  label: string;
  screen: Screen;
  modules: readonly ModuleId[];
}> = [
  { key: 'F5', label: 'GSTR-1', screen: { kind: 'gstr1' }, modules: ['accounting', 'invoicing'] },
  { label: 'GSTR-3B', screen: { kind: 'gstr3b' }, modules: ['accounting'] },
  { label: 'Edit Log (SHA-256)', screen: { kind: 'audit' }, modules: ['accounting', 'analytics'] },
  { label: 'Masters & Config', screen: { kind: 'masters' }, modules: ['accounting'] },
];

const GOLD_NAV: ReadonlyArray<{
  key?: string;
  label: string;
  screen: Screen;
  modules: readonly ModuleId[];
}> = [
  { key: 'F3', label: 'Companies & Group Consolidation', screen: { kind: 'companies' }, modules: ['analytics', 'accounting'] },
  { label: 'Payroll & Payslips', screen: { kind: 'payroll' }, modules: ['payroll'] },
  { label: 'BoM Manufacturing & Pricing', screen: { kind: 'manufacturing' }, modules: ['inventory', 'sales'] },
  { label: 'AI Scanner, 2B & Auto-BRS', screen: { kind: 'automation' }, modules: ['purchase', 'accounting'] },
  { label: 'Billing, Plans & Invoices', screen: { kind: 'billing' }, modules: ['accounting'] },
];

export interface AppProps {
  readonly initialOpenAuth?: boolean;
  readonly initialAuthTab?: 'login' | 'register';
  readonly initialOpenBilling?: boolean;
  readonly enabledModules?: readonly ModuleId[];
  readonly onUpdateModules?: (next: ModuleId[]) => void;
  readonly onBackToSite?: () => void;
}

// ─────────────────────────────────────────────────────────────────────────
// App
// ─────────────────────────────────────────────────────────────────────────

export function App(props: AppProps = {}): JSX.Element {
  const [screen, setScreen] = useState<Screen>(() =>
    props.initialOpenBilling ? { kind: 'billing' } : { kind: 'home' },
  );
  const [history, setHistory] = useState<Screen[]>([]);
  const [workingDate, setWorkingDate] = useState('2026-04-30');
  const [localModules, setLocalModules] = useState<ModuleId[]>([...DEFAULT_ENABLED_MODULES]);
  const activeModuleList = props.enabledModules ?? localModules;
  const activeModules = useMemo(() => new Set<ModuleId>(activeModuleList), [activeModuleList]);

  const [company, setCompany] = useState<Company | null>(null);
  const [companies, setCompanies] = useState<CompanySummary[]>([]);
  const [activeCompanyId, setActiveCompanyId] = useState<string>(getActiveCompanyId());
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [subscription, setSubscription] = useState<SubscriptionSummary | null>(null);
  const [hideDemoLogin, setHideDemoLogin] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [periods, setPeriods] = useState<FiscalPeriod[]>([]);
  const [ledgers, setLedgers] = useState<Ledger[]>([]);
  const [voucherTypes, setVoucherTypes] = useState<VoucherType[]>([]);
  const [stockItems, setStockItems] = useState<StockItem[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [costCentres, setCostCentres] = useState<CostCentre[]>([]);
  const [taxRateRows, setTaxRateRows] = useState<TaxRateMaster[]>([]);
  const [seeded, setSeeded] = useState<boolean | null>(null);

  const [showGoTo, setShowGoTo] = useState(false);
  const [showCalc, setShowCalc] = useState(false);
  const [showAuth, setShowAuth] = useState(Boolean(props.initialOpenAuth));
  const [showModules, setShowModules] = useState(false);
  const [menuHud, setMenuHud] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const navigateTo = useCallback((next: Screen) => {
    setNotice(null);
    setError(null);
    setMenuHud('');
    setMobileNavOpen(false);
    setScreen((prev) => {
      setHistory((h) => [...h, prev]);
      return next;
    });
  }, []);

  const popScreen = useCallback(() => {
    setError(null);
    setMenuHud('');
    setHistory((h) => {
      if (h.length === 0) {
        setScreen({ kind: 'home' });
        return h;
      }
      const prev = h[h.length - 1]!;
      setScreen(prev);
      return h.slice(0, -1);
    });
  }, []);

  // ── Bootstrap ────────────────────────────────────────────────────────
  const loadMasters = useCallback(async () => {
    const [c, cs, p, l, vt, si, wh, cc, tr, me, sub] = await Promise.all([
      api.company(),
      api.companies(),
      api.periods(),
      api.ledgers(),
      api.voucherTypes(),
      api.stockItems(),
      api.warehouses(),
      api.costCentres(),
      api.taxRates(),
      api.me(),
      api.billingSubscription().catch(() => null),
    ]);
    setCompany(c);
    setCompanies(cs);
    setPeriods(p);
    setLedgers(l);
    setVoucherTypes(vt);
    setStockItems(si);
    setWarehouses(wh);
    setCostCentres(cc);
    setTaxRateRows(tr);
    setCurrentUser(me.user);
    setSubscription(sub);
  }, []);

  const handleSwitchCompany = useCallback(
    async (companyId: string) => {
      setError(null);
      setNotice(null);
      setApiContext({ companyId });
      setActiveCompanyId(companyId);
      await loadMasters();
    },
    [loadMasters],
  );

  useEffect(() => {
    void (async () => {
      try {
        const [health, me] = await Promise.all([api.health(), api.me()]);
        setSeeded(health.seeded);
        setCurrentUser(me.user);
        setHideDemoLogin(Boolean(health.hideDemoLogin));

        if (!me.authenticated) {
          // Every API route needs a session now: show the sign-in screen
          // instead of an error banner.
          setShowAuth(true);
          return;
        }

        if (me.companyId) {
          setApiContext({ companyId: me.companyId });
          setActiveCompanyId(me.companyId);
        }
        await loadMasters();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    })();
  }, [loadMasters]);

  // A 401 that survives a silent refresh means the session is gone.
  useEffect(() => onAuthRequired(() => setShowAuth(true)), []);

  const handleSignOut = useCallback(() => {
    setCurrentUser(null);
    setCompany(null);
    setCompanies([]);
    setSubscription(null);
    setLedgers([]);
    setVoucherTypes([]);
    setStockItems([]);
    setWarehouses([]);
    setCostCentres([]);
    setTaxRateRows([]);
    setPeriods([]);
    setApiContext({ companyId: '', token: null });
    setActiveCompanyId('');
    setShowAuth(true);
  }, []);

  const handleSeed = useCallback(async () => {
    try {
      setError(null);
      await api.seed();
      setSeeded(true);
      await loadMasters();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [loadMasters]);

  // ── Keyboard layer ───────────────────────────────────────────────────
  const stateRef = useRef<ScreenState>({ kind: 'vouchers', mode: 'Display' });
  const acceptRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    stateRef.current =
      showGoTo || showCalc || showAuth || showModules
        ? { kind: 'vouchers', mode: 'Display', modalOpen: true }
        : screen.kind === 'home'
          ? { kind: 'vouchers', mode: 'Display' }
          : screen.kind === 'voucher'
            ? { kind: 'voucher', mode: 'Edit' }
            : { kind: 'reports', mode: 'Display' };
  }, [screen, showGoTo, showCalc, showAuth, showModules]);

  const openReportByName = useCallback(
    (name: string) => {
      switch (name) {
        case 'Trial Balance':
          navigateTo({ kind: 'trial-balance' });
          break;
        case 'Profit & Loss':
          navigateTo({ kind: 'pnl' });
          break;
        case 'Balance Sheet':
          navigateTo({ kind: 'balance-sheet' });
          break;
        case 'Stock Summary':
          navigateTo({ kind: 'stock' });
          break;
        case 'GSTR-1':
          navigateTo({ kind: 'gstr1' });
          break;
        case 'Account Statement':
          navigateTo({ kind: 'statement' });
          break;
        case 'Day Book':
          navigateTo({ kind: 'daybook' });
          break;
        case 'Sales Register': {
          const sales = voucherTypes.find((v) => v.name === 'Sales');
          navigateTo({ kind: 'daybook', voucherTypeFilter: sales?.id });
          break;
        }
        case 'Purchase Register': {
          const pur = voucherTypes.find((v) => v.name === 'Purchase');
          navigateTo({ kind: 'daybook', voucherTypeFilter: pur?.id });
          break;
        }
        case 'Cash Book':
          navigateTo({ kind: 'statement', ledgerId: 'l-cash' });
          break;
        case 'Journal Register': {
          const jv = voucherTypes.find((v) => v.name === 'Journal');
          navigateTo({ kind: 'daybook', voucherTypeFilter: jv?.id });
          break;
        }
        case 'Ratio Analysis':
          navigateTo({ kind: 'ratios' });
          break;
        case 'Bank Reconciliation':
          navigateTo({ kind: 'brs' });
          break;
        case 'Bills Outstanding':
          navigateTo({ kind: 'bills' });
          break;
        case 'Cost Centres':
          navigateTo({ kind: 'cost-centres' });
          break;
        case 'Budget Variance':
          navigateTo({ kind: 'cost-centres' });
          break;
        case 'Edit Log':
          navigateTo({ kind: 'audit' });
          break;
        default:
          break;
      }
    },
    [navigateTo, voucherTypes],
  );

  const handleIntent = useCallback(
    (intent: Intent) => {
      switch (intent.type) {
        case 'OPEN_VOUCHER': {
          const nav = PRIMARY_VOUCHERS.find((v) => v.key === intent.key);
          if (nav) navigateTo({ kind: 'voucher', voucherType: nav.type });
          break;
        }
        case 'ACCEPT_FORM':
          acceptRef.current?.();
          break;
        case 'REJECT_FORM':
        case 'ERASE_FIELD':
          popScreen();
          break;
        case 'OPEN_CALCULATOR':
          setShowCalc((prev) => !prev);
          break;
        case 'OPEN_GOTO':
          setShowGoTo(true);
          break;
        case 'CLOSE_MODAL':
          setShowGoTo(false);
          setShowCalc(false);
          setShowAuth(false);
          setShowModules(false);
          break;
        case 'OPEN_REPORT':
          openReportByName(intent.report);
          break;
        default:
          break;
      }
    },
    [navigateTo, openReportByName, popScreen],
  );

  const handleMenuPath = useCallback(
    (res: MenuPathResult) => {
      setMenuHud(res.buffer);
      if (res.complete && res.target) {
        setMenuHud('');
        if (res.target.screen === 'masters') {
          navigateTo({ kind: 'masters' });
        } else if (res.target.screen === 'vouchers') {
          navigateTo({ kind: 'voucher', voucherType: 'Sales' });
        } else if (res.target.report) {
          openReportByName(res.target.report);
        }
      }
    },
    [navigateTo, openReportByName],
  );

  useEffect(() => {
    const detach = attachDispatcher(window as never, {
      getState: () => stateRef.current,
      onIntent: handleIntent,
      onMenuPath: handleMenuPath,
    });
    return detach;
  }, [handleIntent, handleMenuPath]);

  // ── Derived props ────────────────────────────────────────────────────
  const ledgerOptions = useMemo(
    () => ledgers.map((l) => ({ id: l.id, name: l.name })),
    [ledgers],
  );

  const taxRegistry: TaxRegistry = useMemo(() => {
    if (taxRateRows.length === 0) {
      return {
        'GST-18': [
          {
            effectiveFrom: '2017-07-01',
            cgstRate: fromDecimal('9'),
            sgstRate: fromDecimal('9'),
            igstRate: fromDecimal('18'),
            cessRate: fromDecimal('0'),
          },
        ],
      };
    }
    const grouped: Record<string, TaxRateRecord[]> = {};
    for (const r of taxRateRows) {
      const list = grouped[r.taxClassId] ?? [];
      list.push({
        effectiveFrom: r.effectiveFrom,
        cgstRate: fromDecimal(r.cgstRate),
        sgstRate: fromDecimal(r.sgstRate),
        igstRate: fromDecimal(r.igstRate),
        cessRate: fromDecimal(r.cessRate),
      });
      grouped[r.taxClassId] = list;
    }
    return grouped;
  }, [taxRateRows]);

  const taxClassOptions = useMemo(() => {
    if (taxRateRows.length === 0) return [{ id: 'GST-18', label: 'GST 18%' }];
    const seen = new Map<string, string>();
    for (const r of taxRateRows) {
      if (!seen.has(r.taxClassId)) seen.set(r.taxClassId, r.label);
    }
    return [...seen.entries()].map(([id, label]) => ({ id, label }));
  }, [taxRateRows]);

  const resolvedMapping: LedgerMapping = useMemo(() => {
    const findTax = (t: string, fallback: string) =>
      ledgers.find((l) => l.tax_ledger_type === t)?.id ?? fallback;
    const findName = (re: RegExp, fallback: string) =>
      ledgers.find((l) => re.test(l.name))?.id ?? fallback;

    return {
      partyLedgerId: findName(/abc ltd/i, ledgers[0]?.id ?? 'l-debtors'),
      salesLedgerId: findName(/^sales$/i, 'l-sales'),
      cgstLedgerId: findTax('CGST', 'l-cgst'),
      sgstLedgerId: findTax('SGST', 'l-sgst'),
      igstLedgerId: findTax('IGST', 'l-igst'),
      cessLedgerId: findTax('Cess', 'l-cess'),
      roundOffLedgerId: findName(/round off/i, 'l-roundoff'),
    };
  }, [ledgers]);

  const handleAccept = useCallback(
    async (draft: VoucherDraft) => {
      try {
        setError(null);
        setNotice(null);
        const payload = draft.buildPostingPayload(resolvedMapping);
        if (typeof payload === 'string') {
          setError(payload);
          return;
        }

        const vt =
          voucherTypes.find((v) => v.name === draft.header.voucherType) ??
          voucherTypes.find((v) => v.name === 'Journal');
        if (!vt) {
          setError('Voucher type not found. Seed the database first.');
          return;
        }

        const series = await api.series(vt.id);
        const usableLines = draft.lines.filter((l) => l.ledgerId !== '' && l.rate !== '');
        const vtName = draft.header.voucherType;
        const invDir: 'In' | 'Out' =
          vtName === 'Sales' ||
          vtName === 'Sales Order' ||
          vtName === 'Delivery Note' ||
          vtName === 'Debit Note'
            ? 'Out'
            : 'In';

        const inventoryEntries = usableLines
          .map((l, idx) => {
            if (!l.itemId) return null;
            const calcLine = payload.result.lines[idx];
            const item = stockItems.find((si) => si.id === l.itemId);
            const qty = l.quantity || '0';
            const rate = l.rate || '0';
            const amount = calcLine ? (calcLine.assessable / 10_000).toFixed(4) : '0.0000';
            return {
              itemId: l.itemId,
              warehouseId: l.warehouseId || warehouses[0]?.id || 'wh-main',
              quantity: qty,
              direction: invDir,
              rate,
              amount,
              hsnSacCode: item?.hsn_sac_code ?? undefined,
              gstRate: item?.gst_rate ?? undefined,
              uom: item?.base_unit ?? undefined,
              orderNumber: draft.header.reference || undefined,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        let billAllocations:
          | Array<{
              entryIndex: number;
              billName: string;
              billDate: string;
              dueDate?: string;
              billType: 'New Ref' | 'Against Ref' | 'Advance' | 'On Account';
              amount: string;
            }>
          | undefined;

        if (draft.header.billName.trim() !== '') {
          const billWiseIdx = payload.entries.findIndex((e) =>
            ledgers.some((l) => l.id === e.ledgerId && l.is_bill_wise_on),
          );
          const targetIdx = billWiseIdx >= 0 ? billWiseIdx : payload.partyEntryIndex;
          const targetEntry = payload.entries[targetIdx];
          if (targetEntry) {
            billAllocations = [
              {
                entryIndex: targetIdx,
                billName: draft.header.billName.trim(),
                billDate: draft.header.date,
                dueDate: draft.header.dueDate || undefined,
                billType: draft.header.billType,
                amount: targetEntry.amount,
              },
            ];
          }
        }

        const created = await api.createVoucher({
          voucherTypeId: vt.id,
          seriesId: series.id,
          date: draft.header.date,
          narration: draft.header.narration || undefined,
          reference: draft.header.reference || undefined,
          partyLedgerId: draft.header.partyLedgerId || undefined,
          placeOfSupply: draft.header.placeOfSupply || undefined,
          entries: [...payload.entries],
          entryMeta: [...payload.entryMeta],
          billAllocations,
          inventoryEntries: inventoryEntries.length > 0 ? inventoryEntries : undefined,
        });

        setNotice(`Posted ${vtName} voucher ${created.number}`);
        setHistory([]);
        setScreen({ kind: 'home' });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [ledgers, resolvedMapping, stockItems, voucherTypes, warehouses],
  );

  const updateModules = useCallback(
    (next: ModuleId[]) => {
      const normalized = normalizeModules(next);
      if (props.onUpdateModules) {
        props.onUpdateModules(normalized);
      } else {
        setLocalModules(normalized);
      }
    },
    [props.onUpdateModules],
  );

  // ── Alt+G Go To catalog ──────────────────────────────────────────────
  const goToActions: GoToAction[] = useMemo(() => {
    const actions: GoToAction[] = [];
    const hasMod = (mods: readonly ModuleId[]) => mods.some((m) => activeModules.has(m));

    for (const v of PRIMARY_VOUCHERS.filter((item) => hasMod(item.modules))) {
      actions.push({
        id: `v-${v.type}`,
        category: 'Voucher',
        label: `Create ${v.label} Voucher`,
        shortcut: v.key,
        onSelect: () => navigateTo({ kind: 'voucher', voucherType: v.type }),
      });
    }
    for (const v of SECONDARY_VOUCHERS.filter((item) => hasMod(item.modules))) {
      actions.push({
        id: `v-${v.type}`,
        category: 'Voucher',
        label: `Create ${v.label}`,
        onSelect: () => navigateTo({ kind: 'voucher', voucherType: v.type }),
      });
    }
    for (const r of [...REPORT_NAV, ...REGISTER_NAV, ...STATUTORY_NAV, ...GOLD_NAV].filter((item) =>
      hasMod(item.modules),
    )) {
      actions.push({
        id: `r-${r.label}`,
        category: r.screen.kind === 'masters' ? 'Master' : 'Report',
        label: r.label,
        shortcut: r.key,
        onSelect: () => navigateTo(r.screen),
      });
    }
    for (const l of ledgers) {
      actions.push({
        id: `l-${l.id}`,
        category: 'Ledger',
        label: `Ledger: ${l.name} (${l.group_name})`,
        onSelect: () => navigateTo({ kind: 'statement', ledgerId: l.id }),
      });
    }

    return actions;
  }, [activeModules, ledgers, navigateTo]);

  // ── Render ───────────────────────────────────────────────────────────
  if (seeded === null) {
    return <div className="loading">Connecting…</div>;
  }

  if (!seeded) {
    // Local development only: production never seeds a demo company.
    if (!hideDemoLogin) {
      return (
        <div className="main">
          <div className="empty">
            <h2>No company yet</h2>
            <p>Create the demo company with a chart of accounts, GST masters, and sample vouchers.</p>
            <button type="button" onClick={() => void handleSeed()}>
              Create demo company
            </button>
          </div>
          {error ? <div className="error-banner">{error}</div> : null}
        </div>
      );
    }
  }

  if (!currentUser) {
    return (
      <div className="main">
        <div className="empty">
          <h2>Sign in to your workspace</h2>
          <p>Your books are private. Sign in to open them.</p>
          <button type="button" onClick={() => setShowAuth(true)}>
            Sign in / Create account
          </button>
        </div>
        {error ? <div className="error-banner">{error}</div> : null}
        {showAuth ? (
          <AuthModal
            currentUser={currentUser}
            activeCompanyId={activeCompanyId}
            initialTab={props.initialAuthTab}
            hideDemoLogin={hideDemoLogin}
            enabledModules={activeModuleList}
            onAuthenticated={(user, _token, cid) => {
              setCurrentUser(user);
              setActiveCompanyId(cid);
              setShowAuth(false);
              void loadMasters();
            }}
            onSignOut={handleSignOut}
            onClose={() => setShowAuth(false)}
          />
        ) : null}
      </div>
    );
  }

  const activePeriod = periods[0];
  const hasMod = (mods: readonly ModuleId[]) => mods.some((m) => activeModules.has(m));
  const visPrimary = PRIMARY_VOUCHERS.filter((v) => hasMod(v.modules));
  const visSecondary = SECONDARY_VOUCHERS.filter((v) => hasMod(v.modules));
  const visReports = REPORT_NAV.filter((r) => hasMod(r.modules));
  const visRegisters = REGISTER_NAV.filter((r) => hasMod(r.modules));
  const visStatutory = STATUTORY_NAV.filter((r) => hasMod(r.modules));
  const visGold = GOLD_NAV.filter((r) => hasMod(r.modules));

  return (
    <div className="app">
      <aside className={mobileNavOpen ? 'sidebar no-print mobile-open' : 'sidebar no-print'}>
        <div className="brand row-between">
          <div>
            <button
              type="button"
              className="brand-logo-btn"
              onClick={() => (props.onBackToSite ? props.onBackToSite() : setScreen({ kind: 'home' }))}
              title={props.onBackToSite ? 'Back to Tallyx Website' : 'Gateway Overview'}
            >
              <img src="/tallyx-logo.png" alt="Tallyx" className="brand-logo" />
              <span className="beta-pill">Beta</span>
            </button>
            <small>{company?.name ?? 'Accounting Workspace'}</small>
          </div>
          {mobileNavOpen ? (
            <button
              type="button"
              className="btn-sm"
              onClick={() => setMobileNavOpen(false)}
              aria-label="Close navigation menu"
            >
              ✕
            </button>
          ) : null}
        </div>

        <div className="nav-section">Vouchers &amp; Daily Entries</div>
        {visPrimary.map((v) => (
          <button
            key={v.key}
            type="button"
            className={
              screen.kind === 'voucher' && screen.voucherType === v.type
                ? 'nav-item active'
                : 'nav-item'
            }
            onClick={() => navigateTo({ kind: 'voucher', voucherType: v.type })}
          >
            {v.label}
            <span className="nav-key">{v.key}</span>
          </button>
        ))}

        {visSecondary.length > 0 ? (
          <>
            <div className="nav-section">Orders &amp; Notes</div>
            {visSecondary.map((v) => (
              <button
                key={v.type}
                type="button"
                className={
                  screen.kind === 'voucher' && screen.voucherType === v.type
                    ? 'nav-item active'
                    : 'nav-item'
                }
                onClick={() => navigateTo({ kind: 'voucher', voucherType: v.type })}
              >
                {v.label}
              </button>
            ))}
          </>
        ) : null}

        {visReports.length > 0 ? (
          <>
            <div className="nav-section">Financial &amp; Stock</div>
            {visReports.map((r) => (
              <button
                key={r.label}
                type="button"
                className={screen.kind === r.screen.kind ? 'nav-item active' : 'nav-item'}
                onClick={() => navigateTo(r.screen)}
              >
                {r.label}
                {r.key ? <span className="nav-key">{r.key}</span> : null}
              </button>
            ))}
          </>
        ) : null}

        {visRegisters.length > 0 ? (
          <>
            <div className="nav-section">Registers &amp; Banking</div>
            {visRegisters.map((r) => (
              <button
                key={r.label}
                type="button"
                className={screen.kind === r.screen.kind ? 'nav-item active' : 'nav-item'}
                onClick={() => navigateTo(r.screen)}
              >
                {r.label}
                {r.key ? <span className="nav-key">{r.key}</span> : null}
              </button>
            ))}
          </>
        ) : null}

        {visStatutory.length > 0 ? (
          <>
            <div className="nav-section">GST, Audit &amp; Masters</div>
            {visStatutory.map((r) => (
              <button
                key={r.label}
                type="button"
                className={screen.kind === r.screen.kind ? 'nav-item active' : 'nav-item'}
                onClick={() => navigateTo(r.screen)}
              >
                {r.label}
                {r.key ? <span className="nav-key">{r.key}</span> : null}
              </button>
            ))}
          </>
        ) : null}

        {visGold.length > 0 ? (
          <>
            <div className="nav-section">Gold+ &amp; Cloud ERP</div>
            {visGold.map((r) => (
              <button
                key={r.label}
                type="button"
                className={screen.kind === r.screen.kind ? 'nav-item active' : 'nav-item'}
                onClick={() => navigateTo(r.screen)}
              >
                {r.label}
                {r.key ? <span className="nav-key">{r.key}</span> : null}
              </button>
            ))}
          </>
        ) : null}
      </aside>

      <main className="main">
        <div className="topbar no-print">
          <div className="topbar-left">
            <button
              type="button"
              className="btn-sm mobile-nav-btn"
              onClick={() => setMobileNavOpen((o) => !o)}
              aria-label="Open navigation drawer"
            >
              ☰ Menu
            </button>
            <button
              type="button"
              className="btn-sm"
              onClick={() => {
                setHistory([]);
                setScreen({ kind: 'home' });
              }}
            >
              Gateway
            </button>
            <button type="button" className="btn-sm primary" onClick={() => setShowGoTo(true)}>
              Go To (Alt+G)
            </button>
            <button type="button" className="btn-sm" onClick={() => setShowCalc((p) => !p)}>
              Calc (Alt+C)
            </button>
            <button
              type="button"
              className="btn-sm"
              onClick={() => setShowModules(true)}
              title="Show or hide business departments"
            >
              Modules ({activeModuleList.length}/{TALLYX_MODULES.length})
            </button>
            {props.onBackToSite ? (
              <button type="button" className="btn-sm" onClick={props.onBackToSite}>
                ← Overview
              </button>
            ) : null}
            {menuHud ? <span className="menu-hud">Path: {menuHud}…</span> : null}
          </div>

          <div className="topbar-right">
            {companies.length > 0 ? (
              <label className="date-pill" title="Active Company (F3)">
                <span>Co:</span>
                <select
                  value={activeCompanyId}
                  onChange={(e) => void handleSwitchCompany(e.target.value)}
                >
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <button
              type="button"
              className="btn-sm"
              onClick={() => navigateTo({ kind: 'billing' })}
              title="Manage Plan, Modules & Tax Invoices"
            >
              {subscription
                ? subscription.status === 'trialing'
                  ? `Trial (${subscription.trialDaysLeft ?? 14}d) · Upgrade`
                  : `${subscription.planCode.toUpperCase()} Plan`
                : 'Plans & Billing'}
            </button>
            <button
              type="button"
              className="btn-sm"
              onClick={() => setShowAuth(true)}
              title="Sign in / Switch RBAC User Role"
            >
              {currentUser ? `${currentUser.displayName} (${currentUser.role})` : 'Sign In (RBAC)'}
            </button>
            <label className="date-pill">
              <span>Date:</span>
              <input
                type="date"
                value={workingDate}
                onChange={(e) => setWorkingDate(e.target.value)}
              />
            </label>
            {activePeriod ? (
              <button
                type="button"
                className={`pill ${activePeriod.isLocked ? 'bad' : 'ok'}`}
                onClick={() => navigateTo({ kind: 'masters' })}
                title="Click to manage Fiscal Period Lock"
              >
                {activePeriod.periodFrom} → {activePeriod.periodTo}{' '}
                {activePeriod.isLocked ? '(Locked)' : '(Open)'}
              </button>
            ) : null}
          </div>
        </div>

        {error ? <div className="error-banner">{error}</div> : null}
        {notice ? <div className="ok-banner">{notice}</div> : null}

        <ScreenBody
          key={activeCompanyId}
          screen={screen}
          company={company}
          activeCompanyId={activeCompanyId}
          activeModules={activeModules}
          enabledModules={activeModuleList}
          onUpdateModules={updateModules}
          workingDate={workingDate}
          ledgers={ledgers}
          ledgerOptions={ledgerOptions}
          voucherTypes={voucherTypes}
          stockItems={stockItems}
          warehouses={warehouses}
          costCentres={costCentres}
          taxRegistry={taxRegistry}
          taxClassOptions={taxClassOptions}
          resolvedMapping={resolvedMapping}
          onAccept={handleAccept}
          onBack={popScreen}
          onNavigate={navigateTo}
          onRefreshMasters={loadMasters}
          onSwitchCompany={handleSwitchCompany}
          registerAccept={(fn) => {
            acceptRef.current = fn;
          }}
        />

        {showCalc ? <CalculatorPane onClose={() => setShowCalc(false)} /> : null}
        {showGoTo ? <GoToModal actions={goToActions} onClose={() => setShowGoTo(false)} /> : null}
        {showModules ? (
          <ModulesModal
            activeModules={activeModules}
            onUpdateModules={updateModules}
            onClose={() => setShowModules(false)}
          />
        ) : null}
        {showAuth ? (
          <AuthModal
            currentUser={currentUser}
            activeCompanyId={activeCompanyId}
            initialTab={props.initialAuthTab}
            hideDemoLogin={hideDemoLogin}
            enabledModules={activeModuleList}
            onAuthenticated={(user, _token, cid) => {
              setCurrentUser(user);
              setActiveCompanyId(cid);
              void loadMasters();
            }}
            onSignOut={handleSignOut}
            onClose={() => setShowAuth(false)}
          />
        ) : null}
      </main>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Screen body
// ─────────────────────────────────────────────────────────────────────────

interface ScreenBodyProps {
  screen: Screen;
  company: Company | null;
  activeCompanyId: string;
  activeModules: ReadonlySet<ModuleId>;
  enabledModules: readonly ModuleId[];
  onUpdateModules: (next: ModuleId[]) => void;
  workingDate: string;
  ledgers: Ledger[];
  ledgerOptions: Array<{ id: string; name: string }>;
  voucherTypes: VoucherType[];
  stockItems: StockItem[];
  warehouses: Warehouse[];
  costCentres: CostCentre[];
  taxRegistry: TaxRegistry;
  taxClassOptions: Array<{ id: string; label: string }>;
  resolvedMapping: LedgerMapping;
  onAccept: (draft: VoucherDraft) => Promise<void>;
  onBack: () => void;
  onNavigate: (next: Screen) => void;
  onRefreshMasters: () => Promise<void>;
  onSwitchCompany: (companyId: string) => Promise<void>;
  registerAccept: (fn: (() => void) | null) => void;
}

function ScreenBody(props: ScreenBodyProps): JSX.Element {
  const companyName = props.company?.name ?? '';
  const stockOptions = useMemo(
    () =>
      props.stockItems.map((i) => ({
        id: i.id,
        name: i.name,
        baseUnit: i.base_unit,
        gstRate: i.gst_rate,
        hsnSacCode: i.hsn_sac_code,
      })),
    [props.stockItems],
  );
  const warehouseOptions = useMemo(
    () => props.warehouses.map((w) => ({ id: w.id, name: w.name })),
    [props.warehouses],
  );
  const costCentreOptions = useMemo(
    () => props.costCentres.map((c) => ({ id: c.id, name: c.name })),
    [props.costCentres],
  );

  switch (props.screen.kind) {
    case 'home':
      return (
        <HomeScreen
          company={props.company}
          activeModules={props.activeModules}
          onNavigate={props.onNavigate}
        />
      );

    case 'voucher': {
      const vt = props.screen.voucherType;
      const findByName = (re: RegExp) => props.ledgers.find((l) => re.test(l.name))?.id;
      const defaultParty =
        vt === 'Purchase' || vt === 'Purchase Order' || vt === 'Receipt Note' || vt === 'Debit Note'
          ? findByName(/supplier/i)
          : vt === 'Contra' || vt === 'Payment' || vt === 'Receipt'
            ? findByName(/^bank$/i) ?? findByName(/^cash$/i)
            : findByName(/abc ltd/i);
      const defaultLine =
        vt === 'Purchase' || vt === 'Purchase Order' || vt === 'Receipt Note' || vt === 'Debit Note'
          ? findByName(/purchases/i)
          : vt === 'Payment'
            ? findByName(/rent/i)
            : vt === 'Receipt'
              ? findByName(/abc ltd/i)
              : vt === 'Contra'
                ? findByName(/^cash$/i)
                : findByName(/^sales$/i);

      return (
        <VoucherScreen
          key={vt}
          voucherType={vt}
          companyName={companyName}
          voucherDate={props.workingDate}
          supplierStateCode={props.company?.state_code ?? '29'}
          taxRegistry={props.taxRegistry}
          ledgers={props.resolvedMapping}
          ledgerOptions={props.ledgerOptions}
          taxClassOptions={props.taxClassOptions}
          stockItemOptions={stockOptions}
          warehouseOptions={warehouseOptions}
          costCentreOptions={costCentreOptions}
          defaultPartyLedgerId={defaultParty}
          defaultLineLedgerId={defaultLine}
          onAccept={(draft) => void props.onAccept(draft)}
          onCancel={props.onBack}
          registerAccept={props.registerAccept}
        />
      );
    }

    case 'trial-balance':
      return (
        <TrialBalanceView
          companyName={companyName}
          onBack={props.onBack}
          onSelectLedger={(ledgerId) => props.onNavigate({ kind: 'statement', ledgerId })}
        />
      );
    case 'pnl':
      return (
        <PnlView
          companyName={companyName}
          onBack={props.onBack}
          onSelectLedger={(ledgerId) => props.onNavigate({ kind: 'statement', ledgerId })}
        />
      );
    case 'balance-sheet':
      return (
        <BalanceSheetView
          companyName={companyName}
          onBack={props.onBack}
          onSelectLedger={(ledgerId) => props.onNavigate({ kind: 'statement', ledgerId })}
        />
      );
    case 'stock':
      return <StockView companyName={companyName} onBack={props.onBack} />;
    case 'stock-ageing':
      return <StockAgeingView onBack={props.onBack} />;
    case 'gstr1':
      return <Gstr1View onBack={props.onBack} />;
    case 'gstr3b':
      return <Gstr3bView onBack={props.onBack} />;
    case 'statement':
      return (
        <StatementView
          initialLedgerId={props.screen.ledgerId}
          onOpenVoucher={(voucherId) => props.onNavigate({ kind: 'voucher-detail', voucherId })}
          onBack={props.onBack}
        />
      );
    case 'daybook':
      return (
        <DayBookView
          voucherTypes={props.voucherTypes}
          initialTypeFilter={props.screen.voucherTypeFilter}
          onOpenVoucher={(voucherId) => props.onNavigate({ kind: 'voucher-detail', voucherId })}
          onBack={props.onBack}
        />
      );
    case 'voucher-detail':
      return (
        <VoucherDetailView
          voucherId={props.screen.voucherId}
          company={props.company}
          onBack={props.onBack}
        />
      );
    case 'bills':
      return <BillsAndInterestView ledgers={props.ledgers} onBack={props.onBack} />;
    case 'brs':
      return <BrsView ledgers={props.ledgers} onBack={props.onBack} />;
    case 'cost-centres':
      return <CostCentresAndBudgetsView onBack={props.onBack} />;
    case 'ratios':
      return <RatioAnalysisView onBack={props.onBack} />;
    case 'audit':
      return <AuditLogView onBack={props.onBack} />;
    case 'masters':
      return (
        <MastersView
          ledgers={props.ledgers}
          onRefreshMasters={props.onRefreshMasters}
          onBack={props.onBack}
        />
      );
    case 'companies':
      return (
        <CompaniesAndConsolidatedView
          activeCompanyId={props.activeCompanyId}
          onSwitchCompany={props.onSwitchCompany}
          onBack={props.onBack}
        />
      );
    case 'payroll':
      return <PayrollView onBack={props.onBack} />;
    case 'manufacturing':
      return (
        <ManufacturingAndPricingView
          stockItems={props.stockItems}
          warehouses={props.warehouses}
          workingDate={props.workingDate}
          onBack={props.onBack}
        />
      );
    case 'automation':
      return (
        <AutomationAndComplianceView
          ledgers={props.ledgers}
          workingDate={props.workingDate}
          onOpenPurchaseVoucher={() =>
            props.onNavigate({ kind: 'voucher', voucherType: 'Purchase' })
          }
          onBack={props.onBack}
        />
      );
    case 'billing':
      return (
        <BillingView
          activeCompanyId={props.activeCompanyId}
          enabledModules={props.enabledModules}
          onUpdateModules={props.onUpdateModules}
          onSubscriptionChanged={() => void props.onRefreshMasters()}
          onBack={props.onBack}
        />
      );
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Gateway Home
// ─────────────────────────────────────────────────────────────────────────

function HomeScreen(props: {
  company: Company | null;
  activeModules: ReadonlySet<ModuleId>;
  onNavigate: (screen: Screen) => void;
}): JSX.Element {
  const [ratios, setRatios] = useState<RatioAnalysisReport | null>(null);
  const hasMod = (mods: readonly ModuleId[]) => mods.some((m) => props.activeModules.has(m));
  const guide = useGuideDismissed();

  useEffect(() => {
    let cancelled = false;
    void api
      .ratios()
      .then((res) => {
        if (!cancelled) setRatios(res);
      })
      .catch(() => {
        // Unauthenticated strict-mode renders Gateway without live ratios until login
      });
    return () => {
      cancelled = true;
    };
  }, [props.company?.id]);

  const guideSteps: GuideStep[] = [
    {
      id: 'masters',
      title: 'Set up your ledgers and tax rates',
      what: 'Open Masters & Config to check the chart of accounts, GST tax rates, and the fiscal period lock.',
      why: 'Every voucher posts against these. Five minutes here saves hours of corrections later.',
      action: 'Open Masters',
      modules: ['accounting'],
      run: () => props.onNavigate({ kind: 'masters' }),
    },
    {
      id: 'first-voucher',
      title: 'Enter your first real transaction',
      what: hasMod(['invoicing', 'sales'])
        ? 'Record a customer invoice (F8) or a supplier bill (F9). Tallyx splits CGST, SGST and IGST for you.'
        : 'Post a receipt (F6) or a journal entry (F7). Enter the amount and pick the two ledgers it moves between.',
      why: 'One real voucher makes the reports meaningful. The trial balance stays balanced or the entry is refused.',
      action: hasMod(['invoicing', 'sales']) ? 'Create invoice' : 'Post voucher',
      modules: ['accounting'],
      run: () =>
        props.onNavigate({
          kind: 'voucher',
          voucherType: hasMod(['invoicing', 'sales']) ? 'Sales' : 'Receipt',
        }),
    },
    {
      id: 'reports',
      title: 'Read your position',
      what: 'Open the Trial Balance (F1), then Profit & Loss (F2) and the Balance Sheet (F3).',
      why: 'These three answer “are we making money” and “what do we own and owe” without any spreadsheet.',
      action: 'Open Trial Balance',
      modules: ['accounting'],
      run: () => props.onNavigate({ kind: 'trial-balance' }),
    },
    {
      id: 'gst',
      title: 'File GST when the month closes',
      what: 'GSTR-1 and GSTR-3B are generated from the vouchers you already posted, ready to export as JSON.',
      why: 'No re-typing into a separate utility, and no gap between your books and your return.',
      action: 'Open GSTR-1',
      modules: ['accounting'],
      run: () => props.onNavigate({ kind: 'gstr1' }),
    },
  ].filter((step) => hasMod(step.modules));

  return (
    <div>
      <header className="screen-header">
        <h1>
          Tallyx Gateway
          <span className="company">
            {props.company?.name ?? ''} · GSTIN {props.company?.gstin ?? '—'}
          </span>
        </h1>
        <span className="hint">F4–F9 vouchers · F1–F7/F10 reports · Alt+G Go To · Alt+C Calc</span>
      </header>

      {guide.dismissed ? (
        <div className="guide-restore">
          <button type="button" className="btn-sm" onClick={guide.restore}>
            Show getting-started guide
          </button>
        </div>
      ) : (
        <FirstRunGuide steps={guideSteps} onDismiss={guide.dismiss} />
      )}

      {ratios ? (
        <div className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">Cash &amp; Bank Balance</div>
            <div className="kpi-val">₹{ratios.cashAndBankBalance}</div>
            <div className="kpi-sub">Ready liquidity across accounts</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Net Profit (Period)</div>
            <div className="kpi-val">₹{ratios.netProfit}</div>
            <div className="kpi-sub">Net margin {ratios.netProfitMarginPct}%</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Working Capital</div>
            <div className="kpi-val">₹{ratios.workingCapital}</div>
            <div className="kpi-sub">Current ratio {ratios.currentRatio}x</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Active Modules</div>
            <div className="kpi-val">
              {props.activeModules.size} / {TALLYX_MODULES.length}
            </div>
            <div className="kpi-sub">Clutter-free department view</div>
          </div>
        </div>
      ) : null}

      <div className="gateway-grid">
        <div className="gateway-card">
          <h3>Daily Money &amp; Billing</h3>
          {hasMod(['invoicing', 'sales']) ? (
            <button type="button" onClick={() => props.onNavigate({ kind: 'voucher', voucherType: 'Sales' })}>
              Create Customer Invoice (F8)
            </button>
          ) : null}
          {hasMod(['purchase', 'invoicing']) ? (
            <button type="button" onClick={() => props.onNavigate({ kind: 'voucher', voucherType: 'Purchase' })}>
              Record Supplier Bill (F9)
            </button>
          ) : null}
          <button type="button" onClick={() => props.onNavigate({ kind: 'voucher', voucherType: 'Receipt' })}>
            Receive / Pay Money (F6 / F5)
          </button>
          <button type="button" onClick={() => props.onNavigate({ kind: 'daybook' })}>
            Daily Transactions Log (F7)
          </button>
        </div>

        <div className="gateway-card">
          <h3>Financial Health &amp; Statements</h3>
          <button type="button" onClick={() => props.onNavigate({ kind: 'balance-sheet' })}>
            Balance Sheet (F3 / DFB)
          </button>
          <button type="button" onClick={() => props.onNavigate({ kind: 'pnl' })}>
            Profit &amp; Loss A/c (F2 / DFP)
          </button>
          <button type="button" onClick={() => props.onNavigate({ kind: 'trial-balance' })}>
            Trial Balance (F1 / DFT)
          </button>
          {hasMod(['analytics']) ? (
            <button type="button" onClick={() => props.onNavigate({ kind: 'ratios' })}>
              Business Ratios &amp; Liquidity (F10)
            </button>
          ) : null}
        </div>

        {hasMod(['inventory', 'invoicing', 'sales', 'purchase', 'accounting']) ? (
          <div className="gateway-card">
            <h3>Inventory, Bills &amp; Banking</h3>
            {hasMod(['inventory']) ? (
              <>
                <button type="button" onClick={() => props.onNavigate({ kind: 'stock' })}>
                  Stock Summary &amp; Godowns (F4 / DS)
                </button>
                <button type="button" onClick={() => props.onNavigate({ kind: 'stock-ageing' })}>
                  Stock Ageing &amp; Reorder Alerts
                </button>
              </>
            ) : null}
            {hasMod(['invoicing', 'sales', 'purchase']) ? (
              <button type="button" onClick={() => props.onNavigate({ kind: 'bills' })}>
                Unpaid Bills &amp; Overdue Interest
              </button>
            ) : null}
            <button type="button" onClick={() => props.onNavigate({ kind: 'brs' })}>
              Bank Reconciliation (DB)
            </button>
          </div>
        ) : null}

        <div className="gateway-card">
          <h3>GST Filing, Security &amp; Setup</h3>
          <button type="button" onClick={() => props.onNavigate({ kind: 'gstr1' })}>
            GSTR-1 Sales Return (F5)
          </button>
          <button type="button" onClick={() => props.onNavigate({ kind: 'gstr3b' })}>
            GSTR-3B Monthly Summary
          </button>
          <button type="button" onClick={() => props.onNavigate({ kind: 'audit' })}>
            Tamper-Proof Audit Log (SHA-256)
          </button>
          <button type="button" onClick={() => props.onNavigate({ kind: 'masters' })}>
            Ledgers, Tax &amp; Period Lock (M)
          </button>
        </div>

        {hasMod(['analytics', 'payroll', 'inventory', 'sales', 'purchase', 'accounting']) ? (
          <div className="gateway-card">
            <h3>Tallyx Gold+ &amp; Automation</h3>
            {hasMod(['analytics', 'accounting']) ? (
              <button type="button" onClick={() => props.onNavigate({ kind: 'companies' })}>
                Multi-Company Switcher (F3) &amp; Group Rollup
              </button>
            ) : null}
            {hasMod(['payroll']) ? (
              <button type="button" onClick={() => props.onNavigate({ kind: 'payroll' })}>
                Team Payroll, Payslips &amp; PF/ESI/TDS
              </button>
            ) : null}
            {hasMod(['inventory', 'sales']) ? (
              <button type="button" onClick={() => props.onNavigate({ kind: 'manufacturing' })}>
                BoM Manufacturing &amp; Tier Price Lists
              </button>
            ) : null}
            {hasMod(['purchase', 'accounting']) ? (
              <button type="button" onClick={() => props.onNavigate({ kind: 'automation' })}>
                AI Bill Scanner, GSTR-2B &amp; CSV Auto-BRS
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ModulesModal(props: {
  readonly activeModules: ReadonlySet<ModuleId>;
  readonly onUpdateModules: (next: ModuleId[]) => void;
  readonly onClose: () => void;
}): JSX.Element {
  function toggle(id: ModuleId): void {
    if (id === 'accounting') return;
    const next = props.activeModules.has(id)
      ? Array.from(props.activeModules).filter((m) => m !== id)
      : [...props.activeModules, id];
    props.onUpdateModules(next);
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div
        className="goto-modal"
        style={{ width: 'min(600px, 94vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="goto-header row-between">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="goto-badge">MODULAR UI</span>
            <strong>Customize Active Departments</strong>
          </div>
          <button type="button" className="goto-close" onClick={props.onClose}>
            Esc
          </button>
        </div>
        <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <p className="report-subtitle" style={{ margin: 0 }}>
            Turn off departments your business doesn’t use—their menus disappear immediately for a
            cleaner workspace.
          </p>
          {TALLYX_MODULES.map((m) => {
            const on = props.activeModules.has(m.id);
            return (
              <label
                key={m.id}
                className="master-form"
                style={{
                  margin: 0,
                  padding: '10px 12px',
                  justifyContent: 'space-between',
                  cursor: m.required ? 'default' : 'pointer',
                  background: on ? 'var(--surface)' : 'var(--surface-alt)',
                }}
              >
                <div>
                  <strong style={{ fontSize: '13.5px' }}>{m.name}</strong>
                  {m.required ? (
                    <span className="pill ok" style={{ marginLeft: '8px' }}>
                      Core
                    </span>
                  ) : null}
                  <div className="muted" style={{ fontSize: '12px' }}>
                    {m.plainEnglish}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={on}
                  disabled={Boolean(m.required)}
                  onChange={() => toggle(m.id)}
                />
              </label>
            );
          })}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '4px' }}>
            <button type="button" className="btn-sm primary" onClick={props.onClose}>
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Core Report Views
// ─────────────────────────────────────────────────────────────────────────

function useReport<T>(
  loader: () => Promise<T>,
  key: string = '',
): { data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    void (async () => {
      try {
        const result = await loader();
        if (!cancelled) setData(result);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return { data, error };
}

function TrialBalanceView(props: {
  companyName: string;
  onBack: () => void;
  onSelectLedger: (ledgerId: string) => void;
}): JSX.Element {
  const { data, error } = useReport(() => api.trialBalance());
  if (error) return <div className="error-banner">{error}</div>;
  if (!data) return <div className="loading">Loading…</div>;

  return (
    <TrialBalanceScreen
      companyName={props.companyName}
      onBack={props.onBack}
      onSelectLedger={props.onSelectLedger}
      report={{
        companyId: 'demo-co',
        asOfDate: data.asOfDate,
        startDate: data.startDate,
        balanced: data.balanced,
        difference: fromDecimal(data.difference),
        totalDebits: fromDecimal(data.totalDebits),
        totalCredits: fromDecimal(data.totalCredits),
        unbalancedLedgers: [],
        rows: [],
        groups: data.groups.map((g) => ({
          displayGroup: g.displayGroup as never,
          totalDebits: fromDecimal(g.totalDebits),
          totalCredits: fromDecimal(g.totalCredits),
          rows: g.rows.map((r) => ({
            ledgerId: r.ledgerId,
            ledgerName: r.ledgerName,
            groupName: r.groupName,
            primaryGroup: 'Assets' as never,
            displayGroup: g.displayGroup as never,
            opening: 0,
            periodDebits: 0,
            periodCredits: 0,
            closing: fromDecimal(r.closing),
            closingSide: r.closingSide,
            closingAmount: fromDecimal(r.closingAmount),
          })),
        })),
      }}
    />
  );
}

function PnlView(props: {
  companyName: string;
  onBack: () => void;
  onSelectLedger: (ledgerId: string) => void;
}): JSX.Element {
  const { data, error } = useReport(() => api.pnl());
  if (error) return <div className="error-banner">{error}</div>;
  if (!data) return <div className="loading">Loading…</div>;

  const section = (s: typeof data.directIncome) => ({
    section: s.section as never,
    total: fromDecimal(s.total),
    lines: s.lines.map((l) => ({
      ledgerId: l.ledgerId,
      ledgerName: l.ledgerName,
      groupId: '',
      groupName: '',
      section: s.section as never,
      balance: fromDecimal(l.amount),
      amount: fromDecimal(l.amount),
      side: 'Cr' as const,
    })),
  });

  return (
    <ProfitAndLossScreen
      companyName={props.companyName}
      onBack={props.onBack}
      onSelectLedger={props.onSelectLedger}
      report={{
        companyId: 'demo-co',
        startDate: data.startDate,
        endDate: data.endDate,
        directIncome: section(data.directIncome),
        indirectIncome: section(data.indirectIncome),
        directExpense: section(data.directExpense),
        indirectExpense: section(data.indirectExpense),
        totalDirectIncome: fromDecimal(data.directIncome.total),
        totalIndirectIncome: fromDecimal(data.indirectIncome.total),
        totalDirectExpense: fromDecimal(data.directExpense.total),
        totalIndirectExpense: fromDecimal(data.indirectExpense.total),
        totalIncome: fromDecimal(data.totalIncome),
        totalExpense: fromDecimal(data.totalExpense),
        grossProfit: fromDecimal(data.grossProfit),
        operatingProfit: fromDecimal(data.operatingProfit),
        netProfit: fromDecimal(data.netProfit),
        isLoss: data.isLoss,
      }}
    />
  );
}

function BalanceSheetView(props: {
  companyName: string;
  onBack: () => void;
  onSelectLedger: (ledgerId: string) => void;
}): JSX.Element {
  const { data, error } = useReport(() => api.balanceSheet());
  if (error) return <div className="error-banner">{error}</div>;
  if (!data) return <div className="loading">Loading…</div>;

  const section = (s: typeof data.fixedAssets) => ({
    section: s.section as never,
    total: fromDecimal(s.total),
    lines: s.lines.map((l) => ({
      ledgerId: l.ledgerId,
      ledgerName: l.ledgerName,
      groupId: '',
      groupName: '',
      section: s.section as never,
      balance: fromDecimal(l.amount),
      amount: fromDecimal(l.amount),
      side: 'Dr' as const,
    })),
  });

  return (
    <BalanceSheetScreen
      companyName={props.companyName}
      onBack={props.onBack}
      onSelectLedger={props.onSelectLedger}
      report={{
        companyId: 'demo-co',
        asOfDate: data.asOfDate,
        startDate: '',
        fixedAssets: section(data.fixedAssets),
        investments: section(data.investments),
        currentAssets: section(data.currentAssets),
        loansAndAdvances: section(data.loansAndAdvances),
        capital: section(data.capital),
        reservesAndSurplus: section(data.reservesAndSurplus),
        loans: section(data.loans),
        currentLiabilities: section(data.currentLiabilities),
        totalAssets: fromDecimal(data.totalAssets),
        totalLiabilities: fromDecimal(data.totalLiabilities),
        totalEquity: fromDecimal(data.totalEquity),
        totalLiabilitiesAndEquity: fromDecimal(data.totalLiabilitiesAndEquity),
        netProfitForPeriod: fromDecimal(data.netProfitForPeriod),
        balanced: data.balanced,
        difference: fromDecimal(data.difference),
        unbalancedLedgers: [],
      }}
    />
  );
}

function StockView(props: { companyName: string; onBack: () => void }): JSX.Element {
  const { data, error } = useReport(() => api.stock());
  if (error) return <div className="error-banner">{error}</div>;
  if (!data) return <div className="loading">Loading…</div>;

  return (
    <StockSummaryScreen
      companyName={props.companyName}
      onBack={props.onBack}
      report={{
        companyId: 'demo-co',
        asOfDate: data.asOfDate,
        startDate: null,
        totalClosingValue: fromDecimal(data.totalClosingValue),
        totalClosingQty: fromDecimal(data.totalClosingQty),
        items: data.items.map((i) => ({
          itemId: i.itemId,
          itemName: i.itemName,
          baseUnit: i.baseUnit,
          hsnSacCode: i.hsnSacCode,
          valuationMethod: i.valuationMethod as never,
          openingQty: fromDecimal(i.openingQty),
          openingValue: 0,
          inwardQty: fromDecimal(i.inwardQty),
          inwardValue: 0,
          outwardQty: fromDecimal(i.outwardQty),
          outwardValue: 0,
          closingQty: fromDecimal(i.closingQty),
          closingValue: fromDecimal(i.closingValue),
          averageRate: fromDecimal(i.averageRate),
          warehouses: [],
          movements: [],
        })),
      }}
    />
  );
}

function StatementView(props: {
  initialLedgerId?: string | undefined;
  onOpenVoucher: (voucherId: string) => void;
  onBack: () => void;
}): JSX.Element {
  const [ledgerId, setLedgerId] = useState(props.initialLedgerId ?? 'l-cash');
  const [ledgers, setLedgers] = useState<Ledger[]>([]);

  useEffect(() => {
    if (props.initialLedgerId) setLedgerId(props.initialLedgerId);
  }, [props.initialLedgerId]);

  useEffect(() => {
    void api.ledgers().then(setLedgers).catch(() => {});
  }, []);

  const { data, error } = useReport(() => api.statement(ledgerId), ledgerId);

  return (
    <div className="report-screen">
      <header className="report-header">
        <h1>Account Statement</h1>
        <p className="report-subtitle">Select a ledger · Click any transaction to drill into the voucher</p>
      </header>

      <label className="field" style={{ maxWidth: 320, marginBottom: 20 }}>
        <span className="field-label">Ledger</span>
        <select value={ledgerId} onChange={(e) => setLedgerId(e.target.value)}>
          {ledgers.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
      </label>

      {error ? <div className="error-banner">{error}</div> : null}
      {!data ? (
        <div className="loading">Loading…</div>
      ) : (
        <>
          <p className="report-subtitle" style={{ marginBottom: 14 }}>
            Opening {data.openingSide ?? '—'} {Math.abs(Number(data.openingBalance)).toFixed(4)}
          </p>
          <table className="report-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Voucher</th>
                <th>Type</th>
                <th>Contra</th>
                <th className="num">Dr</th>
                <th className="num">Cr</th>
                <th className="num">Balance</th>
              </tr>
            </thead>
            <tbody>
              {data.transactions.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted">
                    No transactions in this period.
                  </td>
                </tr>
              ) : (
                data.transactions.map((t, idx) => (
                  <tr
                    key={`${t.voucherId}-${idx}`}
                    className="clickable-row"
                    onClick={() => props.onOpenVoucher(t.voucherId)}
                  >
                    <td>{t.voucherDate}</td>
                    <td>{t.voucherNumber}</td>
                    <td className="muted">{t.voucherTypeName}</td>
                    <td className="muted">
                      {t.contras.map((c) => c.ledgerName).join(', ')}
                    </td>
                    <td className="num">
                      {t.side === 'Dr' ? <span className="amount">{t.amount}</span> : null}
                    </td>
                    <td className="num">
                      {t.side === 'Cr' ? <span className="amount">{t.amount}</span> : null}
                    </td>
                    <td className="num">
                      <span className="amount">{t.runningBalance}</span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          <p className={`report-flag ${data.consistent ? 'ok' : 'bad'}`}>
            Closing {data.closingSide ?? '—'} {Math.abs(Number(data.closingBalance)).toFixed(4)}
          </p>
        </>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}
