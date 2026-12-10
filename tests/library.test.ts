import { env } from 'cloudflare:test';
import { beforeEach, expect, test, vi } from 'vitest';
import type { User } from '$lib/server/auth';
import { addToCollection, createCollection } from '$lib/server/collections';
import { cleanupDeletedMedia, createItem, deleteItem, libraryOwner, listItems, saveSharedCopy, updateItem } from '$lib/server/library';
import { createTestItem, imageInput, png, unsignedEnv, user, webp, mediaKeys } from './fixtures';

let keysBefore: string[] = [];
beforeEach(async () => {
	keysBefore = await mediaKeys();
});

test('stores the image and thumbnail, inserts the image job, and indexes the item', async () => {
	const owner = await user();
	const input = imageInput({ initial: { description: 'Đồ ăn', tags: ['meme'], extractedText: 'Caption' } });
	const { item, duplicate } = await createItem(unsignedEnv, owner.id, input);
	expect(duplicate).toBe(false);
	expect(await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(item.id).first()).toMatchObject({
		owner_id: owner.id, storage_key: item.storageKey, thumbnail_key: item.thumbnailKey,
		content_hash: input.sha256, content_type: 'image/png', width: 1, height: 1, tags: '["meme"]'
	});
	const original = await env.MEDIA.get(item.storageKey);
	const thumbnail = await env.MEDIA.get(item.thumbnailKey!);
	expect(original?.httpMetadata?.contentType).toBe('image/png');
	expect(thumbnail?.httpMetadata?.contentType).toBe('image/webp');
	expect(await original?.bytes()).toEqual(png);
	expect(await thumbnail?.bytes()).toEqual(webp);
	expect(await env.DB.prepare('SELECT kind, owner_id, state FROM ai_jobs WHERE item_id = ?').bind(item.id).first())
		.toEqual({ kind: 'image', owner_id: owner.id, state: 'pending' });
	expect(await env.DB.prepare('SELECT * FROM item_search WHERE item_id = ?').bind(item.id).first())
		.toMatchObject({ item_id: item.id, owner_id: owner.id, shared: 0, body: expect.stringContaining('dồ ăn meme caption') });
});

test('deduplicates per owner without writing new media and fills source metadata once', async () => {
	const owner = await user();
	const sameHash = imageInput();
	const first = await createItem(unsignedEnv, owner.id, sameHash);
	const before = (await env.MEDIA.list()).objects.map((object) => object.key);
	const source = { title: 'Sourced meme', creator: 'An' };
	expect(await createItem(unsignedEnv, owner.id, { ...sameHash, source })).toMatchObject({
		duplicate: true, item: { id: first.item.id, sourceMetadata: source }
	});
	expect(await createItem(unsignedEnv, owner.id, { ...sameHash, source: { title: 'Other' } })).toMatchObject({
		duplicate: true, item: { id: first.item.id, sourceMetadata: source }
	});
	expect((await env.MEDIA.list()).objects.map((object) => object.key)).toEqual(before);
	expect(await env.DB.prepare('SELECT count(*) AS count FROM ai_jobs WHERE item_id = ?').bind(first.item.id).first('count')).toBe(1);
	const other = await user();
	const second = await createItem(unsignedEnv, other.id, sameHash);
	expect(second.duplicate).toBe(false);
	expect(second.item.storageKey).not.toBe(first.item.storageKey);
});

test('rejects a PDF named .png without writing media', async () => {
	const owner = await user();
	const original = new File(['%PDF-1.7'], 'fake.png', { type: 'image/png' });
	await expect(createTestItem(owner, { original })).rejects.toThrow('Unsupported image format');
	expect(await mediaKeys()).toEqual(keysBefore);
});

test('rejects a PNG thumbnail without writing media', async () => {
	const owner = await user();
	const thumbnail = new File([png], 'fake.webp', { type: 'image/webp' });
	await expect(createTestItem(owner, { thumbnail })).rejects.toThrow('Invalid thumbnail');
	expect(await mediaKeys()).toEqual(keysBefore);
});

test.each([
	{ width: 0 }, { width: 20_001 }, { height: 0 }, { height: 20_001 }, { width: 1.5 }
])('rejects out-of-range original dimensions %j', async (dimensions) => {
	const owner = await user();
	await expect(createTestItem(owner, dimensions)).rejects.toThrow('Invalid dimensions');
	expect(await mediaKeys()).toEqual(keysBefore);
});

test('rejects a thumbnail with a side above 768 pixels', async () => {
	const owner = await user();
	const oversized = webp.slice();
	new DataView(oversized.buffer).setUint16(26, 769, true);
	await expect(createTestItem(owner, { thumbnail: new File([oversized], 'wide.webp') }))
		.rejects.toThrow('Invalid thumbnail');
	expect(await mediaKeys()).toEqual(keysBefore);
});

test('cleans both uploaded objects when the D1 insert rolls back', async () => {
	const missingOwner = crypto.randomUUID();
	await expect(createItem(unsignedEnv, missingOwner, imageInput())).rejects.toThrow();
	expect(await mediaKeys()).toEqual(keysBefore);
});

test('preserves media when D1 commits and then loses the batch response', async () => {
	const owner = await user();
	const db = {
		prepare: env.DB.prepare.bind(env.DB),
		batch: async (statements: Parameters<typeof env.DB.batch>[0]) => {
			await env.DB.batch(statements);
			throw new Error('Lost batch response');
		}
	} as unknown as typeof env.DB;
	const { item, duplicate } = await createItem({ ...unsignedEnv, DB: db }, owner.id, imageInput());
	expect(duplicate).toBe(false);
	expect(await env.MEDIA.head(item.storageKey)).not.toBeNull();
	expect(await env.MEDIA.head(item.thumbnailKey!)).not.toBeNull();
});

test('deletes the row, FTS entry and both media objects', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await deleteItem(unsignedEnv, owner.id, item.id);
	expect(await env.DB.prepare('SELECT id FROM items WHERE id = ?').bind(item.id).first()).toBeNull();
	expect(await env.DB.prepare('SELECT item_id FROM item_search WHERE item_id = ?').bind(item.id).first()).toBeNull();
	expect(await env.MEDIA.head(item.storageKey)).toBeNull();
	expect(await env.MEDIA.head(item.thumbnailKey!)).toBeNull();
	expect(await env.DB.prepare('SELECT storage_key FROM media_deletions').all()).toMatchObject({ results: [] });
});

test('queues media whose deletion failed and removes it on retry', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	const media = {
		delete: vi.fn(async (key: string) => {
			if (key === item.storageKey) throw new Error('R2 unavailable');
			await env.MEDIA.delete(key);
		})
	} as unknown as typeof env.MEDIA;
	await deleteItem({ ...unsignedEnv, MEDIA: media }, owner.id, item.id);

	expect(await env.DB.prepare('SELECT id FROM items WHERE id = ?').bind(item.id).first()).toBeNull();
	expect(await env.DB.prepare('SELECT storage_key FROM media_deletions').all())
		.toMatchObject({ results: [{ storage_key: item.storageKey }] });
	expect(await env.MEDIA.head(item.storageKey)).not.toBeNull();
	expect(await env.MEDIA.head(item.thumbnailKey!)).toBeNull();

	await cleanupDeletedMedia(unsignedEnv);
	expect(await env.MEDIA.head(item.storageKey)).toBeNull();
	expect(await env.DB.prepare('SELECT storage_key FROM media_deletions').all()).toMatchObject({ results: [] });
});

const backupEnv = { ...unsignedEnv, DISCORD_BACKUP_WEBHOOK_URL: 'https://discord.test/hook' };
const backupJobs = (itemId: string) =>
	env.DB.prepare('SELECT state, attempts FROM backup_jobs WHERE item_id = ?').bind(itemId).all().then((result) => result.results);

test('queues one Discord backup job per new item when the webhook is set (#52)', async () => {
	const owner = await user();
	const input = imageInput();
	const { item } = await createItem(backupEnv, owner.id, input);
	expect(await backupJobs(item.id)).toEqual([{ state: 'pending', attempts: 0 }]);
	expect(await createItem(backupEnv, owner.id, input)).toMatchObject({ duplicate: true });
	expect(await backupJobs(item.id)).toHaveLength(1);
});

test('queues no backup job without a webhook (#52)', async () => {
	const { item } = await createTestItem(await user());
	expect(await backupJobs(item.id)).toEqual([]);
});

test('queues a backup job for a saved shared copy (#52)', async () => {
	const { item } = await createItem(unsignedEnv, (await user()).id, imageInput({ shared: true }));
	const copy = await saveSharedCopy(backupEnv, (await user()).id, item.id);
	expect(copy.duplicate).toBe(false);
	expect(await backupJobs(copy.item.id)).toEqual([{ state: 'pending', attempts: 0 }]);
});

const passwordEnv = { ...unsignedEnv, AUTH_MODE: 'password' };

async function moderator(): Promise<User> {
	const member = await user();
	await env.DB.prepare("UPDATE users SET role = 'moderator' WHERE id = ?").bind(member.id).run();
	return { ...member, role: 'moderator', isAdmin: false };
}

test('in password mode a moderator lists another user’s item, a member does not', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	const mod = await moderator();
	const member = await user();

	expect(libraryOwner(passwordEnv, mod)).toBeNull();
	expect((await listItems(passwordEnv, mod, {})).items.map(({ id }) => id)).toContain(item.id);
	expect(libraryOwner(passwordEnv, member)).toBe(member.id);
	expect((await listItems(passwordEnv, member, {})).items.map(({ id }) => id)).not.toContain(item.id);
});

test('in password mode a moderator lists items in another user’s collection, a member does not', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	const foreign = await createCollection(env.DB, owner.id, 'Foreign');
	await addToCollection(env.DB, owner.id, foreign.id, item.id);
	const mod = await moderator();
	const member = await user();

	expect((await listItems(passwordEnv, mod, { collection: foreign.id })).items.map(({ id }) => id)).toContain(item.id);
	expect((await listItems(passwordEnv, member, { collection: foreign.id })).items).toEqual([]);
});

test('in password mode an admin lists another user’s item', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	const admin = await user(true);

	expect(libraryOwner(passwordEnv, admin)).toBeNull();
	expect((await listItems(passwordEnv, admin, {})).items.map(({ id }) => id)).toContain(item.id);
});

test('in password mode a moderator updates and deletes another user’s item, a member cannot', async () => {
	const owner = await user();
	const { item: toUpdate } = await createTestItem(owner);
	const { item: toDelete } = await createTestItem(owner);
	const { item: memberTarget } = await createTestItem(owner);
	const mod = await moderator();
	const member = await user();

	await updateItem(passwordEnv, libraryOwner(passwordEnv, mod), toUpdate.id, { description: 'Moderated' });
	expect(await env.DB.prepare('SELECT description FROM items WHERE id = ?').bind(toUpdate.id).first('description'))
		.toBe('Moderated');

	await deleteItem(passwordEnv, libraryOwner(passwordEnv, mod), toDelete.id);
	expect(await env.DB.prepare('SELECT id FROM items WHERE id = ?').bind(toDelete.id).first()).toBeNull();

	await expect(updateItem(passwordEnv, libraryOwner(passwordEnv, member), memberTarget.id, { description: 'Nope' }))
		.rejects.toThrow('Item not found');
	await expect(deleteItem(passwordEnv, libraryOwner(passwordEnv, member), memberTarget.id))
		.rejects.toThrow('Item not found');
	expect(await env.DB.prepare('SELECT id FROM items WHERE id = ?').bind(memberTarget.id).first()).toEqual({ id: memberTarget.id });
});

test('in password mode an admin updates and deletes another user’s item', async () => {
	const owner = await user();
	const { item: toUpdate } = await createTestItem(owner);
	const { item: toDelete } = await createTestItem(owner);
	const admin = await user(true);

	await updateItem(passwordEnv, libraryOwner(passwordEnv, admin), toUpdate.id, { description: 'Admin edit' });
	expect(await env.DB.prepare('SELECT description FROM items WHERE id = ?').bind(toUpdate.id).first('description'))
		.toBe('Admin edit');

	await deleteItem(passwordEnv, libraryOwner(passwordEnv, admin), toDelete.id);
	expect(await env.DB.prepare('SELECT id FROM items WHERE id = ?').bind(toDelete.id).first()).toBeNull();
});
