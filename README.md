# Shreeja Library WhatsApp CRM — V2

Migration of the supplied `server.js`, `supabaseAuth.js` and `package.json`. This is a candidate build, not a verified live WhatsApp deployment. Baileys is an unofficial integration; no code can guarantee indefinite login, zero decryption errors, or delivery. For long-term production, consider the official WhatsApp Business Platform with opt-in recipients and approved templates when required.

## Before deployment (important)

1. Keep the old Git revision and a restricted, encrypted backup of the existing database credentials/auth state. Do not copy or commit live WhatsApp session files. The supplied ZIP contained live auth_session files; remove the old linked device if those files were shared. Rotate the API secret previously exposed in the browser URL. If that secret is embedded in browser code, moving it to an authenticated server-side endpoint is necessary for real security.
2. Turn off auto-reminders while testing. Stop Cursor and suspend ALL old CRM instances using this same identity; old V1 code does not recognize V2's lease. Do not run V1 and V2 together against the same rows.
3. Run **setup.sql** once in Supabase SQL Editor (same database as the CRM). It preserves existing `whatsapp_auth` rows, restricts auth access to the service role, and adds lease/RPC and short-lived retry tables. It assumes the existing `whatsapp_auth` uses a unique text `id` and JSON/JSONB `data` as in the original JavaScript. Review any custom grants/integrations before running. No library student/payment table is touched. A schema mismatch must be corrected before use; do not drop the table.
4. In Render, set the variables below. Copy `.env.example` to `.env` only for a local test. Do not commit `.env`.

| Variable | Meaning |
|---|---|
| SUPABASE_URL | Same CRM Supabase URL |
| SUPABASE_SERVICE_ROLE_KEY | Existing server-only key; SUPABASE_SERVICE_KEY or SUPABASE_SECRET_KEY also accepted |
| WA_SECRET | NEW random secret, at least 24 characters; set the SAME value in the library backend |
| AUTH_USER | Admin username for browser test and QR |
| AUTH_PASSWORD | Different random password, at least 16 characters |
| CORS_ORIGINS | Exact library origin(s) e.g. https://library.example.com, no trailing slash, comma separated; can be empty for server-to-server calls |
| WA_SESSION_ID | `legacy` reuses old unprefixed auth IDs; a NEW value such as `library-v2` creates a separate identity requiring a QR scan, preserving old rows |
| ALLOW_LEGACY_QUERY_SECRET | `true` temporarily accepts the existing `?secret=` requests; after moving secret to backend Bearer header, set `false` |
| PORT | 10000 (Render sets it automatically) |

**Recommended migration:** If the previous session has already been deleted or repeatedly fails with bad-request, set `WA_SESSION_ID=library-v2` on Render and pair a fresh linked device once. Stop any old instance first. Do not change this ID on each deploy. Do not reuse a single linked identity across multiple services. `legacy` is provided if you want to try retaining the old identity. No auto-deletion of the old auth state.

**Note about secret rotation:** the prior Library App sent `?secret=...` from a browser. The new backend can temporarily accept that query form only when configured, but a secret exposed in client code or URLs is not private. Until your Library App is updated, rotate both values together and set the exact CORS origin. Prefer an authenticated backend proxy with per-library authorization and server-side `Authorization: Bearer ...`. CORS alone is not authentication. Do not send a secret in a URL for a new integration.

## Install and test

Use Node.js 22. In Cursor (PowerShell):

```powershell
npm install
npm run check
npm test
npm list @whiskeysockets/baileys
```

The version is deliberately pinned to `7.2.1` rather than an unbounded latest version. Commit the newly generated `package-lock.json` with the code. The lockfile could not be generated in the preparation environment because the registry was unreachable. If testing locally, use a DIFFERENT session ID and a separate consenting test account; do not start alongside an old server using the same auth state.

```powershell
npm start
```

Render native Node build: `npm ci` after committing a lockfile (or `npm install` for first build); start: `npm start`. Docker uses Node 22 Debian and installs dependencies from the lock when present. Health check path `/healthz`. Deploy with ONE instance. Render free tier may sleep or restart; persistent credentials do not mean continuous availability. Do not use a keepalive workaround to bypass platform limits.

If your repository previously tracked auth_session, `.gitignore` alone does not untrack it. In the repository, after backup/rotation:

```powershell
git rm -r --cached --ignore-unmatch auth_session
git add package.json package-lock.json server.js supabaseAuth.js helpers.js setup.sql .gitignore .dockerignore .env.example Dockerfile README.md test
git commit -m "CRM v2 session and message reliability upgrade"
git push origin main
```

The old Git history may still contain secrets; revoke the affected linked identity rather than relying on deleting the files from the latest commit.

## Browser test

- `/` public status: `whatsappConnected` means the socket is open and a valid DB lease is held; `phase` describes current state.
- `/qr` administrator login required; QR only visible to administrator. Use HTTPS in production.
- `/test` administrator login required; send a single text message to your own or consenting recipient's number. The receiver AND sender must be checked.
- Test a PDF from the existing Library App. Then restart Render once and confirm the session restores and text/PDF send still works. Test only one instance and re-enable reminders after successful verification.
- `session-conflict` (440): verify that competing services are stopped, then restart once. No reconnect fighting.
- `logged-out` (401): the device was removed by WhatsApp or a user; use a new session ID and QR only if needed, after stopping all instances. Do not try to bypass an account restriction.
- `waiting-for-lease`: another V2 process holds the identity, or an old lease is expiring. Check which service is running. Lease expiry is 45 seconds; this is not a guaranteed QR or send completion time.
- `502` / `bad-request`: WhatsApp rejected the send or query. Review Render Logs (redact any private data); do not blindly resubmit because delivery can be ambiguous.

## API compatibility

`POST /send-message` and `POST /api/send-message` are both kept. JSON or form fields: `phone` or `number`, `message`, optional `fileBase64`, `fileName`. PDF limit 15 MiB and PDF signature required. Accepted response preserves `success: true` and `message: "Sent successfully"` and adds `messageId` and `deliveryStatus: "submitted"`. Submitted is NOT confirmed delivered. Validation/security/upstream failures now have distinct HTTP codes. Existing callers must not blindly retry a 502. An optional `X-Request-ID` header or `requestId` field suppresses duplicate submissions within the same process for 10 minutes; reusing the ID for different data is rejected. It is not durable exactly-once delivery across restarts.

## What changed and what is not verified

- ESM import and current pinned Baileys; no hardcoded browser revision; supports arbitrary auth key types including LID mappings and message secrets.
- Credential write serialization and SQL transactional key batches with a database lease fence. Lease prevents cooperating V2 instances from overwriting the same identity; does not control old code that bypasses it.
- Controlled reconnect and terminal error handling, null-safe JID filter, phone normalization, registration lookup, LID mapping where available.
- In-memory recent message cache and outbound message retry fallback in Supabase. Outbound text and message metadata may include student information, kept available for 24 hours; expired records are cleaned at startup/hourly while service runs. If the service is off, expiry is enforced on reads but physical cleanup waits until startup. Inbound messages are only cached in memory; no persistent incoming archive. Restrict access and use only for consented library messaging.
- Admin-protected QR and test page, authenticated API, CORS allowlist, no archived session keys in the ZIP. The original HTML and legacy docs are retained as unserved reference files (the original server did not serve them either). Old server backup and cached WA HTML are deliberately excluded.
- Syntax checked and 8 dependency-free helper unit tests pass. npm registry was unreachable here; dependency installation, SQL execution on your project, native library compatibility, socket behavior, QR and real text/PDF delivery are NOT verified. Do not deploy straight over a functioning production service without testing.

Migration references: https://baileys.wiki/migration/v7 ; https://baileys.wiki/migration/v7-1-0 ; https://baileys.wiki/migration/v7-2-0 ; https://baileys.wiki/authentication/session-management .
