# owlswatch_intake MCP Server

Narrow tool server for Cuenta receipt intake. The live profile exposes it through
the native OpenClaw plugin; the CLI/MCP interface remains available for tests.

The plugin's `before_prompt_build` hook includes the complete versioned skill
for Cuenta on every turn. This removes the hidden dependency on the unavailable
generic `read` tool. Other agents receive no receipt instructions. Skill loading
fails on an incomplete deployment; permissions are not broadened.

Sender verification uses trusted current-run Telegram identity and configured
numeric sender IDs on that specific receipt topic, for both the prompt and the tools. The
Receipts topic must also enforce its own sender allowlist before dispatch.
Use `scripts/configure-cuenta-intake.mjs --config /absolute/openclaw.json` to
inspect the repair plan; add `--apply` to restrict only that topic to existing
approved IDs and set its existing session to `followup`. This processes queued
receipts individually instead of steering them into another receipt's run.
Normal session resets preserve this setting; reapply after deleting/recreating
the session. Reload the existing gateway safely after a deployment/configuration
change; do not install another gateway or Telegram poller.

Downloads accept only the configured profile's inbound media directory and the
configured Cuenta workspace's inbound staging directory. Resolved paths must
remain inside those roots; arbitrary workspace files and escaping symlinks are
rejected.

The server owns all external side effects:
- Telegram Bot API `getFile`, file download, and typing indicators. Cuenta has
  no direct-send grant; OpenClaw owns its single final reply.
- Durable album buffering and spool paths.
- Operations attachment upload and expense draft creation.
- Vision receipt extraction through a configured provider.
- Cuenta memory append.

Tokens are read from environment variables first, then from the owlswatch OpenClaw profile config. Tokens are never accepted as tool parameters and are never returned in results.

## Config Inputs

Preferred environment/config names:

- `TELEGRAM_BOT_TOKEN`
- `EXPENSE_INTAKE_API_TOKEN`
- `OPERATIONS_API_BASE_URL`
- `OWLSWATCH_VISION_API_KEY`
- `OWLSWATCH_VISION_ENDPOINT`
- `OWLSWATCH_VISION_MODEL` (default `gpt-4.1-mini`)
- `OWLSWATCH_VISION_RECHECK_MODEL` (default `gpt-4.1-mini`)

OpenClaw passes these through `mcp.servers.owlswatch_intake.env` or `env.vars`.

Native OpenAI extraction requests high-detail images with system instructions
separate from the untrusted caption. It chooses a best-fit category from the
purchased items and marks that inference in `flags`; categories do not require
a caption. Dates require verbatim printed evidence and deterministic validation. Explicit
two-digit years may be expanded only within the current and previous four years,
with an inference flag. The tool never replaces a different printed year or an
unreadable year with the current year, and never calculates a missing total from
guessed values. Grand totals also require printed evidence: recognized currency markers
must agree, and separator normalization can only reinterpret the same digits
(for example, COP `24.000` is 24,000 pesos). Different digits trigger rereading.
Native confidence uses an integer percentage; 1 is never promoted to 100.

Clear receipts use one vision request. A missing vendor, total or date, invalid
date evidence, confidence below 75%, or a date outside the preceding 90 days
triggers at most one independent reread using the recheck model. Conflicting
non-null vendor, date, currency or total values remain unresolved with explicit
flags and reduced confidence; both date/total readings are retained in
`vision_verification`. Agreement or a complete reread can fill missing fields.
The 90-day window triggers a reread; a confirmed older date does not itself
force a human review. Operations retains its own old-date policy. Superseded
first-read warnings remain in the verification evidence rather than forcing
review after a clean reread. The tool saves each extraction in the private
workspace `spool/vision-extractions` directory and appends reread evidence to
`raw_ocr_text`, so it survives model handoff.
A failed reread preserves usable first-read fields. This is a bounded extraction
check, not expense approval. The existing custom vision endpoint contract is
unchanged and does not run this native OpenAI reread.

## Verification

- `scripts/uat-cuenta-vision.py`: opt-in live API checks with three generated,
  synthetic receipts (Pillow required). No real photos or business writes.
- `scripts/uat-cuenta-bootstrap.py`: actual OpenClaw/model UAT with offline
  business tools, including recorded results and unknown-status honesty.


- `scripts/smoke-cuenta.sh`: sender/context, configuration-plan and media-path
  regressions plus the tool catalog.
- `scripts/verify-cuenta-telegram-gate.mjs /installed/openclaw`: optional offline
  check of the installed runtime's actual topic admission and queue resolution.
- `scripts/uat-cuenta-bootstrap.py`: fresh-session DeepSeek/OpenClaw UAT using
  offline tools (requires a runtime `DEEPSEEK_API_KEY`, never a CLI argument).
- `scripts/deploy-cuenta.sh`: deploy only Cuenta from clean synchronized main,
  preserving other agents and runtime state.

See `docs/receipt-reliability-design.md` for the durable worker and monitoring
design; those longer-term components are not installed by this instruction fix.


### Receipt delivery tracking

The gateway emits its native `message_received` hook as an asynchronous dispatch observation. Cuenta writes the admission synchronously when its handler starts. Telegram acknowledgment and the ledger write are separate operations. Its private SQLite ledger lives under `spool/receipt-tracking/` in the Cuenta workspace. Each admission records the original message key and attachment count. The hook preserves available original images locally until a matching Ops intake receipt is confirmed. Review the pending row and original Telegram post first when recovering an interrupted intake. For an uncertain Ops submission, check its original idempotency key and retry the same payload only when appropriate.

The native upload result links file hashes to the attachments actually returned by Ops. A confirmed expense requires the same sender, source key, full set of photos, an Ops expense ID and an accepted Ops status. A first-attempt duplicate remains pending for reconciliation. An identical retry after an uncertain first response may close against the existing expense. The ledger retains compact confirmed rows and releases their image copies.

The existing local monitoring report groups admissions waiting at least 20 minutes into one operator incident. Tracking starts at plugin activation and covers receipt dispatches that reach the Telegram plugin. Time spent offline, posts Telegram never delivers, and upstream media rejected before dispatch require checking the original Telegram topic. Where the channel includes a quoted image, the receipt hook consults the active Telegram ingress row for the same source to identify the original post.

#### Recover one overdue receipt

1. On the receiver, open the private database under `$HOME/.openclaw/workspace-owlswatch/spool/receipt-tracking/ledger.sqlite3` read-only. List overdue admissions with `SELECT source_key, datetime(received_at,'unixepoch'), media_count, attempt_payload IS NOT NULL AS attempted FROM receipts WHERE status='pending' AND received_at <= unixepoch()-1200 ORDER BY received_at`. Treat the photo copies and any stored payload as private.
2. Select the original `telegram-{negative_chat_id}-{message_id}` returned by that query. Check the original message and attachments in the Receipts topic, the matching Ops intake source or idempotency key, and any existing report entry. An album can use the stored `album_key` as its Ops idempotency key. A gateway restart, upload success or Telegram reply is insufficient evidence of acceptance.
3. For an attempted request, run `node "$HOME/.openclaw/workspace-owlswatch/tools/owlswatch_intake/replay-receipt.mjs" "$source_key"` with that key to inspect replay eligibility offline. After reconciliation, append `--replay` to retry the exact saved payload against the existing Ops intake. Check the returned expense ID and attachment in Ops. A previously reported unexpected duplicate requires comparison against the existing Ops expense and remains pending for the operator.
4. For an admission with no verified attempt, the numbered files named after the source key under the same private directory are the retained original images. Query `SELECT position,digest FROM evidence WHERE source_key=? ORDER BY position` with that source key. Match SHA-256 hashes to the files. If media is incomplete, consult the original Telegram post or retained Telegram file identifier. Backfill through the authorized Ops intake with that original source and idempotency key, verify the attachment, purchase date, amount and expense ID, and retain the reconciliation evidence. Reposting in Telegram generates a new source key.
