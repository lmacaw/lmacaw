import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { documentText, processJobs } from '$lib/server/ai/analyse';
import { FakeModels } from '$lib/server/ai/fake';
import { EMBEDDING_MODEL, liveModels, VISION_MODEL } from '$lib/server/ai/models';
import { deleteItem, getItemDto, listItems, updateItem } from '$lib/server/library';
import { analysisOf, clearJobs, devVector, jobOf, liveStubs } from './ai-fixtures';
import { createTestItem, unsignedEnv, user } from './fixtures';

beforeEach(clearJobs);

/** Fake models that record what they embedded, and can run a callback just before an embedding returns. */
class SpyModels extends FakeModels {
	embedded: string[] = [];
	constructor(private beforeReturn?: () => Promise<void>) { super(); }
	override async embed(text: string) {
		this.embedded.push(text);
		await this.beforeReturn?.();
		return super.embed(text);
	}
}

test('an image job fills the analysis, the keyword index and a vector for the owner', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await processJobs(unsignedEnv);

	expect(await analysisOf(item.id)).toMatchObject({ description: 'fake description', embedding_model: 'fake', embedded_revision: 0 });
	expect(JSON.parse((await analysisOf(item.id))!.suggested_tags)).toEqual(['meme', 'fake']);
	expect(await devVector(item.id)).toMatchObject({ owner_id: owner.id, shared: 0 });
	const dto = await getItemDto(unsignedEnv, owner.id, item.id);
	expect(dto).toMatchObject({ description: '', ai_description: 'fake description', ai_state: 'complete' });
	const { items } = await listItems(unsignedEnv, owner, { query: 'fake description' });
	expect(items.map((row) => row.id)).toContain(item.id);
});

test('never overwrites owner fields, and the document text prefers them', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await updateItem(unsignedEnv, owner.id, item.id, { description: 'owner words', tags: ['mine'], extractedText: 'owner text' });
	const models = new SpyModels();
	await processJobs(unsignedEnv, { models, limit: 5 });

	const row = await env.DB.prepare('SELECT description, tags, ocr_override FROM items WHERE id = ?').bind(item.id).first();
	expect(row).toEqual({ description: 'owner words', tags: '["mine"]', ocr_override: 'owner text' });
	expect(models.embedded.length).toBeGreaterThan(0);
	for (const text of models.embedded) {
		expect(text).toContain('owner words');
		expect(text).toContain('mine');
		expect(text).toContain('owner text');
		expect(text).not.toContain('fake description');
	}
});

test('documentText merges owner fields over AI fields and caps the length', () => {
	const text = documentText({
		description: '', tags: '[]', ocr_override: null, source_metadata: '{"title":"Title","creator":"An"}',
		ai_description: 'ai words', suggested_tags: '["x","y"]', extracted_text: 'z'.repeat(9000)
	});
	expect(text.startsWith('ai words\nx y\n')).toBe(true);
	expect(text.length).toBe(8000);
});

test('an edit while a document job embeds is not recorded, and a document job stays queued', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await processJobs(unsignedEnv);
	await updateItem(unsignedEnv, owner.id, item.id, { description: 'first edit' });
	const before = (await analysisOf(item.id))!.embedded_revision;

	const models = new SpyModels(async () => {
		await updateItem(unsignedEnv, owner.id, item.id, { description: 'second edit' });
	});
	await processJobs(unsignedEnv, { models, limit: 1 });

	expect((await analysisOf(item.id))!.embedded_revision).toBe(before);
	expect(await jobOf(item.id, 'document')).toMatchObject({ state: 'pending' });
	await processJobs(unsignedEnv);
	expect((await analysisOf(item.id))!.embedded_revision).toBe(2);
});

test('sharing an item while its image job waits stores the vector as shared', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await updateItem(unsignedEnv, owner.id, item.id, { shared: true });
	await processJobs(unsignedEnv);
	expect(await devVector(item.id)).toMatchObject({ shared: 1 });
});

test('sharing after the job ran updates the vector flag', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await processJobs(unsignedEnv);
	await updateItem(unsignedEnv, owner.id, item.id, { shared: true });
	expect(await devVector(item.id)).toMatchObject({ shared: 1 });
	await updateItem(unsignedEnv, owner.id, item.id, { shared: false });
	expect(await devVector(item.id)).toMatchObject({ shared: 0 });
});

test('sharing an item whose vector is missing queues a document job to restore it', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await processJobs(unsignedEnv);
	await env.DB.prepare('DELETE FROM dev_vectors WHERE id = ?').bind(item.id).run();
	await updateItem(unsignedEnv, owner.id, item.id, { shared: true });
	expect(await jobOf(item.id, 'document')).toMatchObject({ state: 'pending' });
	await processJobs(unsignedEnv);
	expect(await devVector(item.id)).toMatchObject({ shared: 1 });
});

test('at VECTOR_LIMIT the next item gets its analysis but no vector', async () => {
	await env.DB.prepare('DELETE FROM dev_vectors').run();
	const owner = await user();
	const { item: first } = await createTestItem(owner);
	const { item: second } = await createTestItem(owner);
	await processJobs({ ...unsignedEnv, VECTOR_LIMIT: '1' });

	expect(await devVector(first.id)).not.toBeNull();
	expect(await devVector(second.id)).toBeNull();
	expect(await analysisOf(second.id)).toMatchObject({ description: 'fake description', embedding_model: null });
});

test('deleting an item removes its vector', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	await processJobs(unsignedEnv);
	await deleteItem(unsignedEnv, owner.id, item.id);
	expect(await devVector(item.id)).toBeNull();
});

test('an item deleted while its job runs leaves no vector behind', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner);
	const models = new SpyModels(async () => { await deleteItem(unsignedEnv, owner.id, item.id); });
	await processJobs(unsignedEnv, { models });
	expect(await devVector(item.id)).toBeNull();
});

test('the live adapters send the thumbnail as a data URI and store Vectorize metadata', async () => {
	const owner = await user();
	const { item } = await createTestItem(owner, { shared: true });
	const reply = JSON.stringify({ description: 'Mèo', text: 'đồ ăn', tags: ['Cat', ' ', 'cat', 'x'.repeat(80), 7] });
	const stubs = liveStubs({ describe: `Sure! \`\`\`json\n${reply}\n\`\`\`` });
	await processJobs(stubs.env);

	const vision = stubs.calls.inputs.find((call) => (call as { model: string }).model === VISION_MODEL) as
		{ input: { messages: { content: { type: string; image_url?: { url: string } }[] }[]; max_tokens: number } };
	const image = vision.input.messages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
		.find((part) => part.type === 'image_url');
	expect(image!.image_url!.url).toMatch(/^data:image\/webp;base64,UklGR/);
	expect(await analysisOf(item.id)).toMatchObject({ description: 'Mèo', extracted_text: 'đồ ăn', embedding_model: EMBEDDING_MODEL });
	expect(JSON.parse((await analysisOf(item.id))!.suggested_tags)).toEqual(['cat']);
	expect(stubs.vectors.get(item.id)).toMatchObject({ metadata: { owner_id: owner.id, shared: '1' } });
	expect(stubs.vectors.get(item.id)!.values).toHaveLength(1024);
});

test('the live describe falls back to the plain response when there is no JSON', async () => {
	const stubs = liveStubs({ describe: 'A cat on a sofa.' });
	const models = liveModels(stubs.env);
	expect(await models.describe(new Uint8Array([1, 2, 3]), 'image/jpeg'))
		.toEqual({ description: 'A cat on a sofa.', extractedText: '', tags: [] });
});
