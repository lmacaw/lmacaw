import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { today } from '$lib/server/ai/budget';
import type { User } from '$lib/server/auth';
import type { Env } from '$lib/server/env';
import { listItems, updateItem } from '$lib/server/library';
import * as items from '../src/routes/api/v1/items/+server';
import { clearJobs, liveStubs } from './ai-fixtures';
import { createTestItem, listEvent, unsignedEnv, user } from './fixtures';

beforeEach(clearJobs);

const ids = (result: { items: { id: string }[] }) => result.items.map((item) => item.id);

/** An owner with two items: one the keyword index matches for "zebra", one only the vector search finds. */
async function library(owner: User, stubs: ReturnType<typeof liveStubs>) {
	const { item: keyword } = await createTestItem(owner, { initial: { description: 'zebra crossing', tags: [], extractedText: null } });
	const { item: semantic } = await createTestItem(owner, { initial: { description: 'striped horse', tags: [], extractedText: null } });
	for (const item of [keyword, semantic]) {
		await stubs.env.VECTORIZE.upsert([{ id: item.id, values: [1], metadata: { owner_id: owner.id, shared: '0' } }]);
	}
	return { keyword, semantic };
}

test('appends vector matches after keyword hits, once each', async () => {
	const owner = await user();
	const stubs = liveStubs();
	const { keyword, semantic } = await library(owner, stubs);
	const result = await listItems(stubs.env, owner, { query: 'zebra' });
	expect(ids(result)).toEqual([keyword.id, semantic.id]);
	expect(result.semanticAvailable).toBe(true);
	expect(stubs.calls.embed).toBe(1);
	const usage = await env.DB.prepare('SELECT neurons, vector_queries FROM ai_usage WHERE day = ?').bind(today()).first();
	expect(usage).toEqual({ neurons: 1, vector_queries: 1 });
});

test('the route reports semanticAvailable from the listing', async () => {
	const owner = await user();
	const stubs = liveStubs();
	const { semantic } = await library(owner, stubs);
	const response = await items.GET(listEvent(owner, '?q=zebra', stubs.env));
	const body = await response.json() as { items: { id: string }[]; semanticAvailable: boolean };
	expect(body.semanticAvailable).toBe(true);
	expect(ids(body)).toContain(semantic.id);
});

test('the shared scope never returns another user’s private item', async () => {
	const [owner, other] = [await user(), await user()];
	const { item: hidden } = await createTestItem(other);
	const { item: shared } = await createTestItem(other, { shared: true });
	// Vectorize metadata can lag behind D1; D1 still decides what the caller may see.
	const stubs = liveStubs({ queryIds: [hidden.id, shared.id] });
	const result = await listItems(stubs.env, owner, { scope: 'shared', query: 'nothing matches' });
	expect(ids(result)).toEqual([shared.id]);
	const anonymous = await listItems(stubs.env, null, { query: 'nothing matches' });
	expect(ids(anonymous)).toEqual([shared.id]);
});

test('the library scope never returns another user’s item', async () => {
	const [owner, other] = [await user(), await user()];
	const { item: theirs } = await createTestItem(other, { shared: true });
	const stubs = liveStubs({ queryIds: [theirs.id] });
	expect(ids(await listItems(stubs.env, owner, { query: 'zzz' }))).toEqual([]);
});

test('favorites filter vector matches too', async () => {
	const owner = await user();
	const stubs = liveStubs();
	const { semantic } = await library(owner, stubs);
	const { item: favorite } = await createTestItem(owner);
	await stubs.env.VECTORIZE.upsert([{ id: favorite.id, values: [1], metadata: { owner_id: owner.id, shared: '0' } }]);
	await updateItem(unsignedEnv, owner.id, favorite.id, { favorite: true });
	const result = await listItems(stubs.env, owner, { scope: 'favorites', query: 'qqq' });
	expect(ids(result)).toEqual([favorite.id]);
	expect(ids(result)).not.toContain(semantic.id);
});

test('with the neuron budget spent, search is keyword only', async () => {
	const owner = await user();
	const stubs = liveStubs();
	const { keyword } = await library(owner, stubs);
	await env.DB.prepare('INSERT INTO ai_usage (day, neurons) VALUES (?, 9000)').bind(today()).run();
	const result = await listItems(stubs.env, owner, { query: 'zebra' });
	expect(ids(result)).toEqual([keyword.id]);
	expect(result.semanticAvailable).toBe(false);
	expect(stubs.calls.embed).toBe(0);
});

test('with the vector query budget spent, search is keyword only', async () => {
	const owner = await user();
	const stubs = liveStubs();
	const { keyword } = await library(owner, stubs);
	const result = await listItems({ ...stubs.env, VECTOR_QUERIES_PER_DAY: '0' } as Env, owner, { query: 'zebra' });
	expect(ids(result)).toEqual([keyword.id]);
	expect(result.semanticAvailable).toBe(false);
});

test('a Vectorize or embedding error falls back to keyword results', async () => {
	const owner = await user();
	for (const options of [{ failQuery: true }, { failEmbed: true }]) {
		const stubs = liveStubs(options);
		const { keyword } = await library(owner, stubs);
		const result = await listItems(stubs.env, owner, { query: 'zebra' });
		expect(ids(result)).toContain(keyword.id);
		expect(result.semanticAvailable).toBe(false);
	}
});

test('later pages, empty queries and fake or off modes never embed', async () => {
	const owner = await user();
	const stubs = liveStubs();
	await library(owner, stubs);
	await listItems(stubs.env, owner, { query: 'zebra', page: 2 });
	await listItems(stubs.env, owner, { query: 'zebra', cursor: { createdAt: Date.now() + 1000, id: 'z' } });
	await listItems(stubs.env, owner, { query: '' });
	for (const AI_MODE of ['fake', 'off']) {
		const result = await listItems({ ...stubs.env, AI_MODE } as Env, owner, { query: 'zebra' });
		expect(result.semanticAvailable).toBe(false);
	}
	expect(stubs.calls.embed).toBe(0);
	expect(stubs.calls.query).toBe(0);
});

test('search operators filter vector matches too', async () => {
	const owner = await user();
	const stubs = liveStubs();
	await library(owner, stubs);
	// Neither test item is a GIF, so type:gif must drop the vector match as well as the keyword hit.
	const result = await listItems(stubs.env, owner, { query: 'zebra type:gif' });
	expect(ids(result)).toEqual([]);
	expect(result.semanticAvailable).toBe(true);
});
