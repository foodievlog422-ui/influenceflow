# InfluenceFlow

Hand-coded SaaS frontend plus a Netlify Functions backend and Neon PostgreSQL schema for permission-based Instagram creator workflows.

## Implemented in this source
- Responsive HTML/CSS/JavaScript dashboard, workspace sign-in and registration.
- Netlify API function: email/password auth, HttpOnly signed session cookie, Meta OAuth start/callback, encrypted Instagram access-token storage, owned-Reel lookup, comments import, commenters, campaign drafts, explicit campaign approval, suppression list.
- Scheduled worker: processes approved campaign jobs in small batches, re-checks the private-reply eligibility window and suppression list, prevents a second private reply for the same comment, records job outcomes.
- Neon schema includes app users, connected Instagram accounts, reels, commenters, campaigns, approval records, suppression records, message jobs and audit logs. `oauth_states` table was added for one-time OAuth state validation.
- Secrets are server-only environment variables; browser code never receives Meta App Secret, DB credentials, session signing key or token encryption key.

## Critical Instagram scope limit
This is **not** an arbitrary public-Reel commenter scraper. The API only attempts to list media and comments visible to the connected, eligible professional account. A Reel URL belonging to another creator is rejected if it is not returned by that connected account's authorized media endpoint. A public URL alone does not grant API access.

The worker sends a **single permitted private reply to the comment**, not an unrestricted cold DM blast. It only processes jobs after the workspace owner explicitly approves a campaign, and it re-checks the comment age (7-day private-reply limit), opt-out suppression and duplicate-send status immediately before sending. Follow-up messaging is not implemented. Meta app permissions, app review, account eligibility, platform limits and current policies still apply; Meta may reject a request.

## Required Netlify environment variables
Configure these in Netlify Site configuration → Environment variables, with Functions runtime scope, then redeploy:

- `DATABASE_URL` — Neon PostgreSQL connection string. Rotate the database role password before using this project because an earlier connection string was exposed in chat. Do not paste it into chat or source files.
- `SESSION_SECRET` — at least 32 random characters.
- `TOKEN_ENCRYPTION_KEY` — exactly 64 hex characters (32 random bytes).
- `PUBLIC_APP_URL` — `https://influenceflow.netlify.app` (or the final custom domain).
- `META_APP_ID` and `META_APP_SECRET` — from your Meta developer app.
- `META_REDIRECT_URI` — `https://influenceflow.netlify.app/api/instagram/callback` (must match the Meta app's redirect URI exactly).
- `META_GRAPH_API_VERSION` — a currently supported version, e.g. the current version shown in Meta's developer dashboard/docs. Do not leave the `vXX.X` placeholder.
- `META_OAUTH_SCOPES` — defaults to `instagram_business_basic,instagram_business_manage_comments,instagram_business_manage_messages`; use only permissions actually available and approved for the app.

Generate secrets locally (do not send them here):
```bash
openssl rand -hex 32   # use output as TOKEN_ENCRYPTION_KEY
openssl rand -base64 48 # use output as SESSION_SECRET
```

## Neon migration
The `oauth_states` table was added directly to the existing `influenceflow` database. The other nine tables are reused. Do not drop or recreate the existing schema.

## Deploy from GitHub to Netlify
1. Upload/commit this entire source folder to a private GitHub repository. Do not upload `.env` files or credentials.
2. In Netlify, open the existing `influenceflow` site and choose **Add new project → Import an existing project** (or connect the repository from Site configuration → Build & deploy).
3. Select the repository. Build command: `npm run build`; publish directory: `dist`; functions directory: `netlify/functions` (already declared in `netlify.toml`).
4. Add the environment variables above with Functions scope, then trigger a production deploy.
5. In Meta for Developers, configure the Instagram Login product, OAuth redirect URI, required permissions, webhook settings if/when enabled, app domains and privacy policy/data deletion URLs. Complete App Review and any business verification Meta requires.
6. Test using an Instagram professional account and media owned or managed by that account. Do not test with another creator's public Reel and expect comment access.

## Local checks
```bash
npm install
npm run check
npm run build
```

`npm run dev` is a static preview server only. For local Netlify Functions testing, install the Netlify CLI and run `netlify dev` with local environment variables in an ignored `.env` file.

## Not yet production-complete
- Meta App Review and live permission grants are account-specific and cannot be completed from this codebase.
- Meta webhook subscription/verification and inbox event ingestion are not configured.
- Password reset/email verification, billing/subscriptions, admin console, GDPR export/deletion automation, retention scheduler and comprehensive automated integration tests remain to be added before public SaaS launch.
- Instagram API field availability and messaging eligibility must be validated against the exact Meta app product and API version enabled for your account.
