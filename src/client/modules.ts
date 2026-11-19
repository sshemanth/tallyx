/**
 * Shared modular department configuration for both the Tallyx marketing
 * site (`/`) and the live workspace (`/app`), reusing exact pricing rules
 * from `../domain/plans.js`.
 */

import {
  ALL_MODULE_IDS,
  MODULE_PRICES_INR,
  type PlanModuleId,
  applyAnnualDiscountInr,
  computePlanMonthlyInr,
  normalizePlanModules,
} from '../domain/plans.js';

export type ModuleId = PlanModuleId;

export interface TallyxModuleSpec {
  readonly id: ModuleId;
  readonly name: string;
  readonly shortLabel: string;
  readonly plainEnglish: string;
  readonly monthlyInr: number;
  readonly required?: boolean;
  readonly highlights: readonly string[];
}

export const TALLYX_MODULES: readonly TallyxModuleSpec[] = [
  {
    id: 'accounting',
    name: 'Accounting & GST',
    shortLabel: 'Books & Tax',
    plainEnglish: 'Daily vouchers, bank reconciliation, Balance Sheet, P&L, and GSTR-1/3B returns.',
    monthlyInr: MODULE_PRICES_INR.accounting,
    required: true,
    highlights: ['Double-Entry Ledgers', 'GSTR-1 & GSTR-3B', 'CSV Auto-BRS & TDS'],
  },
  {
    id: 'invoicing',
    name: 'Invoicing & Billing',
    shortLabel: 'Billing & Credit',
    plainEnglish: 'Send GST invoices in seconds, track unpaid bills, and set party credit limits.',
    monthlyInr: MODULE_PRICES_INR.invoicing,
    highlights: ['GST Tax Invoices', 'Bill-by-Bill Aging', 'Credit Limit Alerts'],
  },
  {
    id: 'inventory',
    name: 'Inventory & Warehousing',
    shortLabel: 'Stock & Mfg',
    plainEnglish: 'Live stock counts across godowns, FIFO valuation, reorder alerts, and BoM runs.',
    monthlyInr: MODULE_PRICES_INR.inventory,
    highlights: ['Multi-Godown FIFO Stock', 'BoM Manufacturing', 'Stock Ageing & Reorder'],
  },
  {
    id: 'sales',
    name: 'Sales & CRM',
    shortLabel: 'Orders & Prices',
    plainEnglish: 'Track customer orders, delivery notes, tiered price lists, and collections.',
    monthlyInr: MODULE_PRICES_INR.sales,
    highlights: ['Sales Orders & Delivery', 'Tiered Price Lists', 'Customer Statements'],
  },
  {
    id: 'purchase',
    name: 'Purchase & Vendors',
    shortLabel: 'Vendors & 2B',
    plainEnglish: 'Manage supplier POs, GRNs, AI bill scanning, and GSTR-2B ITC matching.',
    monthlyInr: MODULE_PRICES_INR.purchase,
    highlights: ['Purchase Orders & GRN', 'GSTR-2B ITC Match', 'AI Invoice Scanner'],
  },
  {
    id: 'payroll',
    name: 'Payroll & HR',
    shortLabel: 'Salaries & PF',
    plainEnglish: 'Run monthly payslips with PF, ESI, Professional Tax, and TDS booked automatically.',
    monthlyInr: MODULE_PRICES_INR.payroll,
    highlights: ['1-Click Payroll Runs', 'PF / ESI / PT / TDS', 'Encrypted PAN & Bank'],
  },
  {
    id: 'analytics',
    name: 'Analytics & Audit',
    shortLabel: 'KPIs & Audit',
    plainEnglish: 'Live liquidity ratios, cost centres, multi-company rollup, and SHA-256 edit log.',
    monthlyInr: MODULE_PRICES_INR.analytics,
    highlights: ['Multi-Company Rollup', 'Ratios & Cost Centres', 'WORM SHA-256 Audit'],
  },
];

export const DEFAULT_ENABLED_MODULES: readonly ModuleId[] = ALL_MODULE_IDS;

const STORAGE_KEY = 'tallyx.enabledModules.v1';

export function normalizeModules(ids: readonly string[]): ModuleId[] {
  return normalizePlanModules(ids);
}

export function loadEnabledModules(): ModuleId[] {
  if (typeof window === 'undefined') return [...DEFAULT_ENABLED_MODULES];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [...DEFAULT_ENABLED_MODULES];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [...DEFAULT_ENABLED_MODULES];
    return normalizeModules(parsed.filter((x): x is string => typeof x === 'string'));
  } catch {
    return [...DEFAULT_ENABLED_MODULES];
  }
}

export function saveEnabledModules(modules: readonly ModuleId[]): ModuleId[] {
  const normalized = normalizeModules(modules);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota or private-mode restrictions
    }
  }
  return normalized;
}

export function estimateMonthlyPrice(modules: readonly ModuleId[]): number {
  // Uses the bundle price when every module is selected.
  return computePlanMonthlyInr(modules);
}

export function estimateAnnualMonthlyEquivalent(modules: readonly ModuleId[]): {
  readonly annualTotalInr: number;
  readonly effectiveMonthlyInr: number;
} {
  return applyAnnualDiscountInr(computePlanMonthlyInr(modules));
}
