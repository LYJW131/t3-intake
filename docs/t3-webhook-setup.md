# Local `rog` Deployment & `lyjw131[bot]` GitHub App Webhook Setup (v2)

In v2, `t3-intake` runs as a single local deterministic daemon (`scripts/intake-daemon.ts`) on `rog`, receiving GitHub App–level webhooks directly from `lyjw131[bot]` (App ID `5201294`) with **zero workflow files added to business repositories**.

---

## 1. Local Configuration (`config/repos.local.json`, gitignored)

Copy [`config/repos.local.example.json`](../config/repos.local.example.json) to `config/repos.local.json` and fill in:
- `dbPath`: SQLite database path (default `~/.local/share/t3-intake/intake.db`, never committed).
- `botPrivateKeyPath`: path to the `lyjw131[bot]` PEM private key with strict `chmod 600` permissions (verified at load time by `src/bot-publisher.ts`).
- `mirrors`: local read-only mirror directories for `amdl`, `amcore-go`, `ringo`, `mygomusic-am`, `lyjwpage`.
- `dispatcherThreadId` and `repos["LYJW131/lyjwpage"].coordinatorThreadId`.

Keep the GitHub App Webhook HMAC secret in an environment variable (`INTAKE_WEBHOOK_SECRET`) or local secret store.

---

## 2. GitHub App Webhook Configuration (`lyjw131[bot]`)

Configure once at the GitHub App level (App ID `5201294`):
- **Webhook URL**: Cloudflare Tunnel / T3 Connect route forwarding to `http://127.0.0.1:8787/webhook`
- **Content type**: `application/json`
- **Secret**: matches `INTAKE_WEBHOOK_SECRET` (verified via constant-time `x-hub-signature-256`)
- **Subscribed events**:
  - `Issues`
  - `Issue comments`
  - `Pull requests`
  - `Releases`
- **Repository permissions**:
  - `Issues`: Read and write
  - `Metadata`: Read-only
  - `Contents`: Read-only (optional)
  - **NEVER** grant `Workflows: write`

To onboard a new repository, simply select it on the `lyjw131[bot]` App Installation page and add one entry in `config/repos.json`.

---

## 3. Running with `systemd --user`

Start in shadow mode first (`--shadow`, zero GitHub writes):

```bash
node scripts/intake-daemon.ts --port 8787 --shadow
```

Switch to live mode (`--no-shadow`) after shadow replay verification passes:

```bash
INTAKE_WEBHOOK_SECRET="..." \
BOT_APP_PRIVATE_KEY_PATH="~/.config/t3-intake/lyjw131-bot.pem" \
node scripts/intake-daemon.ts --port 8787 --no-shadow
```

---

## 4. Safety Controls & Emergency Brake

- **Instant mobile mute**: Add label `intake: paused` on GitHub mobile/web. Both Layer 0.5 and Outbound Guard Layer 1 immediately drop all replies and label updates until `intake: paused` is removed.
- **4-reply conversational budget**: Automatic public conversational replies are capped at 4 per issue (counted only after confirmed `ok: true`). Milestone callbacks (PR opened, Release Tag verified via `git merge-base --is-ancestor`) have an independent guaranteed budget.
- **Crash recovery**: Every bot comment embeds an opaque `<!-- intake-op:<op_id> -->` key. On retry after network failure or crash, `bot-publisher` reconciles against existing GitHub comments by `op_id` before posting.
