import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import type { User } from '$lib/server/auth';
import { cleanupDeletedMedia, updateItem } from '$lib/server/library';
import { GET as media } from '../src/routes/api/v1/items/[id]/media/+server';
import { GET as listReports, POST as report } from '../src/routes/api/v1/reports/+server';
import { POST as resolve } from '../src/routes/api/v1/reports/[id]/resolve/+server';
import { createTestItem, eventFor, publicEventFor, unsignedEnv, user } from './fixtures';
import { PATCH as patch } from '../src/routes/api/v1/items/[id]/+server';

type ReportRow = { item_id: string; reason: string; count: number; first_at: number; last_at: number; resolved_at: number | null; resolved_by: string | null; resolution: string | null };

const send = (itemId: unknown, reason: unknown, headers: Record<string, string> = {}) =>
	report(publicEventFor('/api/v1/reports', '/api/v1/reports', null, {
		method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ itemId, reason })
	}));
const resolveAs = (actor: User | null, itemId: string, body: unknown) =>
	resolve(publicEventFor('/api/v1/reports/[id]/resolve', `/api/v1/reports/${itemId}/resolve`, actor, {
		method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
	}, itemId));
const rows = async (itemId: string) =>
	(await env.DB.prepare('SELECT * FROM reports WHERE item_id = ? ORDER BY reason').bind(itemId).all<ReportRow>()).results;
const itemRow = (id: string) => env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id)
	.first<{ storage_key: string; thumbnail_key: string; shared: number; hidden_at: number | null }>();
const getMedia = (id: string) => media(publicEventFor('/api/v1/items/[id]/media', `/api/v1/items/${id}/media`, null, undefined, id));
const queued = async (key: string) => Boolean(await env.DB.prepare('SELECT 1 FROM media_deletions WHERE storage_key = ?').bind(key).first());

async function moderator(): Promise<User> {
	const id = crypto.randomUUID();
	const email = `${id}@example.com`;
	await env.DB.prepare("INSERT INTO users (id, email, role, is_admin, created_at) VALUES (?, ?, 'moderator', 0, ?)").bind(id, email, Date.now()).run();
	return { id, email, role: 'moderator', isAdmin: false };
}

async function publicItem() {
	const owner = await user(true);
	const { item } = await createTestItem(owner, { shared: true });
	return { owner, item };
}

test('an anonymous report on a public item returns 204 and counts per reason', async () => {
	const { item } = await publicItem();
	for (const reason of ['offensive', 'spam', 'offensive']) expect((await send(item.id, reason)).status).toBe(204);
	const stored = await rows(item.id);
	expect(stored.map(({ reason, count, resolved_at }) => ({ reason, count, resolved_at }))).toEqual([
		{ reason: 'offensive', count: 2, resolved_at: null },
		{ reason: 'spam', count: 1, resolved_at: null }
	]);
	expect(Object.keys(stored[0]).sort()).toEqual(['count', 'first_at', 'item_id', 'last_at', 'reason', 'resolution', 'resolved_at', 'resolved_by']);
});

test('a report on a private, hidden or missing item returns 404 and writes nothing', async () => {
	const owner = await user(true);
	const { item: privateItem } = await createTestItem(owner);
	const { item: hidden } = await createTestItem(owner, { shared: true });
	await env.DB.prepare('UPDATE items SET shared = 0 WHERE id = ?').bind(hidden.id).run();
	for (const id of [privateItem.id, hidden.id, crypto.randomUUID()]) {
		expect((await send(id, 'spam')).status).toBe(404);
		expect(await rows(id)).toEqual([]);
	}
});

test('an invalid reason or item id returns 400, and a cross-origin report 403', async () => {
	const { item } = await publicItem();
	expect((await send(item.id, 'boring')).status).toBe(400);
	expect((await send('not-an-id', 'spam')).status).toBe(400);
	expect((await send(item.id, 'spam', { origin: 'https://evil.example' })).status).toBe(403);
	expect(await rows(item.id)).toEqual([]);
});

test('a report on a resolved pair reopens it', async () => {
	const { item } = await publicItem();
	const actor = await moderator();
	await send(item.id, 'copyright');
	expect((await resolveAs(actor, item.id, { action: 'dismiss' })).status).toBe(204);
	expect((await rows(item.id))[0]).toMatchObject({ resolution: 'dismissed', resolved_by: actor.id });
	await send(item.id, 'copyright');
	expect((await rows(item.id))[0]).toMatchObject({ count: 2, resolved_at: null, resolved_by: null, resolution: null });
});

test('listing reports needs a moderator and orders groups by total', async () => {
	const { item: few } = await publicItem();
	const { item: many } = await publicItem();
	await send(few.id, 'spam');
	for (const reason of ['spam', 'offensive', 'offensive']) await send(many.id, reason);

	expect((await listReports(publicEventFor('/api/v1/reports', '/api/v1/reports', null))).status).toBe(403);
	expect((await listReports(publicEventFor('/api/v1/reports', '/api/v1/reports', await user()))).status).toBe(403);
	expect((await listReports(publicEventFor('/api/v1/reports', '/api/v1/reports', await user(true)))).status).toBe(200);
	const response = await listReports(publicEventFor('/api/v1/reports', '/api/v1/reports', await moderator()));
	expect(response.status).toBe(200);
	expect(response.headers.get('cache-control')).toBe('private, no-store');
	const { reports } = await response.json() as { reports: { item: { id: string }; total: number; reasons: { reason: string; count: number }[] }[] };
	const mine = reports.filter(({ item }) => [few.id, many.id].includes(item.id));
	expect(mine.map(({ item, total }) => ({ id: item.id, total }))).toEqual([{ id: many.id, total: 3 }, { id: few.id, total: 1 }]);
	expect(mine[0].reasons).toEqual([{ reason: 'offensive', count: 2 }, { reason: 'spam', count: 1 }]);
});

test('hide rotates keys, hides the item and resolves its reports', async () => {
	const { item } = await publicItem();
	const actor = await moderator();
	await send(item.id, 'personal_info');
	const before = (await itemRow(item.id))!;

	expect((await resolveAs(actor, item.id, { action: 'hide', note: 'Personal information' })).status).toBe(204);
	const after = (await itemRow(item.id))!;
	expect(after.shared).toBe(0);
	expect(after.storage_key).not.toBe(before.storage_key);
	expect(after.thumbnail_key).not.toBe(before.thumbnail_key);
	expect((await rows(item.id))[0]).toMatchObject({ resolution: 'hidden', resolved_by: actor.id });
	expect((await getMedia(item.id)).status).toBe(404);

	const audit = await env.DB.prepare('SELECT actor_id, action, detail FROM audit_log WHERE item_id = ?').bind(item.id).all();
	expect(audit.results).toEqual([{ actor_id: actor.id, action: 'report_hide', detail: JSON.stringify({ note: 'Personal information' }) }]);

	await cleanupDeletedMedia(unsignedEnv);
	expect(await env.MEDIA.head(before.storage_key)).toBeNull();
	expect(await env.MEDIA.head(after.storage_key)).not.toBeNull();
	expect(await env.MEDIA.head(after.thumbnail_key)).not.toBeNull();
});

test('hide without a note returns 400, and hiding a hidden item 409 with no stray key', async () => {
	const { item } = await publicItem();
	const actor = await moderator();
	expect((await resolveAs(actor, item.id, { action: 'hide' })).status).toBe(400);
	expect((await resolveAs(actor, item.id, { action: 'hide', note: '   ' })).status).toBe(400);
	expect((await resolveAs(actor, item.id, { action: 'hide', note: 'x'.repeat(201) })).status).toBe(400);
	expect((await resolveAs(actor, item.id, { action: 'hide', note: 'Spam' })).status).toBe(204);

	const objects = new Set((await env.MEDIA.list()).objects.map((object) => object.key));
	expect((await resolveAs(actor, item.id, { action: 'hide', note: 'Spam' })).status).toBe(409);
	const added = (await env.MEDIA.list()).objects.map((object) => object.key).filter((key) => !objects.has(key));
	for (const key of added) expect(await queued(key)).toBe(true);
	expect((await resolveAs(actor, crypto.randomUUID(), { action: 'hide', note: 'Spam' })).status).toBe(404);
});

test('dismiss resolves the reports and leaves the item public', async () => {
	const { item } = await publicItem();
	const actor = await moderator();
	await send(item.id, 'other');
	expect((await resolveAs(actor, item.id, { action: 'dismiss' })).status).toBe(204);
	expect((await itemRow(item.id))!.shared).toBe(1);
	expect((await resolveAs(actor, item.id, { action: 'dismiss' })).status).toBe(404);
	expect((await resolveAs(null, item.id, { action: 'dismiss' })).status).toBe(403);
	const audit = await env.DB.prepare('SELECT action FROM audit_log WHERE item_id = ?').bind(item.id).all();
	expect(audit.results).toEqual([{ action: 'report_dismiss' }]);
});

test('hide deletes the old media at once, without waiting for the cron', async () => {
	const { item } = await publicItem();
	const before = (await itemRow(item.id))!;
	expect((await resolveAs(await moderator(), item.id, { action: 'hide', note: 'Spam' })).status).toBe(204);
	expect(await env.MEDIA.head(before.storage_key)).toBeNull();
	expect(await env.MEDIA.head(before.thumbnail_key)).toBeNull();
	expect(await queued(before.storage_key)).toBe(false);
});

test('a hidden meme can be shared again only by a moderator', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner, { shared: true });
	expect((await resolveAs(await moderator(), item.id, { action: 'hide', note: 'Offensive' })).status).toBe(204);
	await expect(updateItem(unsignedEnv, owner.id, item.id, { shared: true }, { mayUnhide: false })).rejects.toThrow('Hidden by a moderator');
	expect((await itemRow(item.id))!.shared).toBe(0);
	await updateItem(unsignedEnv, owner.id, item.id, { description: 'still editable' }, { mayUnhide: false });

	await updateItem(unsignedEnv, null, item.id, { shared: true });
	expect(await itemRow(item.id)).toMatchObject({ shared: 1, hidden_at: null });
});

test('a member who re-shares a meme a moderator hid gets 409', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner, { shared: true });
	await resolveAs(await moderator(), item.id, { action: 'hide', note: 'Offensive' });
	const response = await patch(eventFor('/api/v1/items/[id]', `/api/v1/items/${item.id}`, owner, {
		method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ shared: true })
	}, item.id));
	expect(response.status).toBe(409);
	expect((await itemRow(item.id))!.shared).toBe(0);
});
