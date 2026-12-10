# Moderator Role Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `moderator` role between member and admin who can manage everyone's items and collections but cannot invite members or change roles.

**Architecture:** Single source of truth moves from `users.is_admin` (0/1) to a new `users.role` column (`member|moderator|admin`), added by an expand-first migration with backfill; `is_admin` is dual-written for rollback safety and dropped in a later release. `User` gains `role` and keeps a derived `isAdmin` so existing call sites barely change. Authorization becomes rank-based (`member 1 < moderator 2 < admin 3`): moderators pass member routes and get unscoped library/collection access in both auth modes, while invitations stay admin-only. Public-mode Access identities stop auto-becoming admin: the DB row's role wins, defaulting to member.

**Tech Stack:** TypeScript, SvelteKit, Cloudflare D1 (SQLite) + migrations, Vitest via `@cloudflare/vitest-plugin`, wrangler deploy.

**Spec:** `docs/superpowers/specs/2026-12-10-moderator-role-design.md`

## Global Constraints

- Migration is expand-only in this release (add column + backfill). Do not drop or rename `is_admin`; drop it in a later contract release.
- New code dual-writes `is_admin = 1` iff `role = 'admin'` on every user insert it makes.
- Invitations remain admin-only (`POST /api/v1/invitations` stays `'admin'`; `createInvitation` SQL guard becomes `role = 'admin'`).
- A brand-new public-mode Access identity gets `role = 'member'` in the DB (never auto-admin). Existing rows keep their role.
- No new UI screens, no CLI script. Role assignment is documented wrangler SQL in the README.
- Commit identity: `Phuc Nguyen <16951671+phucnht@users.noreply.github.com>`; no AI attribution trailers in commits or PR bodies.
- Every task ends green: `bun run check && bun run test` in the submodule (type errors in test fixtures count).

## Review Focus

1. **Access identity lockout/promotion flip:** a Cloudflare Access identity with no DB row must land as `member` (403 on member routes in public mode), and a pre-existing admin row must stay `admin` after the upsert — both pinned in `public-auth.test.ts`.
2. **Moderator in public mode:** Access moderator passes `member` routes (list/edit/delete items) but gets 403 on invitations — pinned in the `requireRole` matrix and route tests.
3. **Password-mode admin becomes unscoped (behavior change):** `libraryOwner` returns `null` for rank ≥ moderator in both modes, so a password-mode admin now lists/manages everyone's items. Pinned by a library/route test so it is a deliberate, visible change.
4. **Collections null-owner SQL:** with a non-null owner the queries must behave exactly as today (member cannot rename/delete/list another user's collection) — existing `collections.test.ts` cases stay green alongside new null-scope cases.
5. **Rollback-window self-heal:** a user row created by the old release during a rollback window has `is_admin = 1` but `role = 'member'`; `authenticate`/`upsertAccessUser` must read that as admin, pinned by a test with such a row.

---

### Task 1: Role column, User type, and auth resolution

**Files:**
- Create: `migrations/0005_user_roles.sql`
- Modify: `src/lib/server/auth.ts` (`User` type ~L7, `setupFirstAdmin` ~L85-105, `registerWithInvitation` insert ~L122, login-link insert ~L210, `upsertAccessAdmin` ~L140-149, `createInvitation` guard ~L254-262, `authenticate` ~L239-244)
- Modify: `src/hooks.server.ts:3,13` (import + call rename)
- Test: `tests/auth.test.ts`, `tests/public-auth.test.ts`, `tests/request.test.ts` (fixtures only: add `role` to user literals — the matrix itself is Task 2)

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `export type UserRole = 'member' | 'moderator' | 'admin'`
  - `export type User = { id: string; email: string; role: UserRole; isAdmin: boolean }` — `isAdmin` is always `role === 'admin'` at every construction site.
  - `export const roleRank = (role: UserRole): number` → member 1, moderator 2, admin 3.
  - `upsertAccessUser(db: D1Database, email: string): Promise<User>` — replaces `upsertAccessAdmin`: `INSERT ... (role 'member', is_admin 0) ON CONFLICT(email) DO NOTHING`, then `SELECT id, email, role, is_admin WHERE email = ?`; returns existing role preserved. Effective role resolution everywhere a row is read: `role === 'member' && is_admin === 1 ? 'admin' : role` (rollback self-heal, Review Focus 5).
  - `authenticate()` returns role from the row (with the self-heal rule).
  - All `INSERT INTO users` sites set `role` explicitly and dual-write `is_admin`: registration/login-link → `'member'`/0, `setupFirstAdmin` → `'admin'`/1.
  - `createInvitation` guard: `WHERE id = ? AND role = 'admin'`.

- [ ] **Step 1: Write failing tests**

In `tests/public-auth.test.ts` (adapt existing `upsertAccessAdmin` uses): new email → `role === 'member'`, `isAdmin === false`; row pre-set to moderator → still moderator after upsert; row pre-set admin → still admin. In `tests/auth.test.ts`: after `setupFirstAdmin`, `authenticate` yields `role === 'admin'`; `createInvitation` rejects a moderator (`role='moderator'` row) with `'Forbidden'`; a self-heal row (`is_admin=1, role='member'`) authenticates as admin. Update test helpers that minted admins via `upsertAccessAdmin` to upsert then `UPDATE users SET role='admin', is_admin=1`. In `tests/request.test.ts` add `role` to the `admin`/`member` literals only.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun run test tests/auth.test.ts tests/public-auth.test.ts`
Expected: FAIL (`upsertAccessUser`/`role` not defined, type errors).

- [ ] **Step 3: Implement**

Create `migrations/0005_user_roles.sql`:

```sql
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'
  CHECK (role IN ('member', 'moderator', 'admin'));
UPDATE users SET role = 'admin' WHERE is_admin = 1;
```

Then the `auth.ts` changes per Interfaces (test DB picks the migration up automatically via the vitest plugin fixtures). Rename the export and update `hooks.server.ts`.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun run check && bun run test tests/auth.test.ts tests/public-auth.test.ts tests/request.test.ts`
Expected: PASS (full existing suite still green apart from suites owned by later tasks if they reference `User` literals — fix fixtures only, do not change behavior there).

- [ ] **Step 5: Commit**

```bash
git add migrations/0005_user_roles.sql src/lib/server/auth.ts src/hooks.server.ts tests/auth.test.ts tests/public-auth.test.ts tests/request.test.ts
git commit -m "feat(auth): user roles with moderator, Access identities default to member"
```

### Task 2: Rank-based requireRole

**Files:**
- Modify: `src/lib/server/request.ts:53-77` (`Role` type, `requireRole`)
- Test: `tests/request.test.ts` (`describe('requireRole')` matrix)

**Interfaces:**
- Consumes: `roleRank` and `User.role` from Task 1.
- Produces: `export type Role = 'anon' | 'member' | 'moderator' | 'admin'`. `requireRole(event, role, env)` semantics: minimum rank = `{anon:0, member:1, moderator:2, admin:3}[role]`; in public mode a nonzero requirement is raised to at least 2 (`Math.max(required, 2)`). Anonymous handling unchanged (public `anon` → caller or null; missing caller → 401 password / 403 public).

- [ ] **Step 1: Write failing tests**

Extend the matrix in `tests/request.test.ts` with a `moderator = { id: 'mod', email: 'mod@example.com', role: 'moderator', isAdmin: false }` caller:

```
['public', 'member', moderator, 'ok'], ['public', 'moderator', moderator, 'ok'],
['public', 'moderator', member, 403], ['public', 'admin', moderator, 403],
['password', 'moderator', member, 403], ['password', 'moderator', moderator, 'ok'],
['password', 'admin', moderator, 403], ['password', 'anon', moderator, 'ok']
```

- [ ] **Step 2: Run test to verify failure**

Run: `bun run test tests/request.test.ts`
Expected: FAIL (moderator caller rejected in public mode / `'moderator'` not a valid role).

- [ ] **Step 3: Implement**

Rewrite the gate in `requireRole` to rank comparison per Interfaces; delete the old `(role === 'admin' || mode === 'public') && !user.isAdmin` condition. Update the doc comment above `Role`.

- [ ] **Step 4: Run test to verify pass**

Run: `bun run check && bun run test tests/request.test.ts`
Expected: PASS, whole existing matrix unchanged.

- [ ] **Step 5: Commit**

```bash
git add src/lib/server/request.ts tests/request.test.ts
git commit -m "feat(auth): rank-based requireRole with moderator level"
```

### Task 3: Unscoped library for moderators and admins

**Files:**
- Modify: `src/lib/server/library.ts` (`libraryOwner`, ~L84-89)
- Test: `tests/library.test.ts` (owner-scoping cases for `listItems`/`updateItem`/`deleteItem` — mirror the existing public-admin case)

**Interfaces:**
- Consumes: `roleRank` from Task 1.
- Produces: `libraryOwner(env, user)` returns `null` for rank ≥ 2 in both modes, else `user.id`. Signature unchanged (env param kept; prefix with `_` if the checker flags it unused).

- [ ] **Step 1: Write failing tests**

Add cases mirroring the existing public-admin scoping tests in `tests/library.test.ts`: password-mode moderator `listItems` returns another user's item; moderator `updateItem`/`deleteItem` on another user's item succeeds; password-mode admin now also unscoped (Review Focus 3); member still scoped out (404/403 as today).

- [ ] **Step 2: Run tests to verify failure**

Run: `bun run test`
Expected: FAIL on the new moderator cases.

- [ ] **Step 3: Implement**

```ts
export function libraryOwner(_env: Pick<Env, 'AUTH_MODE'>, user: User): string | null {
	return roleRank(user.role) > 1 ? null : user.id;
}
```

(import `roleRank` from `./auth`; update the doc comment.)

- [ ] **Step 4: Run tests to verify pass**

Run: `bun run check && bun run test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/server/library.ts tests/library.test.ts
git commit -m "feat(library): moderators and admins manage every owner's items"
```

### Task 4: Unscoped collections for moderators and admins

**Files:**
- Modify: `src/lib/server/collections.ts` (`listCollections`, `renameCollection`, `deleteCollection`, `addToCollection` signatures/SQL)
- Modify: `src/routes/api/v1/collections/+server.ts` (GET passes `libraryOwner(env, caller!)`; POST create keeps `caller!.id`)
- Modify: `src/routes/api/v1/collections/[id]/+server.ts` (PATCH/DELETE pass `libraryOwner(env, caller!)`)
- Modify: `src/routes/api/v1/collections/[id]/items/+server.ts:27` and `src/routes/api/v1/items/+server.ts:107` (owner-scope argument becomes `libraryOwner(env, caller!)`)
- Test: `tests/collections.test.ts`, `tests/collections-route.test.ts`

**Interfaces:**
- Consumes: `libraryOwner` from Task 3.
- Produces: `listCollections(db, ownerId: string | null, itemId?)`, `renameCollection(db, ownerId: string | null, collectionId, value)`, `deleteCollection(db, ownerId: string | null, collectionId)`, `addToCollection(db, ownerId: string | null, collectionId, itemId, itemOwner?)` — `null` owner means no owner filter. `createCollection(db, ownerId: string, ...)` unchanged.
- SQL pattern for null scope (single query, bind the scope twice): `WHERE (? IS NULL OR owner_id = ?)` (for `addToCollection`'s collection check: `WHERE c.id = ? AND (? IS NULL OR c.owner_id = ?)`).

- [ ] **Step 1: Write failing tests**

In `tests/collections.test.ts`: with `null` owner, list returns another user's collection; rename/delete another user's collection succeeds; add another user's item to another user's collection succeeds. Existing non-null cases must keep passing unchanged (member scoping, Review Focus 4). In `tests/collections-route.test.ts`: moderator PATCH/DELETE another user's collection → 204; member → 404.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun run test tests/collections.test.ts tests/collections-route.test.ts`
Expected: FAIL (type errors / scoped results).

- [ ] **Step 3: Implement**

Apply the `(? IS NULL OR owner_id = ?)` pattern in the four functions; update the four route call sites per Files. Keep `addToCollection`'s `itemOwner` default semantics (`coalesce(?, i.owner_id)`) intact.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun run check && bun run test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/server/collections.ts src/routes/api/v1/collections src/routes/api/v1/items/+server.ts tests/collections.test.ts tests/collections-route.test.ts
git commit -m "feat(collections): moderators and admins manage every owner's collections"
```

### Task 5: Page data role and rank-based public library

**Files:**
- Modify: `src/routes/+page.server.ts:12` (add `role: user?.role ?? null` to load return; keep `isAdmin`)
- Modify: `src/routes/+page.svelte:21` (`publicLibrary` derivation), verify `:496` canInvite unchanged

**Interfaces:**
- Consumes: `User.role` from Task 1.
- Produces: page data `role: UserRole | null`. `publicLibrary = $derived(publicMode && data.role !== 'admin' && data.role !== 'moderator')`.

- [ ] **Step 1: Write failing check**

No new unit test for a derived boolean; the failing check is the type/shape: temporarily assert via `bun run check` after adding `data.role` usage before the server change — simpler: make the server change first in Step 3 order below is reversed; instead write the failing state as: modify `+page.svelte` first, run check, expect error `Property 'role' does not exist`.

- [ ] **Step 2: Run check to verify failure**

Run: `bun run check`
Expected: FAIL with `role` missing on page data type.

- [ ] **Step 3: Implement**

Add `role` to the load return in `+page.server.ts`; change the `publicLibrary` derivation in `+page.svelte` per Interfaces. `canInvite={data.isAdmin && !publicMode}` stays as-is.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun run check && bun run build && bun run test`
Expected: PASS/build ok.

- [ ] **Step 5: Commit**

```bash
git add src/routes/+page.server.ts src/routes/+page.svelte
git commit -m "feat(ui): expose role to page, moderator sees manage actions on admin host"
```

### Task 6: README roles documentation and full verification

**Files:**
- Modify: `README.md` (Deploying section — add Roles subsection after the deploy steps)

**Interfaces:**
- Consumes: resulting role model from Tasks 1–4.
- Produces: documented grant/revoke/verify commands exactly as in the spec's Operations section, plus: check the `changes` count; public-mode moderators must also be admitted by the Access application on `ADMIN_HOST`; revoking is `UPDATE ... SET role = 'member'`.

- [ ] **Step 1: Write the docs**

Add the Roles subsection with the spec's SQL commands verbatim (grant moderator, revoke to member, SELECT verify), the Access note, and one line that admins are granted the same way (`role = 'admin'`).

- [ ] **Step 2: Verify no placeholders / stale claims**

Run: `grep -n "is_admin\|upsertAccessAdmin" README.md src/lib/server/*.ts src/hooks.server.ts`
Expected: README mentions `is_admin` only in the dual-write/rollback note if at all; no `upsertAccessAdmin` remains in src.

- [ ] **Step 3: Full verification**

Run: `bun run check && bun run build && bun run test`
Expected: all green (369 existing tests + new ones).

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: document user roles and SQL grant/revoke"
```

## Self-Review Notes (for the executor)

- Spec coverage: permission matrix → Tasks 2–4; migration/dual-write → Task 1; Access behavior change → Task 1; `libraryOwner` → Task 3; collections → Task 4; UI → Task 5; README ops → Task 6; tests → each task. The `is_admin` drop is a deliberate follow-up, not a gap.
- Type ripple: Task 1 changes `User` shape; `tests/request.test.ts` fixtures are patched there (fields only) so `bun run check` stays green task-by-task. Task 2 owns the matrix semantics.
- If `libraryOwner`'s `env` param triggers an unused warning under `_env` rename, keep the name `env` and reference it in a comment-free way the checker accepts (existing code style wins).
