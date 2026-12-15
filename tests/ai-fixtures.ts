import { env } from 'cloudflare:test';
import type { Env } from '$lib/server/env';
import { FakeModels } from '$lib/server/ai/fake';
import { unsignedEnv } from './fixtures';

type Stored = { id: string; values: number[]; metadata: Record<string, string> };

/** In-memory stand-ins for the AI and VECTORIZE bindings, so the live adapters run without the network. */
export function liveStubs(options: { describe?: string; failEmbed?: boolean; failQuery?: boolean; queryIds?: string[] } = {}) {
	const fake = new FakeModels();
	const vectors = new Map<string, Stored>();
	const calls = { describe: 0, embed: 0, query: 0, inputs: [] as unknown[] };
	const AI = {
		run: async (model: string, input: { text?: string[]; messages?: unknown }) => {
			calls.inputs.push({ model, input });
			if (model.includes('bge-m3')) {
				calls.embed++;
				if (options.failEmbed) throw new Error('embed failed');
				return { shape: [1, 1024], data: [await fake.embed(input.text![0])] };
			}
			calls.describe++;
			return { response: options.describe ?? '{"description":"a cat","text":"","tags":["cat"]}' };
		}
	};
	const VECTORIZE = {
		describe: async () => ({ vectorCount: vectors.size }),
		upsert: async (rows: Stored[]) => { for (const row of rows) vectors.set(row.id, row); return { mutationId: 'm' }; },
		deleteByIds: async (ids: string[]) => { for (const id of ids) vectors.delete(id); return { mutationId: 'm' }; },
		getByIds: async (ids: string[]) => ids.flatMap((id) => vectors.get(id) ?? []),
		query: async (_values: number[], { filter }: { filter?: Record<string, string> } = {}) => {
			calls.query++;
			if (options.failQuery) throw new Error('vectorize down');
			const ids = options.queryIds ?? [...vectors.values()]
				.filter((row) => Object.entries(filter ?? {}).every(([key, value]) => row.metadata[key] === value))
				.map((row) => row.id);
			return { count: ids.length, matches: ids.map((id, index) => ({ id, score: 1 - index / 100 })) };
		}
	};
	const live = { ...unsignedEnv, AI_MODE: 'live', AI, VECTORIZE } as unknown as Env;
	return { env: live, vectors, calls };
}

export async function clearJobs() {
	await env.DB.batch([env.DB.prepare('DELETE FROM ai_jobs'), env.DB.prepare('DELETE FROM ai_usage')]);
}

export const jobOf = (itemId: string, kind = 'image') =>
	env.DB.prepare('SELECT * FROM ai_jobs WHERE item_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1')
		.bind(itemId, kind).first<{ id: string; state: string; attempts: number; lease_token: string | null; lease_until: number | null }>();

export const analysisOf = (itemId: string) =>
	env.DB.prepare('SELECT * FROM item_analysis WHERE item_id = ?').bind(itemId)
		.first<{ description: string; extracted_text: string; suggested_tags: string; embedding_model: string | null; embedded_revision: number | null }>();

export const devVector = (itemId: string) =>
	env.DB.prepare('SELECT * FROM dev_vectors WHERE id = ?').bind(itemId).first<{ owner_id: string; shared: number }>();
