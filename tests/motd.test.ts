import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { memeOfTheDay } from '$lib/server/library';
import { GET } from '../src/routes/api/v1/motd/+server';
import { eventFor, publicEventFor, unsignedEnv, user } from './fixtures';

const day = 86_400_000;
const motd = (actor: Awaited<ReturnType<typeof user>> | null, publicMode = true) =>
	GET((publicMode ? publicEventFor : eventFor)('/api/v1/motd', '/api/v1/motd', actor));

// First in the file, while the database holds no shared items.
test('is null, and the endpoint returns no item, when nothing is shared', async () => {
	const owner = await user();
	await env.DB.prepare(`INSERT INTO items (id, owner_id, content_hash, storage_key, content_type, width, height, created_at)
		VALUES (?, ?, ?, ?, 'image/png', 1, 1, 1)`).bind(crypto.randomUUID(), owner.id, 'a'.repeat(64), 'a'.repeat(64)).run();
	expect(await memeOfTheDay(unsignedEnv)).toBeNull();
	const response = await motd(null);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ item: null });
});

test('picks one shared item per UTC day from the day number, stable all day and changing daily', async () => {
	const owner = await user();
	await env.DB.prepare(`
		WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 5)
		INSERT INTO items (id, owner_id, content_hash, storage_key, content_type, width, height, shared, created_at)
		SELECT printf('motd-%d', n), ?, printf('%064x', n + 100), printf('%064x', n + 100), 'image/png', 1, 1, 1, 10 + n FROM sequence
	`).bind(owner.id).run();
	const ordered = ['motd-1', 'motd-2', 'motd-3', 'motd-4', 'motd-5'];
	const dayNumber = 20_000;
	const start = dayNumber * day;
	const pick = await memeOfTheDay(unsignedEnv, start);
	expect(pick?.id).toBe(ordered[(dayNumber * 2654435761) % 5]);
	expect((await memeOfTheDay(unsignedEnv, start + day - 1))?.id).toBe(pick?.id);
	expect((await memeOfTheDay(unsignedEnv, start + day))?.id).toBe(ordered[((dayNumber + 1) * 2654435761) % 5]);
	expect((await memeOfTheDay(unsignedEnv, start + day))?.id).not.toBe(pick?.id);
	expect(pick).toMatchObject({ shared: true, favorite: false, thumbnail_url: `/api/v1/items/${pick?.id}/media?size=thumbnail` });
});

test('is public and cached for an hour in public mode, and members-only and private in password mode', async () => {
	const response = await motd(null);
	expect(response.status).toBe(200);
	expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
	expect((await response.json()).item.shared).toBe(true);

	expect((await motd(null, false)).status).toBe(401);
	const member = await motd(await user(), false);
	expect(member.status).toBe(200);
	expect(member.headers.get('cache-control')).toBe('private, max-age=3600');
});
