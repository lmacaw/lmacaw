# Moderator role design

Date: 2026-12-10
Status: approved design, not yet implemented

## Summary

Add a third user role, **moderator**, between member and admin. A moderator is a
member who can manage items and collections belonging to every user. Inviting
members and changing roles stay admin-only. Roles live in a new `users.role`
column, assigned by SQL (documented in the README), with no new UI and no new
CLI.

## Decisions (locked during brainstorming)

1. **Permissions:** content moderator. Moderator = member + unscoped management
   of all items and collections in both auth modes. No invitations, no role
   changes.
2. **Storage:** DB column `users.role` in `('member', 'moderator', 'admin')`,
   chosen over an env allowlist (instant revoke, no redeploy to change, tied to
   the user row, auditable) and over a second boolean (invalid states).
3. **Assignment:** wrangler D1 SQL by hand, with a SELECT verify step,
   documented in the README. No CLI script, no management UI.

## Permission matrix

Ranks: `member = 1 < moderator = 2 < admin = 3`.

| Capability | anon | member | moderator | admin |
|---|---|---|---|---|
| Read public library | ✓ | ✓ | ✓ | ✓ |
| Manage own items/collections (password mode) | – | ✓ | ✓ | ✓ |
| Manage **everyone's** items/collections | – | – | ✓ | ✓ |
| Discover / fetch URL / copy / retry AI | – | ✓ | ✓ | ✓ |
| Create invitations | – | – | – | ✓ |
| Change roles | – | – | – | SQL (operator, see below) |

Route-level change: `requireRole` gains a `'moderator'` requirement level.
No existing route moves: invitations stays `'admin'`; everything else stays
`'member'`/`'anon'`. The moderator delta is **scoping**, not route gating,
except in public mode (below).

## Data model and migration

New migration `0005_user_roles.sql`, expand-first so it is compatible with the
currently deployed code (migrations run before new code at deploy):

```sql
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'
  CHECK (role IN ('member', 'moderator', 'admin'));
UPDATE users SET role = 'admin' WHERE is_admin = 1;
```

- Additive only in this release. `is_admin` stays and new code dual-writes it
  (`is_admin = 1` iff `role = 'admin'`) on every user insert/update it makes,
  so rolling back to the previous release remains safe.
- Dropping `is_admin` is a follow-up contract migration in a later release,
  once no deployed code reads it (per the repo expand/contract deploy rule).

## Auth resolution

`User` becomes `{ id, email, role }` with derived booleans:
`isAdmin = role === 'admin'`, and moderation capability checked as rank ≥ 2.
Keeping `isAdmin` as a derived field avoids touching every existing call site.

Password mode (`authenticate()`, `src/lib/server/auth.ts`): select `role`
from the user row instead of `is_admin`. All `INSERT INTO users` sites set
`role` explicitly: registration → `'member'`, `setupFirstAdmin` → `'admin'`
(and dual-write `is_admin`). `createInvitation`'s SQL guard changes from
`is_admin = 1` to `role = 'admin'` so the column is the single source of truth
for authorization decisions.

Public mode (`src/hooks.server.ts` + `upsertAccessAdmin`): **behavior change,
the safety-critical part.** Today any Cloudflare Access identity on
`ADMIN_HOST` is auto-promoted to admin (`ON CONFLICT DO UPDATE SET is_admin = 1`).
After this change the upsert (renamed `upsertAccessUser`) inserts `role =
'member'` for a new email and **preserves the existing role** on conflict,
returning the row's role. Cloudflare Access remains the authentication gate;
the DB role is the authorization truth. An Access identity with no DB grant
gets member rank and passes nothing beyond public reads until an operator runs
the grant SQL. Existing admins are unaffected: the migration backfills their
rows to `role = 'admin'`, and their Access email matches the existing row.

## Authorization

`src/lib/server/request.ts`:

- `Role` type gains `'moderator'`; ranks `anon 0, member 1, moderator 2, admin 3`.
- Password mode: same shape as today — `anon` routes still require a signed-in
  user (401 when missing), `member`/`moderator` require rank ≥ level,
  `admin` requires rank 3.
- Public mode: `anon` routes stay open. `member` and `moderator` routes require
  rank ≥ 2 (there are no plain members in public mode; a DB member who reaches
  the admin host via Access still fails). `admin` routes require rank 3.
  Today public mode demands `isAdmin` for everything non-anon; the change is
  exactly "moderator passes member routes".

`libraryOwner()` (`src/lib/server/library.ts`): return `null` (unscoped) when
rank ≥ moderator, in both modes; otherwise the caller's id. Consequence:
password-mode admins become unscoped too (today only public-mode admins are),
which keeps the hierarchy consistent (admin ⊇ moderator).

Collections (`src/lib/server/collections.ts` + routes): functions take the
owner scope from `libraryOwner()` instead of `caller.id` for list, rename,
delete, and add-item — a `null` scope means "by id only, no owner filter".
`createCollection` keeps `caller.id`: a new collection belongs to its creator
even for moderators/admins. All routes must be audited so each owner-scoped
query goes through `libraryOwner()`; `addToCollection` already receives the
item owner that way.

Out of scope for unscoped-by-default: favorites/shared semantics per item do
not change; the moderator still acts on items through the same endpoints.

## UI

No new screens. `src/routes/+page.server.ts` additionally exposes `role`
(null for anonymous). In `+page.svelte`:

- `publicLibrary` becomes rank-based (`publicMode && role !== 'admin' &&
  role !== 'moderator'`) so a moderator on the admin host sees manage actions
  instead of the read-only public library.
- Invite button stays `data.isAdmin && !publicMode` (derived, unchanged).

`readonly={scope === 'shared'}` in the page is unchanged: in the shared scope
a moderator still uses Save-to-library, and API scoping enforces the rest.

## Operations (README)

Document a "Roles" section with exact commands:

```sh
# Grant moderator / revoke back to member
npx wrangler d1 execute lmacaw --remote --command \
  "UPDATE users SET role = 'moderator' WHERE email = 'mod@example.com'"
npx wrangler d1 execute lmacaw --remote --command \
  "SELECT email, role FROM users WHERE email = 'mod@example.com'"
```

Notes to document: check the `changes` count (0 = wrong email, nothing
happened); in public mode the person must also be admitted by the Cloudflare
Access application on `ADMIN_HOST` before the DB role has any effect;
revoking is the same UPDATE with `'member'`.

## Tests

Extend existing suites, no new files:

- `tests/request.test.ts`: rank matrix for `requireRole` in both modes —
  moderator passes member routes and fails admin routes in public mode;
  plain member fails member routes in public mode; password-mode matrix
  unchanged.
- `tests/auth.test.ts`: role mapping from DB rows; `setupFirstAdmin` writes
  `role='admin'`; `createInvitation` accepts admin, rejects moderator/member.
- `tests/public-auth.test.ts`: new Access identity gets `role='member'`
  (not admin); existing moderator row keeps its role across logins; existing
  admin row stays admin.
- Library/collections route tests: moderator lists/edits/deletes another
  user's item and collection; member still cannot; moderator still gets 403
  on `POST /invitations`.

## Rollout

1. Migration `0005` ships with this change; it is expand-only, so the
   previous release keeps working during the deploy window.
2. Release via the usual `develop → main` PR; the Deploy workflow applies
   migrations before deploying the new code.
3. Follow-up (separate later release): drop `is_admin` once no deployed code
   references it, and remove the dual-write.

## Out of scope

- No user-management UI, no CLI tooling, no audit log of role changes.
- No change to how invitations, passwords, or Access authentication work.
- Moderator cannot create invitations (that remains the admin/editorial
  boundary that distinguishes admin).
