/**
 * Typed API client.
 *
 * Every money field arrives as a decimal string. The client tracks the active
 * tenant company (`X-Company-Id`) and optional JWT (`Authorization: Bearer`).
 */

const BASE = '/api';
const COMPANY_STORAGE_KEY = 'tallyx.companyId';

function readStoredCompanyId(): string {
  try {
    return globalThis.localStorage?.getItem(COMPANY_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

let activeCompanyId = readStoredCompanyId();
let activeAuthToken: string | null = null;

/** Listeners fired when a session is gone and the user must sign in again. */
const authRequiredListeners = new Set<() => void>();

export function onAuthRequired(listener: () => void): () => void {
  authRequiredListeners.add(listener);
  return () => authRequiredListeners.delete(listener);
}

function notifyAuthRequired(): void {
  for (const listener of authRequiredListeners) listener();
}

export function setApiContext(opts: { companyId?: string; token?: string | null }): void {
  if (opts.companyId !== undefined) {
    activeCompanyId = opts.companyId;
    try {
      if (opts.companyId) globalThis.localStorage?.setItem(COMPANY_STORAGE_KEY, opts.companyId);
      else globalThis.localStorage?.removeItem(COMPANY_STORAGE_KEY);
    } catch {
      // Storage can be unavailable (private mode); the in-memory value still works.
    }
  }
  if (opts.token !== undefined) activeAuthToken = opts.token;
}

export function getActiveCompanyId(): string {
  return activeCompanyId;
}

function buildHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (activeCompanyId) headers['X-Company-Id'] = activeCompanyId;
  if (activeAuthToken) {
    headers['Authorization'] = `Bearer ${activeAuthToken}`;
  }
  return headers;
}

async function trySilentRefresh(): Promise<boolean> {
  try {
    const res = await fetch(`${BASE}/auth/refresh`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(activeCompanyId ? { companyId: activeCompanyId } : {}),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: boolean; token?: string; companyId?: string };
    if (body.ok && body.token) {
      activeAuthToken = body.token;
      if (body.companyId) setApiContext({ companyId: body.companyId });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function get<T>(path: string, retry = true): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    credentials: 'same-origin',
    headers: buildHeaders(),
  });
  if (res.status === 401 && retry && !path.startsWith('/auth/')) {
    const refreshed = await trySilentRefresh();
    if (refreshed) return get<T>(path, false);
    notifyAuthRequired();
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Request failed: ${res.status}`);
  }
  return (await res.json()) as T;
}

async function post<T>(path: string, body: unknown, retry = true): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (res.status === 401 && retry && !path.startsWith('/auth/')) {
    const refreshed = await trySilentRefresh();
    if (refreshed) return post<T>(path, body, false);
    notifyAuthRequired();
  }
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `Request failed: ${res.status}`);
  return json;
}

function qs(params: Record<string, string | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') sp.set(k, v);
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

// ─────────────────────────────────────────────────────────────────────────
// Shapes
// ─────────────────────────────────────────────────────────────────────────

export interface Health {
  ok: boolean;
  company: { id: string; name: string } | null;
  seeded: boolean;
  cloudMode?: string;
  hideDemoLogin?: boolean;
}

export interface SubscriptionSummary {
  companyId: string;
  planCode: 'free' | 'starter' | 'modular' | 'ca_enterprise';
  status: 'trialing' | 'active' | 'past_due' | 'canceled';
  billingCycle: 'monthly' | 'annual';
  enabledModules: string[];
  monthlyAmountInr: number;
  trialEndsAt: string | null;
  trialDaysLeft: number | null;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  pspProvider: 'razorpay' | 'stripe' | 'sandbox';
  razorpayKeyId: string | null;
  monthlyVouchersUsed: number;
  monthlyVoucherLimit: number | null;
}

export interface BillingInvoiceRecord {
  id: string;
  invoiceNumber: string | null;
  planCode: 'free' | 'starter' | 'modular' | 'ca_enterprise';
  billingCycle: 'monthly' | 'annual';
  amountInr: string;
  gstInr: string;
  totalInr: string;
  status: string;
  pspProvider: string;
  createdAt: string;
  paidAt: string | null;
}

export interface CheckoutOrderResponse {
  ok: boolean;
  immediate: boolean;
  orderId: string;
  pspProvider: 'razorpay' | 'stripe' | 'sandbox';
  pspOrderId: string | null;
  razorpayKeyId: string | null;
  checkoutUrl: string | null;
  subtotalPaise: number;
  gstPaise: number;
  totalPaise: number;
  currency: 'INR';
  planCode: 'free' | 'starter' | 'modular' | 'ca_enterprise';
  billingCycle: 'monthly' | 'annual';
  modules: string[];
  sandboxConfirm?: { paymentId: string; signature: string };
}

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: 'Owner' | 'Admin' | 'Accountant' | 'Operator' | 'Auditor';
}

export interface CompanySummary {
  id: string;
  name: string;
  stateCode: string | null;
  gstin: string | null;
  financialYearFrom: string;
}

export interface ConsolidatedReport {
  startDate: string;
  endDate: string;
  companies: Array<{
    companyId: string;
    companyName: string;
    totalAssets: string;
    totalLiabilities: string;
    totalEquity: string;
    totalIncome: string;
    totalExpense: string;
    netProfit: string;
  }>;
  totals: {
    totalAssets: string;
    totalLiabilities: string;
    totalEquity: string;
    totalIncome: string;
    totalExpense: string;
    netProfit: string;
  };
}

export interface Company {
  id: string;
  name: string;
  financial_year_from: string;
  books_from: string;
  state_code: string | null;
  gstin: string | null;
  gst_registration_type: string;
}

export interface FiscalPeriod {
  id: string;
  periodFrom: string;
  periodTo: string;
  isLocked: boolean;
  lockedBy: string | null;
  lockedOn: string | null;
  unlockReason: string | null;
}

export interface AccountGroup {
  id: string;
  name: string;
  parent_id: string | null;
  primary_group: 'Assets' | 'Liabilities' | 'Income' | 'Expense';
  is_revenue: number;
  statement_section: string | null;
}

export interface Ledger {
  id: string;
  name: string;
  group_id: string;
  group_name: string;
  primary_group: string;
  opening_side: 'Dr' | 'Cr' | null;
  opening_amount: string;
  is_bill_wise_on: boolean;
  is_cost_centres_on: boolean;
  credit_period_days: number;
  credit_limit: string;
  interest_rate: string;
  party_gstin: string | null;
  tax_ledger_type: string | null;
}

export interface VoucherType {
  id: string;
  name: string;
  class: string;
}

export interface Warehouse {
  id: string;
  name: string;
  isPrimary: boolean;
}

export interface StockItem {
  id: string;
  name: string;
  base_unit: string;
  hsn_sac_code: string | null;
  gst_rate: string;
  valuation_method: string;
  reorder_level: string;
}

export interface TaxRateMaster {
  id: string;
  taxClassId: string;
  label: string;
  hsnSacCode: string | null;
  effectiveFrom: string;
  cgstRate: string;
  sgstRate: string;
  igstRate: string;
  cessRate: string;
}

export interface CostCentre {
  id: string;
  name: string;
  category: string;
}

export interface BudgetMaster {
  id: string;
  name: string;
  periodFrom: string;
  periodTo: string;
  ledgerId: string;
  ledgerName: string;
  amount: string;
}

export interface SeriesInfo {
  id: string;
  prefix: string;
  suffix: string;
  pad_width: number;
  next_number: number;
}

export interface VoucherSummary {
  id: string;
  number: string | null;
  date: string;
  typeId: string;
  typeName: string;
  reference: string | null;
  narration: string | null;
  partyLedgerId: string | null;
  isCancelled: boolean;
  alterId: number;
  totalDebits: string;
  totalCredits: string;
  balanced: boolean;
  entryCount: number;
}

export interface VoucherDetail {
  id: string;
  number: string | null;
  date: string;
  typeId: string;
  typeName: string;
  narration: string | null;
  reference: string | null;
  partyLedgerId: string | null;
  partyName: string | null;
  placeOfSupply: string | null;
  isCancelled: boolean;
  enteredBy: string;
  enteredAt: string;
  alteredBy: string | null;
  alteredAt: string | null;
  alterId: number;
  totalDebits: string;
  totalCredits: string;
  balanced: boolean;
  entries: Array<{
    id: string;
    ledgerId: string;
    ledgerName: string;
    side: 'Dr' | 'Cr';
    amount: string;
    lineNo: number;
    costCentreId: string | null;
    instrumentNumber: string | null;
    instrumentDate: string | null;
    bankDate: string | null;
    billAllocations: Array<{
      id: string;
      billName: string;
      billDate: string;
      dueDate: string | null;
      billType: string;
      amount: string;
    }>;
  }>;
  inventoryEntries: Array<{
    itemId: string;
    itemName: string;
    warehouseId: string;
    direction: 'In' | 'Out';
    quantity: string;
    rate: string;
    amount: string;
    hsnSacCode: string | null;
    gstRate: string | null;
    uom: string | null;
    orderNumber: string | null;
  }>;
}

export interface AuditLogResponse {
  valid: boolean;
  totalEntries: number;
  brokenAtId: string | null;
  entries: Array<{
    id: string;
    companyId: string;
    entityType: string;
    entityId: string;
    action: string;
    actorId: string;
    occurredAt: string;
    alterId: number;
    payloadHash: string;
    prevHash: string | null;
    entryHash: string;
  }>;
}

export interface AuditAnchorResponse {
  chainValid: boolean;
  anchorsValid: boolean;
  totalEntries: number;
  brokenAtId: string | null;
  brokenAnchorId: string | null;
  anchors: Array<{
    id: string;
    companyId: string;
    anchoredAt: string;
    headEntryId: string | null;
    headEntryHash: string;
    totalEntries: number;
    storageUri: string | null;
    anchorSignature: string;
  }>;
}

export interface EmployeeMaster {
  id: string;
  code: string;
  name: string;
  department: string;
  designation: string;
  dateOfJoining: string;
  basicSalary: string;
  hra: string;
  allowances: string;
  pfApplicable: boolean;
  esiApplicable: boolean;
  bankAccountMasked: string;
  panMasked: string;
}

export interface PayrollRunRecord {
  id: string;
  periodMonth: string;
  runDate: string;
  totalGross: string;
  totalDeductions: string;
  totalNet: string;
  voucherId: string | null;
  createdBy: string;
  payslips: Array<{
    id: string;
    employeeId: string;
    employeeCode: string;
    employeeName: string;
    daysWorked: number;
    gross: string;
    pf: string;
    esi: string;
    pt: string;
    tds: string;
    netPay: string;
  }>;
}

export interface BomMaster {
  id: string;
  name: string;
  finishedItemId: string;
  finishedItemName: string;
  outputQty: string;
  components: Array<{
    id: string;
    rawItemId: string;
    rawItemName: string;
    qtyRequired: string;
  }>;
}

export interface PriceListMaster {
  id: string;
  tierName: string;
  itemId: string;
  itemName: string;
  minQty: string;
  rate: string;
  effectiveFrom: string;
}

export interface TdsSectionMaster {
  id: string;
  sectionCode: string;
  description: string;
  ratePercent: string;
  threshold: string;
}

export interface TrialBalanceReport {
  asOfDate: string;
  startDate: string | null;
  balanced: boolean;
  totalDebits: string;
  totalCredits: string;
  difference: string;
  groups: Array<{
    displayGroup: string;
    totalDebits: string;
    totalCredits: string;
    rows: Array<{
      ledgerId: string;
      ledgerName: string;
      groupName: string;
      closingSide: 'Dr' | 'Cr' | null;
      closingAmount: string;
      closing: string;
    }>;
  }>;
}

export interface PnlReport {
  startDate: string;
  endDate: string;
  directIncome: ReportSection;
  indirectIncome: ReportSection;
  directExpense: ReportSection;
  indirectExpense: ReportSection;
  totalIncome: string;
  totalExpense: string;
  grossProfit: string;
  operatingProfit: string;
  netProfit: string;
  isLoss: boolean;
}

export interface ReportSection {
  section: string;
  total: string;
  lines: Array<{ ledgerId: string; ledgerName: string; amount: string }>;
}

export interface BalanceSheetReport {
  asOfDate: string;
  fixedAssets: ReportSection;
  investments: ReportSection;
  currentAssets: ReportSection;
  loansAndAdvances: ReportSection;
  capital: ReportSection;
  reservesAndSurplus: ReportSection;
  loans: ReportSection;
  currentLiabilities: ReportSection;
  totalAssets: string;
  totalLiabilities: string;
  totalEquity: string;
  totalLiabilitiesAndEquity: string;
  netProfitForPeriod: string;
  balanced: boolean;
  difference: string;
}

export interface StockReport {
  asOfDate: string;
  totalClosingValue: string;
  totalClosingQty: string;
  items: Array<{
    itemId: string;
    itemName: string;
    baseUnit: string;
    hsnSacCode: string | null;
    valuationMethod: string;
    openingQty: string;
    inwardQty: string;
    outwardQty: string;
    closingQty: string;
    closingValue: string;
    averageRate: string;
  }>;
}

export interface StockAgeingReport {
  asOfDate: string;
  items: Array<{
    itemId: string;
    itemName: string;
    baseUnit: string;
    closingQty: string;
    closingValue: string;
    reorderLevel: string;
    needsReorder: boolean;
    reorderShortfall: string;
    qty0To30: string;
    qty31To60: string;
    qty61To90: string;
    qty90Plus: string;
  }>;
}

export interface Gstr1Report {
  startDate: string;
  endDate: string;
  supplierStateCode: string;
  b2b: Array<{
    invoiceNumber: string;
    invoiceDate: string;
    recipientGstin: string;
    recipientName: string;
    placeOfSupply: string;
    rate: string;
    invoiceValue: string;
    taxableValue: string;
    cgst: string;
    sgst: string;
    igst: string;
    cess: string;
  }>;
  b2bTotals: Gstr1Totals;
  b2cl: Array<{
    invoiceNumber: string;
    invoiceDate: string;
    placeOfSupply: string;
    rate: string;
    invoiceValue: string;
    taxableValue: string;
    cgst: string;
    sgst: string;
    igst: string;
    cess: string;
  }>;
  b2clTotals: Gstr1Totals;
  b2cs: Array<{
    placeOfSupply: string;
    supplyType: 'INTRA' | 'INTER';
    rate: string;
    taxableValue: string;
    cgst: string;
    sgst: string;
    igst: string;
    cess: string;
  }>;
  b2csTotals: Gstr1Totals;
  hsn: Array<{
    hsnSacCode: string;
    description: string;
    uom: string;
    quantity: string;
    rate: string;
    taxableValue: string;
    cgst: string;
    sgst: string;
    igst: string;
    cess: string;
    invoiceCount: number;
  }>;
  hsnTotals: Gstr1Totals;
  nilExempt: Array<{
    placeOfSupply: string;
    nilRated: string;
    exempted: string;
    nonGst: string;
  }>;
  nilExemptTotals: Gstr1Totals;
  totals: Gstr1Totals;
}

export interface Gstr1Totals {
  taxableValue: string;
  cgst: string;
  sgst: string;
  igst: string;
  cess: string;
  invoiceValue: string;
  invoiceCount: number;
}

export interface Gstr3bReport {
  startDate: string;
  endDate: string;
  outwardSupplies: {
    taxableValue: string;
    cgst: string;
    sgst: string;
    igst: string;
    cess: string;
    totalTax: string;
  };
  eligibleItc: {
    taxableValue: string;
    cgst: string;
    sgst: string;
    igst: string;
    cess: string;
    totalItc: string;
  };
  netPayable: {
    cgst: string;
    sgst: string;
    igst: string;
    cess: string;
    totalPayable: string;
  };
  itcCarryForward: {
    cgst: string;
    sgst: string;
    igst: string;
    cess: string;
    totalCarryForward: string;
  };
}

export interface StatementReport {
  ledgerId: string;
  ledgerName: string;
  groupName: string;
  startDate: string;
  endDate: string;
  openingBalance: string;
  openingSide: 'Dr' | 'Cr' | null;
  totalDebits: string;
  totalCredits: string;
  closingBalance: string;
  closingSide: 'Dr' | 'Cr' | null;
  consistent: boolean;
  transactions: Array<{
    voucherId: string;
    voucherNumber: string;
    voucherDate: string;
    voucherTypeName: string;
    narration: string | null;
    side: 'Dr' | 'Cr';
    amount: string;
    runningBalance: string;
    contras: Array<{ ledgerName: string; side: 'Dr' | 'Cr'; amount: string }>;
  }>;
}

export interface AgingReport {
  ledgerId: string;
  asOfDate: string;
  totalOutstanding: string;
  unallocated: string;
  buckets: Record<string, string>;
  bills: Array<{
    id: string;
    billName: string;
    billDate: string;
    dueDate: string;
    amount: string;
    settled: string;
    outstanding: string;
    overdueDays: number;
    bucket: string;
    isSettled: boolean;
  }>;
}

export interface InterestReport {
  ledgerId: string;
  ledgerName: string;
  asOfDate: string;
  interestRatePercent: string;
  totalOutstanding: string;
  totalInterest: string;
  bills: Array<{
    billName: string;
    billDate: string;
    dueDate: string;
    outstanding: string;
    overdueDays: number;
    interest: string;
  }>;
}

export interface BrsReport {
  ledgerId: string;
  ledgerName: string;
  asOfDate: string;
  bookBalance: string;
  unreconciledDeposits: string;
  unreconciledPayments: string;
  bankBalance: string;
  entries: Array<{
    entryId: string;
    voucherId: string;
    voucherDate: string;
    voucherNumber: string;
    voucherTypeName: string;
    narration: string | null;
    side: 'Dr' | 'Cr';
    amount: string;
    instrumentNumber: string | null;
    instrumentDate: string | null;
    bankDate: string | null;
    reconciled: boolean;
  }>;
}

export interface CostCentreReport {
  startDate: string;
  endDate: string;
  totalIncome: string;
  totalExpense: string;
  netContribution: string;
  costCentres: Array<{
    costCentreId: string;
    name: string;
    category: string;
    totalIncome: string;
    totalExpense: string;
    netContribution: string;
  }>;
}

export interface BudgetVarianceReport {
  startDate: string;
  endDate: string;
  rows: Array<{
    budgetId: string;
    budgetName: string;
    ledgerId: string;
    ledgerName: string;
    primaryGroup: string;
    periodFrom: string;
    periodTo: string;
    budgetAmount: string;
    actualAmount: string;
    variance: string;
    utilizationPercent: string;
  }>;
}

export interface RatioAnalysisReport {
  startDate: string;
  endDate: string;
  workingCapital: string;
  cashAndBankBalance: string;
  closingStockValue: string;
  currentAssets: string;
  currentLiabilities: string;
  totalAssets: string;
  totalLiabilities: string;
  totalEquity: string;
  totalIncome: string;
  grossProfit: string;
  netProfit: string;
  currentRatio: string;
  quickRatio: string;
  debtEquityRatio: string;
  grossProfitMarginPct: string;
  netProfitMarginPct: string;
  returnOnWorkingCapitalPct: string;
}

// ─────────────────────────────────────────────────────────────────────────
// Calls
// ─────────────────────────────────────────────────────────────────────────

export const api = {
  health: () => get<Health>('/health'),
  seed: () => post<{ ok: boolean; created: boolean }>('/seed', {}),

  login: (body: { email: string; password: string; companyId?: string }) =>
    post<{ ok: boolean; token: string; user: AuthUser; companyId: string }>('/auth/login', body),
  register: (body: {
    email: string;
    displayName: string;
    password: string;
    companyName: string;
    stateCode?: string;
    gstin?: string;
    modules?: string[];
  }) =>
    post<{
      ok: boolean;
      token: string;
      user: AuthUser;
      companyId: string;
      emailVerified: boolean;
      trialStarted: boolean;
      verification?: { expiresAt: string; devToken?: string };
      warning?: string;
    }>('/auth/register', body),
  refresh: () =>
    post<{ ok: boolean; token: string; user: AuthUser; companyId: string }>('/auth/refresh', {}),
  logout: () => post<{ ok: boolean }>('/auth/logout', {}),
  changePassword: (body: { currentPassword: string; newPassword: string }) =>
    post<{ ok: boolean }>('/auth/change-password', body),
  verifyEmail: (token: string) =>
    post<{
      ok: boolean;
      email: string;
      companyId: string;
      trialStarted: boolean;
      message: string;
    }>('/auth/verify-email', { token }),

  resendVerification: () =>
    post<{ ok: boolean; alreadyVerified: boolean; expiresAt?: string; message?: string }>(
      '/auth/resend-verification',
      {},
    ),

  me: () =>
    get<{ authenticated: boolean; user: AuthUser | null; companyId: string | null }>('/auth/me'),

  billingSubscription: () => get<SubscriptionSummary>('/billing/subscription'),
  billingInvoices: () => get<BillingInvoiceRecord[]>('/billing/invoices'),
  billingCheckout: (body: {
    planCode: 'free' | 'starter' | 'modular' | 'ca_enterprise';
    billingCycle: 'monthly' | 'annual';
    modules: string[];
    idempotencyKey?: string;
    successUrl?: string;
    cancelUrl?: string;
  }) => post<CheckoutOrderResponse>('/billing/checkout', body),
  billingVerify: (body: { pspOrderId: string; pspPaymentId: string; signature: string }) =>
    post<{ ok: boolean; orderId: string; invoiceNumber: string }>('/billing/verify', body),
  billingCancel: () =>
    post<{ ok: boolean; subscription: SubscriptionSummary }>('/billing/cancel', {}),
  users: () =>
    get<Array<{ id: string; email: string; displayName: string; role: AuthUser['role']; isActive: boolean }>>(
      '/users',
    ),
  createUser: (body: {
    email: string;
    displayName: string;
    password: string;
    role: AuthUser['role'];
  }) => post<{ ok: boolean; id: string }>('/users', body),

  companies: () => get<CompanySummary[]>('/companies'),
  createCompany: (body: {
    name: string;
    stateCode?: string;
    gstin?: string;
    financialYearFrom?: string;
  }) => post<{ ok: boolean; id: string; periodId: string }>('/companies', body),
  consolidated: (params?: { startDate?: string; endDate?: string }) =>
    get<ConsolidatedReport>(
      `/reports/consolidated${qs({ startDate: params?.startDate, endDate: params?.endDate })}`,
    ),

  company: () => get<Company>('/company'),
  periods: () => get<FiscalPeriod[]>('/periods'),
  lockPeriod: (id: string, body: { locked: boolean; reason?: string }) =>
    post<{ ok: boolean; id: string; isLocked: boolean }>(`/periods/${id}/lock`, body),

  groups: () => get<AccountGroup[]>('/groups'),
  createGroup: (body: {
    name: string;
    parentId?: string;
    primaryGroup: 'Assets' | 'Liabilities' | 'Income' | 'Expense';
    isRevenue?: boolean;
    statementSection?: string;
  }) => post<{ ok: boolean; id: string }>('/groups', body),

  ledgers: () => get<Ledger[]>('/ledgers'),
  createLedger: (body: {
    name: string;
    groupId: string;
    openingSide?: 'Dr' | 'Cr';
    openingAmount?: string;
    isBillWiseOn?: boolean;
    isCostCentresOn?: boolean;
    creditPeriodDays?: number;
    creditLimit?: string;
    interestRate?: string;
    partyGstin?: string;
    taxLedgerType?: 'CGST' | 'SGST' | 'IGST' | 'Cess';
  }) => post<{ ok: boolean; id: string }>('/ledgers', body),

  voucherTypes: () => get<VoucherType[]>('/voucher-types'),
  warehouses: () => get<Warehouse[]>('/warehouses'),
  createWarehouse: (body: { name: string }) => post<{ ok: boolean; id: string }>('/warehouses', body),

  stockItems: () => get<StockItem[]>('/stock-items'),
  createStockItem: (body: {
    name: string;
    baseUnit?: string;
    hsnSacCode?: string;
    gstRate?: string;
    valuationMethod?: 'FIFO' | 'Average' | 'LIFO';
    reorderLevel?: string;
  }) => post<{ ok: boolean; id: string }>('/stock-items', body),

  taxRates: () => get<TaxRateMaster[]>('/tax-rates'),
  createTaxRate: (body: {
    taxClassId: string;
    label: string;
    hsnSacCode?: string;
    effectiveFrom: string;
    cgstRate: string;
    sgstRate: string;
    igstRate: string;
    cessRate?: string;
  }) => post<{ ok: boolean; id: string }>('/tax-rates', body),

  costCentres: () => get<CostCentre[]>('/cost-centres'),
  createCostCentre: (body: { name: string; category?: string }) =>
    post<{ ok: boolean; id: string }>('/cost-centres', body),

  budgets: () => get<BudgetMaster[]>('/budgets'),
  createBudget: (body: {
    name: string;
    periodFrom: string;
    periodTo: string;
    ledgerId: string;
    amount: string;
  }) => post<{ ok: boolean; id: string }>('/budgets', body),

  series: (voucherTypeId: string) => get<SeriesInfo>(`/series/${voucherTypeId}`),
  vouchers: (params?: {
    startDate?: string;
    endDate?: string;
    voucherTypeId?: string;
    includeCancelled?: boolean;
  }) =>
    get<VoucherSummary[]>(
      `/vouchers${qs({
        startDate: params?.startDate,
        endDate: params?.endDate,
        voucherTypeId: params?.voucherTypeId,
        includeCancelled: params?.includeCancelled ? '1' : undefined,
      })}`,
    ),
  voucherDetail: (id: string) => get<VoucherDetail>(`/vouchers/${id}`),
  cancelVoucher: (id: string) =>
    post<{ ok: boolean; id: string; number: string; isCancelled: boolean; alterId: number }>(
      `/vouchers/${id}/cancel`,
      {},
    ),

  createVoucher: (body: {
    voucherTypeId: string;
    seriesId: string;
    date: string;
    narration?: string;
    reference?: string;
    partyLedgerId?: string;
    placeOfSupply?: string;
    entries: Array<{ ledgerId: string; side: 'Dr' | 'Cr'; amount: string }>;
    entryMeta?: Array<
      | {
          costCentreId?: string;
          instrumentNumber?: string;
          instrumentDate?: string;
          bankDate?: string;
        }
      | undefined
    >;
    billAllocations?: Array<{
      entryIndex: number;
      billName: string;
      billDate: string;
      dueDate?: string;
      billType?: 'New Ref' | 'Against Ref' | 'Advance' | 'On Account';
      amount: string;
      againstBillId?: string;
    }>;
    inventoryEntries?: Array<{
      itemId: string;
      warehouseId: string;
      quantity: string;
      direction: 'In' | 'Out';
      rate: string;
      amount: string;
      hsnSacCode?: string;
      gstRate?: string;
      uom?: string;
      orderNumber?: string;
    }>;
  }) => post<{ ok: boolean; id: string; number: string }>('/vouchers', body),

  auditLog: () => get<AuditLogResponse>('/audit-log'),
  auditAnchors: () => get<AuditAnchorResponse>('/audit-log/anchors'),
  createAuditAnchor: () =>
    post<{ ok: boolean; anchor: AuditAnchorResponse['anchors'][number] }>('/audit-log/anchor', {}),

  employees: () => get<EmployeeMaster[]>('/employees'),
  createEmployee: (body: {
    code: string;
    name: string;
    department?: string;
    designation?: string;
    basicSalary: string;
    hra?: string;
    allowances?: string;
    pfApplicable?: boolean;
    esiApplicable?: boolean;
    bankAccount?: string;
    pan?: string;
  }) => post<{ ok: boolean; id: string }>('/employees', body),
  payrollRuns: () => get<PayrollRunRecord[]>('/payroll/runs'),
  runPayroll: (body: { periodMonth: string; runDate: string; daysWorked?: number }) =>
    post<{
      ok: boolean;
      id: string;
      voucherId: string;
      voucherNumber: string;
      totalGross: string;
      totalDeductions: string;
      totalNet: string;
    }>('/payroll/run', body),

  boms: () => get<BomMaster[]>('/boms'),
  createBom: (body: {
    name: string;
    finishedItemId: string;
    outputQty: string;
    components: Array<{ rawItemId: string; qtyRequired: string }>;
  }) => post<{ ok: boolean; id: string }>('/boms', body),
  executeManufacturing: (body: {
    bomId: string;
    warehouseId: string;
    date: string;
    batches: string;
  }) =>
    post<{
      ok: boolean;
      voucherId: string;
      voucherNumber: string;
      outputQty: string;
      unitCost: string;
      totalCost: string;
    }>('/manufacturing/execute', body),

  priceLists: () => get<PriceListMaster[]>('/price-lists'),
  createPriceList: (body: {
    tierName: string;
    itemId: string;
    minQty: string;
    rate: string;
    effectiveFrom: string;
  }) => post<{ ok: boolean; id: string }>('/price-lists', body),

  autoReconcileBank: (body: {
    ledgerId: string;
    asOfDate?: string;
    csvText: string;
    apply?: boolean;
  }) =>
    post<{
      ok: boolean;
      matchedCount: number;
      matches: Array<{
        entryId: string;
        statementLineNo: number;
        bankDate: string;
        matchReason: string;
      }>;
      unmatchedCount: number;
    }>('/banking/auto-reconcile', body),

  reconcileGstr2b: (body: {
    startDate?: string;
    endDate?: string;
    portalInvoices: Array<{
      supplierGstin: string;
      invoiceNumber: string;
      invoiceDate: string;
      taxableValue: string;
      taxAmount: string;
    }>;
  }) =>
    post<{
      rows: Array<{
        key: string;
        supplierGstin: string;
        invoiceNumber: string;
        status: string;
        portalTax: string;
        booksTax: string;
        taxDiff: string;
      }>;
    }>('/gst/reconcile-2b', body),

  tdsSections: () => get<TdsSectionMaster[]>('/tds/sections'),
  calculateTds: (body: { sectionCode: string; amount: string }) =>
    post<{
      applicable: boolean;
      grossAmount: string;
      tdsAmount: string;
      netPayable: string;
    }>('/tds/calculate', body),

  scanInvoice: (text: string) =>
    post<{
      ok: boolean;
      draft: {
        supplierGstin: string | null;
        invoiceNumber: string | null;
        invoiceDate: string | null;
        gstPercent: string;
        taxableAmount: string;
        narration: string;
        source: string;
      };
    }>('/ai/scan-invoice', { text }),

  calculate: (expression: string) =>
    post<{ ok: boolean; result: string }>('/calculator', { expression }),

  trialBalance: (params?: { asOfDate?: string; startDate?: string }) =>
    get<TrialBalanceReport>(
      `/reports/trial-balance${qs({ asOfDate: params?.asOfDate, startDate: params?.startDate })}`,
    ),
  pnl: (params?: { startDate?: string; endDate?: string }) =>
    get<PnlReport>(`/reports/pnl${qs({ startDate: params?.startDate, endDate: params?.endDate })}`),
  balanceSheet: (params?: { startDate?: string; endDate?: string }) =>
    get<BalanceSheetReport>(
      `/reports/balance-sheet${qs({ startDate: params?.startDate, endDate: params?.endDate })}`,
    ),
  stock: (params?: { asOfDate?: string }) =>
    get<StockReport>(`/reports/stock${qs({ asOfDate: params?.asOfDate })}`),
  stockAgeing: (params?: { asOfDate?: string }) =>
    get<StockAgeingReport>(`/reports/stock-ageing${qs({ asOfDate: params?.asOfDate })}`),
  gstr1: (params?: { startDate?: string; endDate?: string }) =>
    get<Gstr1Report>(
      `/reports/gstr1${qs({ startDate: params?.startDate, endDate: params?.endDate })}`,
    ),
  gstr3b: (params?: { startDate?: string; endDate?: string }) =>
    get<Gstr3bReport>(
      `/reports/gstr3b${qs({ startDate: params?.startDate, endDate: params?.endDate })}`,
    ),
  statement: (ledgerId: string, params?: { startDate?: string; endDate?: string }) =>
    get<StatementReport>(
      `/reports/statement/${ledgerId}${qs({
        startDate: params?.startDate,
        endDate: params?.endDate,
      })}`,
    ),
  aging: (ledgerId: string, params?: { asOfDate?: string }) =>
    get<AgingReport>(`/bills/aging/${ledgerId}${qs({ asOfDate: params?.asOfDate })}`),
  interest: (ledgerId: string, params?: { asOfDate?: string }) =>
    get<InterestReport>(`/reports/interest/${ledgerId}${qs({ asOfDate: params?.asOfDate })}`),
  brs: (ledgerId: string, params?: { asOfDate?: string }) =>
    get<BrsReport>(`/reports/brs/${ledgerId}${qs({ asOfDate: params?.asOfDate })}`),
  reconcileBank: (body: { entryId: string; bankDate: string | null }) =>
    post<{ ok: boolean }>('/banking/reconcile', body),
  costCentreReport: (params?: { startDate?: string; endDate?: string }) =>
    get<CostCentreReport>(
      `/reports/cost-centres${qs({ startDate: params?.startDate, endDate: params?.endDate })}`,
    ),
  budgetVariance: (params?: { startDate?: string; endDate?: string }) =>
    get<BudgetVarianceReport>(
      `/reports/budget-variance${qs({
        startDate: params?.startDate,
        endDate: params?.endDate,
      })}`,
    ),
  ratios: (params?: { startDate?: string; endDate?: string }) =>
    get<RatioAnalysisReport>(
      `/reports/ratios${qs({ startDate: params?.startDate, endDate: params?.endDate })}`,
    ),
};
