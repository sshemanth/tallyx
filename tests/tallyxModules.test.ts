import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ENABLED_MODULES,
  TALLYX_MODULES,
  estimateAnnualMonthlyEquivalent,
  estimateMonthlyPrice,
  normalizeModules,
} from '../src/client/modules.js';

describe('Tallyx Modular Department Configuration & SEO', () => {
  it('defines 7 distinct departments with core accounting enforced', () => {
    expect(TALLYX_MODULES.length).toBe(7);
    expect(DEFAULT_ENABLED_MODULES.length).toBe(7);

    // Core 'accounting' cannot be dropped even when excluded or bogus IDs are passed
    expect(normalizeModules(['payroll', 'unknown-mod', 'payroll'])).toEqual([
      'accounting',
      'payroll',
    ]);
  });

  it('prices each module and the full-suite bundle from one table', () => {
    const starterPrice = estimateMonthlyPrice(['accounting']);
    expect(starterPrice).toBe(999);

    const tradingPrice = estimateMonthlyPrice(['accounting', 'invoicing', 'inventory']);
    expect(tradingPrice).toBe(999 + 399 + 499);

    // A five-module shop selection never costs more than the full suite.
    const shopPrice = estimateMonthlyPrice([
      'accounting',
      'invoicing',
      'inventory',
      'sales',
      'purchase',
    ]);
    expect(shopPrice).toBe(999 + 399 + 499 + 299 + 299);
    expect(shopPrice).toBeLessThan(2499);

    // The bundle is cheaper than buying all seven separately (3493).
    const fullPrice = estimateMonthlyPrice(DEFAULT_ENABLED_MODULES);
    expect(fullPrice).toBe(2499);

    const annual = estimateAnnualMonthlyEquivalent(DEFAULT_ENABLED_MODULES);
    expect(annual.annualTotalInr).toBe(23990);
    expect(annual.effectiveMonthlyInr).toBe(1999);
  });

  it('embeds valid SoftwareApplication and FAQPage JSON-LD in index.html', () => {
    const html = readFileSync(resolve(process.cwd(), 'src/client/index.html'), 'utf8');
    expect(html).toContain(
      '<title>Tallyx | Modern Cloud Accounting, GST &amp; Modular Business Software</title>',
    );
    expect(html).toContain('tallyx-icon.png');
    expect(html).toContain('Plus+Jakarta+Sans');
    expect(html).toContain('JetBrains+Mono');

    const match = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    const schema = JSON.parse(match![1]!) as { '@graph': Array<{ '@type': string }> };
    const types = schema['@graph'].map((n) => n['@type']);
    expect(types).toContain('SoftwareApplication');
    expect(types).toContain('FAQPage');
  });
});
