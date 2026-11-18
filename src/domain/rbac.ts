/**
 * Role-Based Access Control (RBAC) & Credit Limit Rules.
 *
 * Pure domain policy — zero external imports. Enforced at the REST API layer
 * alongside PostgreSQL Row-Level Security on Cloud SQL.
 */

export type Role = 'Owner' | 'Admin' | 'Accountant' | 'Operator' | 'Auditor';

export type Permission =
  | 'company:manage'
  | 'period:lock'
  | 'master:write'
  | 'voucher:create'
  | 'voucher:cancel'
  | 'report:read'
  | 'audit:read'
  | 'payroll:run'
  | 'banking:reconcile'
  | 'users:manage';

const ALL_PERMISSIONS: readonly Permission[] = [
  'company:manage',
  'period:lock',
  'master:write',
  'voucher:create',
  'voucher:cancel',
  'report:read',
  'audit:read',
  'payroll:run',
  'banking:reconcile',
  'users:manage',
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  Owner: ALL_PERMISSIONS,
  Admin: ALL_PERMISSIONS,
  Accountant: [
    'master:write',
    'voucher:create',
    'voucher:cancel',
    'report:read',
    'audit:read',
    'payroll:run',
    'banking:reconcile',
  ],
  Operator: ['voucher:create', 'report:read'],
  Auditor: ['report:read', 'audit:read'],
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export interface CreditLimitCheck {
  readonly allowed: boolean;
  readonly projectedBalance: number;
  readonly excess: number;
}

/**
 * Check whether posting a debit to a customer ledger exceeds its configured credit limit.
 * A credit limit of 0 means unlimited credit.
 */
export function checkCreditLimit(
  currentBalanceSignedE4: number,
  newDebitAmountE4: number,
  creditLimitE4: number,
): CreditLimitCheck {
  const projectedBalance = currentBalanceSignedE4 + newDebitAmountE4;
  if (creditLimitE4 <= 0 || projectedBalance <= creditLimitE4) {
    return { allowed: true, projectedBalance, excess: 0 };
  }
  return {
    allowed: false,
    projectedBalance,
    excess: projectedBalance - creditLimitE4,
  };
}
