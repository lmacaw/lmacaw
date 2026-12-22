import type { Env } from '../env';
import { aiLimits, charge, embeddingNeurons } from './budget';
import { aiMode, liveModels } from './models';
import { vectorsFromEnv, type VectorFilter } from './vectors';

const topK = 50;

/**
 * Item ids whose vectors are nearest the query, best first, or null when semantic search is unavailable:
 * AI off or fake, today's neuron or vector-query budget spent, or any Workers AI / Vectorize error.
 * The ids are only candidates; the caller loads them through its own D1 scope filters.
 */
export async function semanticIds(env: Env, filter: VectorFilter, query: string): Promise<string[] | null> {
	if (aiMode(env) !== 'live' || !query.trim()) return null;
	try {
		if (!await charge(env.DB, { neurons: embeddingNeurons, queries: 1 }, aiLimits(env))) return null;
		const values = await liveModels(env).embed(query);
		return await vectorsFromEnv(env).query(values, filter, topK);
	} catch (error) {
		console.error('Semantic search unavailable:', error instanceof Error ? error.message : error);
		return null;
	}
}
