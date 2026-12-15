# ntfy-corredor

Cloud corredor (GitHub Actions) for the ntfy alert system, independent of any PC:

- **Orders**: PrestaShop REST API (read usage) -> push every 6 minutes
- **Carrier transport**: IMAP sweep (REDUR, GLS, DHL, Correos Express senders) -> push
- Hourly summaries, end-of-day wrap, and a "no orders for 4h" gap alert
- Heartbeat on `<topic>-hbn` so a PC watchdog can monitor this corredor

## Security model
- ALL sensitive values (ntfy topics, webservice key, IMAP host/user/pass) live in **GitHub Actions Secrets**. Nothing is hardcoded: steps fail fast if a Secret is missing.
- Message content stays minimal (order id/amount/date/state/country; carrier mails: from/subject/date only).
- Triggers: `schedule` (cron) + manual `workflow_dispatch` with a `ping` input only — no pull_request triggers.
- Secrets are never printed: masked in logs by design.

## Runbook
- Manual test: Actions -> alertas-pedidos -> Run workflow -> ping=si
- Dedup: reads the ntfy topic cache (12h) + state committed back (`ntfy-state.json`, `transporte-state.json`). The workflow owns those files; do not hand-edit during a run.
