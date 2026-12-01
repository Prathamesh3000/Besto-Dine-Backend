# Customer Follow-up: deploy notes

## FOLLOWUP_PHONE_HASH_SECRET (read before deploying)

- Generate it ONCE (for example `openssl rand -hex 32`) and store it with the other production secrets.
- NEVER rotate or change it. It is the HMAC key for every phone hash stored in consent, suppression and
  send-log rows. Changing it breaks all stored hashes: STOP replies and consent lookups stop matching, so
  people who opted out could be messaged again.
- Production has no fallback. Until it is set, the consent endpoints answer `503 FOLLOWUP_NOT_CONFIGURED`.
  (Outside production the code falls back to `JWT_SECRET`, dev and test only.)
- This work does not set it. The deployer must.

## Other optional variables (defaults from `config/index.js`)

| Variable | Default | Meaning |
|---|---|---|
| `FOLLOWUP_STOP_REPLY_SCOPE` | `platform` | A STOP reply applies to every restaurant (`platform`) or one (`restaurant`). |
| `FOLLOWUP_PROFILE_WITHDRAWAL_SCOPE` | `restaurant` | Scope of a withdrawal made in the customer profile. |
| `FOLLOWUP_GRANT_LIFTS_PLATFORM_STOP` | `true` | Whether an explicit customer opt-in lifts a platform-wide STOP. A staff entry never does. |
| `FOLLOWUP_CONSENT_RETENTION_DAYS` | `1095` | Days to keep consent evidence after withdrawal. 0 = forever. Not yet enforced by any job. |

## Back-fill for existing tenants

1. Deploy the code.
2. Dry run (no writes): `node migrations/addCustomerFollowupKey.js`
3. Review the output, then write: `node migrations/addCustomerFollowupKey.js --apply`
   It only fills missing fields: plans get `features.customerFollowup` and `limits.messagesPerMonth`
   (Silver off/0, Gold on/0, Premium on/1000), and tenants get the same on their subscription snapshot.
   Safe to re-run.
4. Permissions `followup` and `followupUnmask` are off by default for every staff role; admins bypass.
   Only the tenant owner and staff with `followupUnmask` see full phone numbers.

## Not integrated

No real WhatsApp, SMS or DLT provider is connected. With `messagesPerMonth` 0 only wa.me links and mock
mode work; the Premium quota of 1,000 is plan config only until a provider exists.
