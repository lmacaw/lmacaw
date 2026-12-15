# Lmacaw

Lmacaw is a library for collecting, finding, and sharing images and GIFs. It runs on Cloudflare
Workers with SvelteKit, D1, R2, Vectorize, and Workers AI. The application is licensed under
AGPL-3.0.

The public instance is [lmacaw.meme](https://lmacaw.meme): a read-only meme library. Visitors browse,
search, copy, and download without an account. The maintainers manage content on
`admin.lmacaw.meme`, which Cloudflare Access protects.

## Search

The search box takes free text plus operators, which the filter chips also add and remove:
`#tag` (a whole tag, any case or accents; `_` for a space, as in `#đồ_ăn`), `@creator` (the source
creator), `type:gif|image|video|audio`, and `is:fav` (your favorites; ignored when signed out).
`?q=` and `?sort=new|old` keep a filtered view in the URL. `GET /api/v1/motd` returns the shared meme
of the day.

## Auth modes

`AUTH_MODE` picks the model:

- `public` (lmacaw.meme): visitors are anonymous and read only the shared library. A request is an
  admin only when it arrives on `ADMIN_HOST` with a valid Cloudflare Access token for
  `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. There is no sign-up, sign-in, or mail.
- `password` (the default): members sign in with email and password. The first visit shows a setup
  page that creates the administrator, and only while there are no users. Email links work only when
  `RESEND_API_KEY` is set.

## Development

Use Bun 1.4.4 or newer.

```sh
bun install --frozen-lockfile
cp .dev.vars.example .dev.vars
bun run db:migrate:local
bun run build && bun run preview
```

Open <http://localhost:4173>. `.dev.vars.example` runs password mode with fake AI, so no Cloudflare
account is needed locally.

Run `bun run check` and `bun run test` before asking for review; CI runs the same checks and the
build. Tests run inside workerd through `@cloudflare/vitest-plugin`.

## Deploying

`wrangler.jsonc` describes the production Worker: the `lmacaw.meme` and `admin.lmacaw.meme` custom
domains, the bindings, the cron, and the public-mode variables.

Every push to `main` (a merged release PR) runs `.github/workflows/deploy.yml`: check, test, build,
`wrangler d1 migrations apply lmacaw --remote`, `wrangler deploy`, then a `curl` of
`https://lmacaw.meme/api/health`. Deploys never overlap or cancel each other.

**Migrations run before the new code**, so for a while the previous release runs against the new
schema. Every migration must stay compatible with the previous release: expand first (add tables,
nullable columns, indexes), and contract (drop or rename) only in a later release once no deployed
code uses the old shape.

One-time setup:

1. Create an account-owned Cloudflare API token, scoped to the `lmacaw` account only, with:
   - Account: Workers Scripts Edit, D1 Edit, Account Settings Read;
   - Zone `lmacaw.meme`: Workers Routes Edit (the custom domains).

   Bindings to Workers AI, Vectorize and R2 need no extra permission to deploy.
2. In GitHub, create the environment `production` with deployment branches limited to `main`.
3. Add the environment secret `CLOUDFLARE_API_TOKEN`. The account id comes from the
   `CLOUDFLARE_ACCOUNT_ID` environment variable if set, otherwise from the workflow's default.
4. Optionally add a required reviewer to `production`, so each deploy waits for approval.

Roll back the code with `npx wrangler rollback` (to the previous version) or
`npx wrangler rollback <version-id>`; `npx wrangler deployments list` shows the ids. Or re-run the
workflow on an older release through **Run workflow** with a tag selected (allow tags in the
environment's deployment branches first). Neither undoes a migration, which is why migrations
must stay backward compatible.

To deploy by hand from an up-to-date `main`:

```sh
bun run build
CI=1 npx -y wrangler@4.164.0 d1 migrations apply lmacaw --remote
npx -y wrangler@4.164.0 deploy
```

R2 presigned URLs are optional. Without `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and
`R2_SECRET_ACCESS_KEY` secrets, media streams through the Worker.

### Roles

Every user row carries a `role`: `member`, `moderator`, or `admin`. A moderator can manage
everyone's items and collections, but only an admin can create invitations. Roles are granted
and revoked by SQL, with no UI. Always set both `role` and `is_admin`: a legacy `is_admin = 1`
row still resolves to admin, and `is_admin = 1` keeps an admin an admin after a rollback to the
previous release.

The user row must exist first: in public mode it is created on the person's first Access login
to `ADMIN_HOST`, after which the grant applies; in password mode the user must have registered
via invitation first.

```sh
# Grant moderator
npx -y wrangler@4.164.0 d1 execute lmacaw --remote --command \
  "UPDATE users SET role = 'moderator', is_admin = 0 WHERE email = 'mod@example.com'"
# Revoke back to member
npx -y wrangler@4.164.0 d1 execute lmacaw --remote --command \
  "UPDATE users SET role = 'member', is_admin = 0 WHERE email = 'mod@example.com'"
# Grant admin
npx -y wrangler@4.164.0 d1 execute lmacaw --remote --command \
  "UPDATE users SET role = 'admin', is_admin = 1 WHERE email = 'mod@example.com'"
# Verify
npx -y wrangler@4.164.0 d1 execute lmacaw --remote --command \
  "SELECT email, role, is_admin FROM users WHERE email = 'mod@example.com'"
```

Check the `changes` count in the output: 0 means no row matched, usually a wrong email (or a
user who has not logged in / registered yet), and nothing happened.

In public mode the person must also be admitted by the Cloudflare Access application on
`ADMIN_HOST` before the DB role has any effect: Access is the authentication gate, and the
`role` column is the authorization truth.

### Reports and takedowns

Anyone viewing a public meme can report it from the detail view (Report, flag icon) with one of
five reasons: copyright, offensive, personal information, spam, or something else. Nothing about
the reporter is stored: a report is one row per meme and reason, with a count and timestamps.

Moderators and admins work through **Review → Reports** on the admin host. Dismiss closes a
meme's reports; Hide (a reason is required) unshares the meme and moves its media to new R2 keys,
so signed links and cached thumbnails already handed out stop working at once. The meme stays in
its owner's library; only a moderator or admin can share it again. The anonymous feed is cached
for 60 seconds, so its metadata can linger that long. Admins see every dismiss and hide under
**Review → Activity**.

The report endpoint stores no IP, so flood control is a Cloudflare WAF rate-limiting rule. Add it
once in the dashboard (Security → WAF → Rate limiting rules; the Free plan includes one rule):

- If incoming requests match: `http.request.uri.path eq "/api/v1/reports" and http.request.method eq "POST"`
- Characteristics: IP; rate: 10 requests per 10 seconds; action: Block for 10 seconds.

### AI analysis and semantic search

The per-minute cron describes new images with `@cf/meta/llama-3.2-11b-vision-instruct`, embeds the
merged text with `@cf/baai/bge-m3`, and stores one vector per item in the Vectorize index
`lmacaw-items` (1024 dimensions, cosine, metadata indexes `owner_id` and `shared`). Search runs
keyword FTS first and appends vector matches on page 1. AI is never needed for upload, keyword search
or browsing, and its results never overwrite owner edits.

Limits (UTC day, Workers Free): `AI_DAILY_NEURONS` (default 9000; an image counts 35, an embedding 1),
`VECTOR_QUERIES_PER_DAY` (300) and `VECTOR_LIMIT` (4500 stored vectors). When a limit is reached, jobs
wait and search is keyword only. A job is retried up to 5 times, then marked failed (Retry AI in the
item dialog). `AI_MODE=fake` uses local fakes (tests, `.dev.vars.example`; no semantic search) and
`AI_MODE=off` turns AI off.

One-time setup on the Cloudflare account:

```sh
npx wrangler vectorize create lmacaw-items --dimensions=1024 --metric=cosine
npx wrangler vectorize create-metadata-index lmacaw-items --property-name=owner_id --type=string
npx wrangler vectorize create-metadata-index lmacaw-items --property-name=shared --type=string
```

Create the metadata indexes before the first vector is inserted. The Llama vision model also needs a
one-time licence agreement per account: send it the prompt `agree` once (for example from the Workers
AI playground in the dashboard).

### Discord backup (optional)

An off-site copy of every new original, posted to one Discord webhook by the per-minute cron
(about 300 images an hour). It is off unless the secret is set. **Every image is sent, private ones
included**, so use a private channel. Apply migrations first: the backup job is written in the same
batch as the new item.

```sh
npx wrangler d1 migrations apply lmacaw --remote
npx wrangler secret put DISCORD_BACKUP_WEBHOOK_URL
```

Originals over `DISCORD_BACKUP_MAX_BYTES` (default 10 MiB, Discord's limit without boosts) get a
text notice instead of the file. Items that existed before enabling are not backed up; queue them
once with:

```sh
npx wrangler d1 execute lmacaw --remote --command "INSERT INTO backup_jobs (id, item_id, next_at, created_at) SELECT lower(hex(randomblob(16))), id, unixepoch() * 1000, created_at FROM items i WHERE NOT EXISTS (SELECT 1 FROM backup_jobs b WHERE b.item_id = i.id)"
```

Failed jobs (for example after a deleted webhook) stay in `backup_jobs` with their error. Requeue
them with `UPDATE backup_jobs SET state = 'pending', attempts = 0, next_at = 0 WHERE state = 'failed'`.

## Self-hosting

Docker self-hosting is paused while it is rebuilt on this codebase, with SQLite and filesystem or S3
storage in place of D1 and R2.

The previous app, with PostgreSQL, Docker Compose, and the Ollama AI worker, is kept on the
`legacy/postgres` branch and the `postgres-final` tag. Use them for an existing Docker install until self-hosting returns.
