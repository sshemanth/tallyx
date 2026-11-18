/**
 * Pure Expression Calculator & Interest Arithmetic.
 *
 * Powers TallyPrime's Alt+C bottom calculator pane and overdue bill interest
 * calculation without floating-point drift. Zero external dependencies:
 * imports only from `./money.js`.
 */

import {
  SCALE,
  type Scaled,
  add,
  assertScaled,
  fromDecimal,
  multiplyScaled,
  neg,
  sub,
  toDecimalString,
} from './money.js';

export type ExpressionResult =
  | { readonly ok: true; readonly value: Scaled; readonly formatted: string }
  | { readonly ok: false; readonly error: string };

type Token =
  | { readonly kind: 'number'; readonly value: Scaled }
  | { readonly kind: 'op'; readonly op: '+' | '-' | '*' | '/' | '%' }
  | { readonly kind: 'lparen' }
  | { readonly kind: 'rparen' };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }

    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i += 1;
      continue;
    }

    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i += 1;
      continue;
    }

    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%') {
      tokens.push({ kind: 'op', op: ch });
      i += 1;
      continue;
    }

    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let j = i;
      let dots = 0;
      while (j < expr.length) {
        const c = expr[j]!;
        if (c >= '0' && c <= '9') {
          j += 1;
        } else if (c === '.') {
          dots += 1;
          if (dots > 1) throw new Error(`Invalid number near '${expr.slice(i, j + 1)}'.`);
          j += 1;
        } else {
          break;
        }
      }
      const raw = expr.slice(i, j);
      tokens.push({ kind: 'number', value: fromDecimal(raw) });
      i = j;
      continue;
    }

    throw new Error(`Unexpected character '${ch}' in expression.`);
  }

  return tokens;
}

function divideScaled(a: Scaled, b: Scaled): Scaled {
  if (b === 0) throw new Error('Division by zero.');
  const num = BigInt(a) * BigInt(SCALE);
  const den = BigInt(b);
  const absNum = num < 0n ? -num : num;
  const absDen = den < 0n ? -den : den;
  const q = absNum / absDen;
  const r = absNum % absDen;
  const rounded = r * 2n >= absDen ? q + 1n : q;
  const signed = (num < 0n) !== (den < 0n) ? -rounded : rounded;
  return assertScaled(Number(signed), 'divideScaled');
}

function modScaled(a: Scaled, b: Scaled): Scaled {
  if (b === 0) throw new Error('Modulo by zero.');
  return assertScaled(a % b, 'modScaled');
}

/**
 * Evaluate an arithmetic expression (`+`, `-`, `*`, `/`, `%`, unary `-`, `(...)`)
 * using exact 4-decimal scaled integers.
 */
export function evaluateExpression(expr: string): ExpressionResult {
  const trimmed = expr.trim();
  if (trimmed === '') {
    return { ok: false, error: 'Expression is empty.' };
  }

  try {
    const tokens = tokenize(trimmed);
    if (tokens.length === 0) {
      return { ok: false, error: 'Expression is empty.' };
    }

    let pos = 0;
    const peek = (): Token | undefined => tokens[pos];
    const consume = (): Token => {
      const t = tokens[pos];
      if (!t) throw new Error('Unexpected end of expression.');
      pos += 1;
      return t;
    };

    const parseExpr = (): Scaled => {
      let left = parseTerm();
      while (true) {
        const next = peek();
        if (next?.kind === 'op' && (next.op === '+' || next.op === '-')) {
          consume();
          const right = parseTerm();
          left = next.op === '+' ? add(left, right) : sub(left, right);
        } else {
          break;
        }
      }
      return left;
    };

    const parseTerm = (): Scaled => {
      let left = parseUnary();
      while (true) {
        const next = peek();
        if (next?.kind === 'op' && (next.op === '*' || next.op === '/')) {
          consume();
          const right = parseUnary();
          left = next.op === '*' ? multiplyScaled(left, right) : divideScaled(left, right);
        } else if (next?.kind === 'op' && next.op === '%') {
          // If followed by a number, unary +/-, or '(', treat as modulo;
          // otherwise treat as postfix percentage (/ 100).
          const after = tokens[pos + 1];
          const isBinary =
            after !== undefined &&
            (after.kind === 'number' ||
              after.kind === 'lparen' ||
              (after.kind === 'op' && (after.op === '+' || after.op === '-')));
          if (!isBinary) break;
          consume();
          const right = parseUnary();
          left = modScaled(left, right);
        } else {
          break;
        }
      }
      return left;
    };

    const parseUnary = (): Scaled => {
      const next = peek();
      if (next?.kind === 'op' && (next.op === '+' || next.op === '-')) {
        consume();
        const val = parseUnary();
        return next.op === '-' ? neg(val) : val;
      }
      return parsePostfix();
    };

    const parsePostfix = (): Scaled => {
      let val = parsePrimary();
      while (true) {
        const next = peek();
        if (next?.kind === 'op' && next.op === '%') {
          const after = tokens[pos + 1];
          const isBinary =
            after !== undefined &&
            (after.kind === 'number' ||
              after.kind === 'lparen' ||
              (after.kind === 'op' && (after.op === '+' || after.op === '-')));
          if (isBinary) break;
          consume();
          val = divideScaled(val, fromDecimal('100'));
        } else {
          break;
        }
      }
      return val;
    };

    const parsePrimary = (): Scaled => {
      const token = consume();
      if (token.kind === 'number') return token.value;
      if (token.kind === 'lparen') {
        const inner = parseExpr();
        const closing = consume();
        if (closing.kind !== 'rparen') {
          throw new Error("Expected ')'.");
        }
        return inner;
      }
      throw new Error('Unexpected token in expression.');
    };

    const value = parseExpr();
    if (pos < tokens.length) {
      throw new Error('Unexpected trailing input in expression.');
    }

    return { ok: true, value, formatted: toDecimalString(value) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Simple overdue interest calculation:
 *   principal * (annualRatePercent / 100) * (overdueDays / 365)
 * rounded half-away-from-zero to 4dp.
 */
export function calculateSimpleInterest(
  principalE4: Scaled,
  annualRatePercentE4: Scaled,
  overdueDays: number,
): Scaled {
  assertScaled(principalE4, 'principal');
  assertScaled(annualRatePercentE4, 'annualRatePercent');
  if (overdueDays <= 0 || principalE4 <= 0 || annualRatePercentE4 <= 0) {
    return 0;
  }

  const num =
    BigInt(principalE4) * BigInt(annualRatePercentE4) * BigInt(Math.trunc(overdueDays));
  const den = BigInt(100) * BigInt(SCALE) * BigInt(365);
  const half = den / 2n;
  const interest = (num + half) / den;
  return assertScaled(Number(interest), 'interest');
}
