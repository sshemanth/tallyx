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

  it('computes accurate affordable pay-only-for-what-you-use pricing', () => {
    const starterPrice = estimateMonthlyPrice(['accounting']);
    expect(starterPrice).toBe(149);

    const tradingPrice = estimateMonthlyPrice(['accounting', 'invoicing', 'inventory']);
    expect(tradingPrice).toBe(149 + 50 + 75);

    const fullPrice = estimateMonthlyPrice(DEFAULT_ENABLED_MODULES);
    expect(fullPrice).toBe(499);

    const annual = estimateAnnualMonthlyEquivalent(DEFAULT_ENABLED_MODULES);
    expect(annual.annualTotalInr).toBe(4790);
    expect(annual.effectiveMonthlyInr).toBe(399);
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
