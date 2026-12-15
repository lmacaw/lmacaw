import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { processJobs } from '$lib/server/ai/analyse';
import { charge, today } from '$lib/server/ai/budget';
import { claimJobs, failJob, releaseJob } from '$lib/server/ai/jobs';
import type { AiModels } from '$lib/server/ai/models';
import { updateItem } from '$lib/server/library';
import { analysisOf, clearJobs, jobOf } from './ai-fixtures';
import { createTestItem, unsignedEnv, user } from './fixtures';

beforeEach(clearJobs);

const failingModels: AiModels = {
	describe: async () => { throw new Error('model down'); },
	embed: async () => { throw new Error('model down'); }
};

test('today is the UTC day', () => {
	expect(today(Date.UTC(2026, 0, 2, 23, 59))).toBe('2026-01-02');
});

test('creating an item queues one image job', async () => {
	const { item } = await createTestItem(await user());
	const { results } = await env.DB.prepare('SELECT kind, state FROM ai_jobs WHERE item_id = ?').bind(item.id).all();
	expect(results).toEqual([{ kind: 'image', state: 'pending' }]);
});

test('claims document jobs before image jobs, and a leased job only after its lease expires', async () => {
	const owner = await user();
	const { item: first } = await createTestItem(owner);
	const { item: second } = await createTestItem(owner);
	await updateItem(unsignedEnv, owner.id, first.id, { description: 'edited' });

	const claimed = await claimJobs(env.DB, 2);
	expect(claimed.map((job) => [job.itemId, job.kind])).toEqual([[first.id, 'document'], [first.id, 'image']]);
	expect(await claimJobs(env.DB, 5)).toMatchObject([{ itemId: second.id, kind: 'image' }]);
	expect(await claimJobs(env.DB, 5)).toEqual([]);

	await env.DB.prepare("UPDATE ai_jobs SET lease_until = 0 WHERE item_id = ? AND kind = 'document'").bind(first.id).run();
	expect(await claimJobs(env.DB, 5)).toMatchObject([{ itemId: first.id, kind: 'document', attempts: 2 }]);
});

test('claims no image jobs when only documents are allowed', async () => {
	await createTestItem(await user());
	expect(await claimJobs(env.DB, 5, { images: false })).toEqual([]);
});

test('a failed job goes back to pending until its fifth attempt, then fails', async () => {
	const { item } = await createTestItem(await user());
	for (let attempt = 1; attempt <= 5; attempt++) {
		const [job] = await claimJobs(env.DB, 1);
		expect(job.attempts).toBe(attempt);
		await failJob(env.DB, job);
	}
	expect(await jobOf(item.id)).toMatchObject({ state: 'failed', attempts: 5, lease_token: null });
	expect(await claimJobs(env.DB, 1)).toEqual([]);
});

test('an expired lease at the last attempt fails instead of running again', async () => {
	const { item } = await createTestItem(await user());
	await env.DB.prepare("UPDATE ai_jobs SET state = 'leased', lease_until = 0, attempts = 5 WHERE item_id = ?").bind(item.id).run();
	expect(await claimJobs(env.DB, 1)).toEqual([]);
	expect(await jobOf(item.id)).toMatchObject({ state: 'failed' });
});

test('a released job is pending again without using an attempt', async () => {
	const { item } = await createTestItem(await user());
	const [job] = await claimJobs(env.DB, 1);
	await releaseJob(env.DB, job);
	expect(await jobOf(item.id)).toMatchObject({ state: 'pending', attempts: 0, lease_token: null });
});

test('charge refuses past the limit and counts nothing it refused', async () => {
	const limits = { neurons: 100, queries: 2 };
	expect(await charge(env.DB, { neurons: 60 }, limits)).toBe(true);
	expect(await charge(env.DB, { neurons: 60 }, limits)).toBe(false);
	expect(await charge(env.DB, { neurons: 1, queries: 1 }, limits)).toBe(true);
	expect(await charge(env.DB, { neurons: 1, queries: 1 }, limits)).toBe(true);
	expect(await charge(env.DB, { neurons: 1, queries: 1 }, limits)).toBe(false);
	expect(await charge(env.DB, { neurons: 1 }, { neurons: 0, queries: 0 })).toBe(false);
	const usage = await env.DB.prepare('SELECT neurons, vector_queries FROM ai_usage WHERE day = ?').bind(today()).first();
	expect(usage).toEqual({ neurons: 62, vector_queries: 2 });
});

test('with the neuron budget spent, jobs stay pending with their attempts unchanged', async () => {
	const { item } = await createTestItem(await user());
	await env.DB.prepare('INSERT INTO ai_usage (day, neurons) VALUES (?, 9000)').bind(today()).run();
	await processJobs(unsignedEnv);
	expect(await jobOf(item.id)).toMatchObject({ state: 'pending', attempts: 0 });
	expect(await analysisOf(item.id)).toBeNull();
});

test('a budget that runs out mid-batch releases the rest of the batch', async () => {
	const owner = await user();
	const { item: first } = await createTestItem(owner);
	const { item: second } = await createTestItem(owner);
	await processJobs({ ...unsignedEnv, AI_DAILY_NEURONS: '40' });
	expect(await jobOf(first.id)).toMatchObject({ state: 'complete' });
	expect(await jobOf(second.id)).toMatchObject({ state: 'pending', attempts: 0 });
});

test('runs a queued image job with the fakes and records the estimated neurons', async () => {
	const { item } = await createTestItem(await user());
	await processJobs(unsignedEnv);
	expect(await jobOf(item.id)).toMatchObject({ state: 'complete', lease_token: null });
	const usage = await env.DB.prepare('SELECT neurons FROM ai_usage WHERE day = ?').bind(today()).first<{ neurons: number }>();
	expect(usage!.neurons).toBeGreaterThanOrEqual(35);
});

test('a model error retries the job on the next run', async () => {
	const { item } = await createTestItem(await user());
	await processJobs(unsignedEnv, { models: failingModels });
	expect(await jobOf(item.id)).toMatchObject({ state: 'pending', attempts: 1, lease_token: null });
	await processJobs(unsignedEnv);
	expect(await jobOf(item.id)).toMatchObject({ state: 'complete' });
});

test('AI_MODE=off leaves jobs alone', async () => {
	const { item } = await createTestItem(await user());
	await processJobs({ ...unsignedEnv, AI_MODE: 'off' });
	expect(await jobOf(item.id)).toMatchObject({ state: 'pending', attempts: 0 });
});

test('an image job whose media is gone fails at once', async () => {
	const { item } = await createTestItem(await user());
	await env.MEDIA.delete(item.thumbnailKey!);
	await processJobs(unsignedEnv);
	expect(await jobOf(item.id)).toMatchObject({ state: 'failed' });
});
