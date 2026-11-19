# Resend DNS setup for ciphersuite.software

Resend needs four DNS records before it will send mail from this domain. Until
they exist, every send returns **403 "domain is not verified"**.

Current status: `not_started`. The code is on `main` but **not deployed**, because
deploying it now would create accounts that can never confirm their email.

## Before you start: the SPF conflict

The domain already has this SPF record (Zoho Mail + Brevo):

```
v=spf1 include:zohomail.com.au include:spf.brevo.com ~all
```

Resend wants to add `include:amazonses.com` to the **root** SPF. A domain may
only have **one** SPF record. If you add Resend's as a second TXT record, SPF
breaks for all three senders and your existing Zoho/Brevo mail starts failing.

**Correct approach:** edit the existing record to:

```
v=spf1 include:zohomail.com.au include:spf.brevo.com include:amazonses.com ~all
```

Do not create a second `v=spf1` record at the root.

## Records to add in Cloudflare DNS

### 1. DKIM (required)

| Field | Value |
|---|---|
| Type | TXT |
| Name | `resend._domainkey` |
| TTL | Auto |
| Proxy | DNS only (grey cloud) |

Value (one line, no wrapping):

```
p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDhcFc7mZrDeml0Ao+FZgEpYzMk75gtgvUW0hgxOh3fbms5En0rrzOao/QICuddTLCjKfDnKSNcItaAdTLGaNQ4rlCn0kH5V+dJB6xM8gjJ80y62Ty1d2GBFizUPtd6geUrXSu9IYnctDN0B1F9N5uO0VX7ysLHurZ6MXjYQOyarQIDAQAB
```

### 2. SPF for the `send` subdomain (required)

| Field | Value |
|---|---|
| Type | TXT |
| Name | `send` |
| TTL | Auto |
| Proxy | DNS only |

Value:

```
v=spf1 include:amazonses.com ~all
```

### 3. MX for the `send` subdomain (required)

| Field | Value |
|---|---|
| Type | MX |
| Name | `send` |
| Priority | 10 |
| TTL | Auto |
| Proxy | DNS only |

Value:

```
feedback-smtp.ap-northeast-1.amazonses.com
```

### 4. Return-Path CNAME (required)

| Field | Value |
|---|---|
| Type | CNAME |
| Name | `rsend` |
| TTL | Auto |
| Proxy | DNS only (grey cloud) |

Value:

```
send.forge.rmta.net
```

**The CNAME must be DNS only.** Cloudflare proxies CNAMEs by default (orange
cloud), and a proxied CNAME returns Cloudflare IPs instead of Resend's, which
fails verification and breaks bounce handling.

### 5. Edit the root SPF (see the conflict note above)

| Field | Value |
|---|---|
| Type | TXT |
| Name | `@` |
| TTL | Auto |

Value:

```
v=spf1 include:zohomail.com.au include:spf.brevo.com include:amazonses.com ~all
```

## Then

1. In Resend → Domains → `ciphersuite.software`, click **Verify DNS Records**.
2. Wait for status `verified`. Propagation is usually minutes; DKIM can take up
   to an hour.
3. Confirm with:

```bash
dig +short TXT resend._domainkey.ciphersuite.software
dig +short TXT send.ciphersuite.software
dig +short MX send.ciphersuite.software
dig +short CNAME rsend.ciphersuite.software
```

4. Send a test:

```bash
curl -s -X POST https://api.resend.com/emails \
  -H "Authorization: Bearer $RESEND_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"from":"Tallyx <no-reply@ciphersuite.software>","to":["contact@ciphersuite.software"],"subject":"Tallyx mail test","text":"Sending works."}'
```

A `200` with an `id` means it is live. A `403` means the domain is still
unverified.

## Application settings

Set on Cloud Run once the domain verifies:

| Variable | Value |
|---|---|
| `RESEND_API_KEY` | the `re_...` key |
| `MAIL_FROM` | `Tallyx <no-reply@ciphersuite.software>` |
| `APP_BASE_URL` | `https://tallyx.ciphersuite.software` |

`APP_BASE_URL` matters: it is the host in the confirmation link. If it is
wrong, every signup link points at the wrong place.

## Note on the sending address

`no-reply@` is a bad address for a product people will reply to. Consider
`hello@ciphersuite.software` or `support@ciphersuite.software` for `MAIL_FROM`
so replies reach a human.
