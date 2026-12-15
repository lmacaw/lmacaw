import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import type { User } from '$lib/server/auth';
import { updateItem } from '$lib/server/library';
import { foldTerm, foldText, ftsQuery, indexItem, parseQuery } from '$lib/server/search';
import { GET } from '../src/routes/api/v1/items/+server';
import { createTestItem, listEvent, publicBindings, unsignedEnv, user } from './fixtures';

async function find(actor: User | null, query: string, scope = 'library', bindings?: typeof publicBindings) {
	const params = new URLSearchParams({ q: query, scope });
	const response = await GET(listEvent(actor, `?${params}`, bindings));
	expect(response.status).toBe(200);
	const body = await response.json() as { items: { id: string }[] };
	return body.items.map(({ id }) => id);
}

test('normalizes case and đ, treats punctuation as separators, and caps prefix terms', () => {
	expect(foldText('ĐỒ ĂN')).toBe('dồ ăn');
	expect(ftsQuery('Đồ ăn')).toBe('"do"* "an"*');
	expect(ftsQuery('"*-')).toBeNull();
	expect(ftsQuery('a b c d e f g h i j')).toBe('"a"* "b"* "c"* "d"* "e"* "f"* "g"* "h"*');
});

test('matches unaccented Vietnamese tags and uppercase query text', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner, { initial: { description: 'con mèo', tags: ['đồ ăn'], extractedText: null } });
	expect(await find(owner, 'do an')).toEqual([item.id]);
	expect(await find(owner, 'MÈO')).toEqual([item.id]);
	expect(await find(owner, '"do"* -an')).toEqual([item.id]);
	expect(await find(owner, 'banana')).toEqual([]);
});

test.each(['"', '*', '-'])('lists normally for a punctuation-only query %s', async (query) => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	expect(await find(owner, query)).toEqual([item.id]);
});

test('replaces indexed tags after an owner edit', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner, { initial: { description: '', tags: ['oldtag'], extractedText: null } });
	expect(await find(owner, 'oldtag')).toEqual([item.id]);
	await updateItem(unsignedEnv, owner.id, item.id, { tags: ['newtag'] });
	expect(await find(owner, 'oldtag')).toEqual([]);
	expect(await find(owner, 'newtag')).toEqual([item.id]);
});

test('indexes analysis fallback text and replaces it with owner fields when edited', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await env.DB.batch([
		env.DB.prepare(`INSERT INTO item_analysis (item_id, description, extracted_text, suggested_tags, updated_at)
			VALUES (?, ?, ?, ?, ?)`).bind(item.id, 'blue cat', 'late meeting', '["tired"]', Date.now()),
		...indexItem(env.DB, item.id)
	]);
	expect(await find(owner, 'blue meeting tired')).toEqual([item.id]);
	await updateItem(unsignedEnv, owner.id, item.id, { description: 'orange cat', extractedText: '', tags: ['rested'] });
	expect(await find(owner, 'orange rested')).toEqual([item.id]);
	for (const word of ['blue', 'meeting', 'tired']) expect(await find(owner, word)).toEqual([]);
});

test('shared search filters private items even if an FTS row is stale', async () => {
	const owner = await user();
	const viewer = await user();
	const initial = { description: 'privacytoken', tags: [], extractedText: null };
	const { item: privateItem } = await createTestItem(owner, { initial });
	const { item: sharedItem } = await createTestItem(owner, { initial });
	await updateItem(unsignedEnv, owner.id, sharedItem.id, { shared: true });
	await env.DB.prepare('UPDATE item_search SET shared = 1 WHERE item_id = ?').bind(privateItem.id).run();
	expect(await find(viewer, 'privacytoken', 'shared')).toEqual([sharedItem.id]);
});

test('parses operators out of the search box and leaves the rest as free text', () => {
	expect(parseQuery('  con mèo #Đồ_Ăn @Nguyễn type:GIF type:image is:fav  ')).toEqual({
		text: 'con mèo', tags: ['do an'], creators: ['nguyen'], types: ['gif', 'image'], favorite: true
	});
	expect(parseQuery('#a #B type:gif type:gif')).toEqual({ text: '', tags: ['a', 'b'], creators: [], types: ['gif'], favorite: false });
	// Lone markers, unknown types and other prefixes stay text.
	expect(parseQuery('# @ type:pdf is:shared a#b')).toEqual({
		text: '# @ type:pdf is:shared a#b', tags: [], creators: [], types: [], favorite: false
	});
	expect(parseQuery('')).toEqual({ text: '', tags: [], creators: [], types: [], favorite: false });
});

test('folds Vietnamese diacritics, đ and case in tag and creator terms', () => {
	expect(foldTerm('ĐƯỜNG Phố Hà Nội')).toBe('duong pho ha noi');
	expect(foldTerm('Ồ_Ạ  ')).toBe('o a');
	expect(foldTerm('Crème Brûlée')).toBe('creme brulee');
});

async function itemWith(owner: User, tags: string[], fields: { creator?: string; type?: string; suggested?: string[]; text?: string } = {}) {
	const { item } = await createTestItem(owner, {
		initial: { description: fields.text ?? '', tags, extractedText: null },
		source: fields.creator ? { creator: fields.creator } : null
	});
	if (fields.type) await env.DB.prepare('UPDATE items SET content_type = ? WHERE id = ?').bind(fields.type, item.id).run();
	if (fields.suggested) {
		await env.DB.batch([
			env.DB.prepare(`INSERT INTO item_analysis (item_id, suggested_tags, updated_at) VALUES (?, ?, ?)`)
				.bind(item.id, JSON.stringify(fields.suggested), Date.now()),
			...indexItem(env.DB, item.id)
		]);
	}
	return item.id;
}

test('#tag matches whole tags without case or diacritics, falls back to suggested tags, and ANDs', async () => {
	const owner = await user();
	const food = await itemWith(owner, ['Đồ ăn', 'mèo']);
	const cat = await itemWith(owner, ['mèo con']);
	const suggested = await itemWith(owner, [], { suggested: ['đồ ăn'] });
	await itemWith(owner, ['other'], { suggested: ['đồ ăn'] });
	expect(new Set(await find(owner, '#do_an'))).toEqual(new Set([food, suggested]));
	expect(await find(owner, '#ĐỒ_ĂN #Meo')).toEqual([food]);
	expect(await find(owner, '#meo_con')).toEqual([cat]);
	expect(await find(owner, '#meo #nothing')).toEqual([]);
	// A value with SQL in it is only ever a bound parameter.
	expect(await find(owner, "#x')OR(1=1")).toEqual([]);
});

test('@creator matches part of the source creator without case or diacritics', async () => {
	const owner = await user();
	const an = await itemWith(owner, [], { creator: 'Nguyễn Văn An' });
	await itemWith(owner, []);
	expect(await find(owner, '@nguyen')).toEqual([an]);
	expect(await find(owner, '@VĂN_AN')).toEqual([an]);
	expect(await find(owner, '@an @nguyen')).toEqual([an]);
	expect(await find(owner, '@binh')).toEqual([]);
});

test('type: filters by media type, and several types match any of them', async () => {
	const owner = await user();
	const png = await itemWith(owner, []);
	const gif = await itemWith(owner, [], { type: 'image/gif' });
	const video = await itemWith(owner, [], { type: 'video/mp4' });
	const audio = await itemWith(owner, [], { type: 'audio/mpeg' });
	expect(await find(owner, 'type:gif')).toEqual([gif]);
	expect(await find(owner, 'type:image')).toEqual([png]);
	expect(await find(owner, 'type:video')).toEqual([video]);
	expect(await find(owner, 'type:audio')).toEqual([audio]);
	expect(new Set(await find(owner, 'type:gif type:image'))).toEqual(new Set([gif, png]));
});

test('is:fav keeps the caller\'s favorites and is ignored for anonymous callers', async () => {
	const owner = await user();
	const loved = await itemWith(owner, ['shared']);
	const plain = await itemWith(owner, ['shared']);
	await updateItem(unsignedEnv, owner.id, loved, { favorite: true, shared: true });
	await updateItem(unsignedEnv, owner.id, plain, { shared: true });
	expect(await find(owner, 'is:fav')).toEqual([loved]);
	expect(await find(owner, 'is:fav #shared', 'shared')).toEqual([loved]);
	// Another member's favorites in the shared library are not theirs.
	expect(await find(await user(), 'is:fav #shared', 'shared')).toEqual([]);
	expect(new Set(await find(null, 'is:fav #shared', 'shared', publicBindings))).toEqual(new Set([loved, plain]));
});

test('operators combine with free text', async () => {
	const owner = await user();
	const hit = await itemWith(owner, ['cat'], { text: 'monday mood', type: 'image/gif', creator: 'An' });
	await itemWith(owner, ['cat'], { text: 'friday mood', type: 'image/gif', creator: 'An' });
	await itemWith(owner, ['cat'], { text: 'monday mood', creator: 'An' });
	expect(await find(owner, 'monday #cat type:gif @an')).toEqual([hit]);
});

test('the 0007 migration fills item_facets the same way indexItem does', async () => {
	const owner = await user();
	const id = await itemWith(owner, ['Đồ ăn'], { creator: 'Đạt' });
	const before = await env.DB.prepare('SELECT item_id, tags, creator FROM item_facets ORDER BY item_id').all();
	const migration = env.TEST_MIGRATIONS.find((entry) => entry.name.startsWith('0007'))!;
	await env.DB.prepare('DELETE FROM item_facets').run();
	for (const query of migration.queries.filter((sql) => sql.trim().startsWith('INSERT'))) await env.DB.prepare(query).run();
	expect((await env.DB.prepare('SELECT item_id, tags, creator FROM item_facets ORDER BY item_id').all()).results).toEqual(before.results);
	expect(await find(owner, '#do_an @dat')).toEqual([id]);
});
