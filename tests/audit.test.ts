import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import type { User } from '$lib/server/auth';
import { auditStatement } from '$lib/server/moderation';
import { GET as audit } from '../src/routes/api/v1/audit/+server';
import { publicEventFor, user } from './fixtures';

type Entry = { id: string; action: string; actor_email: string; item_id: string | null; detail: unknown; created_at: number };
const list = (actor: User | null, search = '') => audit(publicEventFor('/api/v1/audit', `/api/v1/audit${search}`, actor));

test('only admins read the activity log', async () => {
	expect((await list(null)).status).toBe(403);
	expect((await list(await user())).status).toBe(403);
	const id = crypto.randomUUID();
	await env.DB.prepare("INSERT INTO users (id, email, role, is_admin, created_at) VALUES (?, ?, 'moderator', 0, ?)").bind(id, `${id}@example.com`, Date.now()).run();
	expect((await list({ id, email: `${id}@example.com`, role: 'moderator', isAdmin: false })).status).toBe(403);
	expect((await list(await user(true))).status).toBe(200);
});

test('lists entries newest first with the actor email and pages by cursor', async () => {
	const admin = await user(true);
	const itemId = crypto.randomUUID();
	for (let i = 0; i < 3; i++) {
		await auditStatement(env.DB, admin.id, i === 2 ? 'report_hide' : 'report_dismiss', { itemId, detail: i === 2 ? { note: 'Spam' } : null }).run();
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
	const first = await list(admin, '?limit=2');
	expect(first.headers.get('cache-control')).toBe('private, no-store');
	const page = await first.json() as { entries: Entry[]; nextCursor: string | null };
	expect(page.entries).toHaveLength(2);
	expect(page.entries[0]).toMatchObject({ action: 'report_hide', actor_email: admin.email, item_id: itemId, detail: { note: 'Spam' } });
	expect(page.entries[0].created_at).toBeGreaterThanOrEqual(page.entries[1].created_at);
	expect(page.nextCursor).not.toBeNull();

	const rest = await (await list(admin, `?limit=2&cursor=${page.nextCursor}`)).json() as { entries: Entry[] };
	expect(rest.entries.map(({ id }) => id)).not.toContain(page.entries[0].id);
	expect(rest.entries.length).toBeGreaterThan(0);
	expect((await list(admin, '?cursor=bad')).status).toBe(400);
});
