/**
 * Pure SaaS pricing, modular add-on quotes, and GST calculation in integer minor units (paise).
 *
 * Strict architectural boundary: zero external imports.
 */

export type PlanCode = 'free' | 'starter' | 'modular' | 'ca_enterprise';
export type BillingCycle = 'monthly' | 'annual';
export type PlanModuleId =
  | 'accounting'
  | 'invoicing'
  | 'inventory'
  | 'sales'
  | 'purchase'
  | 'payroll'
  | 'analytics';

export const FREE_MONTHLY_VOUCHER_LIMIT = 50;
export const ANNUAL_DISCOUNT_PERCENT = 20;
export const GST_RATE_PERCENT = 18;
export const CA_ENTERPRISE_MONTHLY_INR = 999;

export const ALL_MODULE_IDS: readonly PlanModuleId[] = [
  'accounting',
  'invoicing',
  'inventory',
  'sales',
  'purchase',
  'payroll',
  'analytics',
];

export const MODULE_PRICES_INR: Readonly<Record<PlanModuleId, number>> = {
  accounting: 149,
  invoicing: 50,
  inventory: 75,
  sales: 50,
  purchase: 50,
  payroll: 75,
  analytics: 50,
};

const VALID_MODULE_SET = new Set<string>(ALL_MODULE_IDS);

export function normalizePlanModules(ids: readonly string[]): PlanModuleId[] {
  const active = new Set<PlanModuleId>(['accounting']);
  for (const id of ids) {
    if (VALID_MODULE_SET.has(id)) {
      active.add(id as PlanModuleId);
    }
  }
  return ALL_MODULE_IDS.filter((id) => active.has(id));
}

export function computeModulesMonthlyInr(modules: readonly PlanModuleId[]): number {
  const normalized = normalizePlanModules(modules);
  return normalized.reduce((sum, id) => sum + MODULE_PRICES_INR[id], 0);
}

export function applyAnnualDiscountInr(monthlyInr: number): {
  readonly annualTotalInr: number;
  readonly effectiveMonthlyInr: number;
} {
  if (monthlyInr <= 0) {
    return { annualTotalInr: 0, effectiveMonthlyInr: 0 };
  }
  const annualTotalInr = Math.round((monthlyInr * 12 * (100 - ANNUAL_DISCOUNT_PERCENT)) / 100);
  const effectiveMonthlyInr = Math.round(annualTotalInr / 12);
  return { annualTotalInr, effectiveMonthlyInr };
}

export interface PlanQuoteInput {
  readonly planCode: PlanCode;
  readonly billingCycle: BillingCycle;
  readonly modules: readonly PlanModuleId[];
}

export interface PlanQuote {
  readonly planCode: PlanCode;
  readonly billingCycle: BillingCycle;
  readonly modules: readonly PlanModuleId[];
  readonly monthlyListInr: number;
  readonly effectiveMonthlyInr: number;
  readonly subtotalPaise: number;
  readonly gstPaise: number;
  readonly totalPaise: number;
  readonly currency: 'INR';
  readonly voucherLimit: number | null;
}

export function computePlanQuote(input: PlanQuoteInput): PlanQuote {
  let modules: PlanModuleId[];
  let monthlyListInr: number;
  let voucherLimit: number | null = null;

  switch (input.planCode) {
    case 'free':
      modules = ['accounting'];
      monthlyListInr = 0;
      voucherLimit = FREE_MONTHLY_VOUCHER_LIMIT;
      break;
    case 'starter':
      modules = ['accounting'];
      monthlyListInr = MODULE_PRICES_INR.accounting;
      break;
    case 'modular':
      modules = normalizePlanModules(input.modules);
      monthlyListInr = computeModulesMonthlyInr(modules);
      break;
    case 'ca_enterprise':
      modules = [...ALL_MODULE_IDS];
      monthlyListInr = CA_ENTERPRISE_MONTHLY_INR;
      break;
  }

  let billedInr = monthlyListInr;
  let effectiveMonthlyInr = monthlyListInr;

  if (input.billingCycle === 'annual' && monthlyListInr > 0) {
    const disc = applyAnnualDiscountInr(monthlyListInr);
    billedInr = disc.annualTotalInr;
    effectiveMonthlyInr = disc.effectiveMonthlyInr;
  }

  const subtotalPaise = Math.round(billedInr * 100);
  const gstPaise = Math.round((subtotalPaise * GST_RATE_PERCENT) / 100);
  const totalPaise = subtotalPaise + gstPaise;

  return {
    planCode: input.planCode,
    billingCycle: input.billingCycle,
    modules,
    monthlyListInr,
    effectiveMonthlyInr,
    subtotalPaise,
    gstPaise,
    totalPaise,
    currency: 'INR',
    voucherLimit,
  };
}
