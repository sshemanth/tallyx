# Security policy

## Reporting a vulnerability

Do not open a public issue for a security problem. Email
**contact@ciphersuite.software** with:

- what the issue is and where it lives (file, endpoint, or command),
- how to reproduce it,
- what an attacker gains.

You will get an acknowledgement within 72 hours. If the report is valid, a fix
and a disclosure date will be agreed with you before anything is published.

## Scope

In scope:

- the HTTP API and its authentication and authorisation checks,
- voucher numbering and the immutability guarantees on the journal,
- GST computation and rounding,
- anything that lets one company read or write another company's books.

Out of scope:

- findings that require a compromised host or database file,
- denial of service through volume alone,
- reports produced by an automated scanner with no demonstrated impact.

## Supported versions

This is pre-1.0 software under active development. Only the `main` branch is
supported; there are no maintained release branches yet.

## Handling of accounting data

The application stores financial records. Do not attach real company data to a
report. Reproduce against `npm run demo`, which seeds a synthetic company.
