import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../env';

/** Estimated neurons: one Llama 3.2 Vision analysis plus its embedding, and one bge-m3 embedding. */
export const imageNeurons = 35;
export const embeddingNeurons = 1;

export type Limits = { neurons: number; queries: number };

const number = (value: string | undefined, fallback: number) => {
	const parsed = value === undefined || value.trim() === '' ? NaN : Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

export function aiLimits(env: Pick<Env, 'AI_DAILY_NEURONS' | 'VECTOR_LIMIT' | 'VECTOR_QUERIES_PER_DAY'>) {
	return {
		neurons: number(env.AI_DAILY_NEURONS, 9000),
		queries: number(env.VECTOR_QUERIES_PER_DAY, 300),
		vectors: number(env.VECTOR_LIMIT, 4500)
	};
}

/** The UTC day that ai_usage counts against. */
export function today(at = Date.now()): string {
	return new Date(at).toISOString().slice(0, 10);
}

/** Neurons left today (0 when spent). */
export async function remainingNeurons(db: D1Database, limits: Limits): Promise<number> {
	const row = await db.prepare('SELECT neurons FROM ai_usage WHERE day = ?').bind(today()).first<{ neurons: number }>();
	return Math.max(0, limits.neurons - (row?.neurons ?? 0));
}

/** Adds the cost to today's usage in one statement, only if it stays within both limits. */
export async function charge(db: D1Database, cost: { neurons: number; queries?: number }, limits: Limits): Promise<boolean> {
	const queries = cost.queries ?? 0;
	if (cost.neurons > limits.neurons || queries > limits.queries) return false;
	const row = await db.prepare(`
		INSERT INTO ai_usage (day, neurons, vector_queries) VALUES (?1, ?2, ?3)
		ON CONFLICT(day) DO UPDATE SET neurons = neurons + excluded.neurons, vector_queries = vector_queries + excluded.vector_queries
		WHERE ai_usage.neurons + excluded.neurons <= ?4 AND ai_usage.vector_queries + excluded.vector_queries <= ?5
		RETURNING day
	`).bind(today(), cost.neurons, queries, limits.neurons, limits.queries).first();
	return row !== null;
}
