import { now } from '../db';
import type { Env } from '../env';
import { FakeVectors } from './fake';
import { aiMode } from './models';

export type VectorFilter = { ownerId: string } | { shared: true } | null;
/**
 * Vectorize holds one vector per item (id = item id) with metadata `owner_id` and `shared` ('1'/'0'),
 * both metadata-indexed. Metadata only narrows a query: D1 still checks every hit before it is shown.
 */
export interface VectorStore {
	upsert(id: string, values: number[], ownerId: string, shared: boolean): Promise<void>;
	remove(id: string): Promise<void>;
	query(values: number[], filter: VectorFilter, topK: number): Promise<string[]>;
	/** False when the vector does not exist (yet): Vectorize metadata cannot be patched, only re-upserted. */
	setShared(id: string, shared: boolean): Promise<boolean>;
	/** Stored vectors, for VECTOR_LIMIT. Vectorize counts asynchronously, so it may lag a few writes. */
	count(): Promise<number>;
}

const metadata = (ownerId: string, shared: boolean) => ({ owner_id: ownerId, shared: shared ? '1' : '0' });

export function vectorsFromEnv(env: Env): VectorStore {
	if (aiMode(env) === 'fake') return new FakeVectors(env.DB);
	const index = env.VECTORIZE;
	return {
		async upsert(id, values, ownerId, shared) {
			await index.upsert([{ id, values, metadata: metadata(ownerId, shared) }]);
		},
		async remove(id) {
			await index.deleteByIds([id]);
		},
		async query(values, filter, topK) {
			const where: Record<string, string> | undefined = filter === null ? undefined : 'ownerId' in filter ? { owner_id: filter.ownerId } : { shared: '1' };
			const { matches } = await index.query(values, { topK, filter: where, returnValues: false, returnMetadata: 'none' });
			return matches.map((match) => match.id);
		},
		async setShared(id, shared) {
			const [vector] = await index.getByIds([id]);
			if (!vector) return false;
			const ownerId = String(vector.metadata?.owner_id ?? '');
			await index.upsert([{ id, values: [...vector.values], metadata: metadata(ownerId, shared) }]);
			return true;
		},
		async count() {
			return (await index.describe()).vectorCount;
		}
	};
}

/** After `shared` changes in D1. A vector that is missing (or not yet visible) gets a document job to re-upsert it. */
export async function syncVectorShared(env: Env, itemId: string, shared: boolean): Promise<void> {
	if (aiMode(env) === 'off') return;
	try {
		if (await vectorsFromEnv(env).setShared(itemId, shared)) return;
	} catch (error) {
		console.error(`Vector shared flag for ${itemId} not updated:`, error instanceof Error ? error.message : error);
	}
	try {
		await env.DB.prepare(`
			INSERT INTO ai_jobs (id, kind, item_id, owner_id, created_at)
			SELECT ?, 'document', i.id, i.owner_id, ? FROM items i JOIN item_analysis a ON a.item_id = i.id
			WHERE i.id = ? AND a.embedding_model IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM ai_jobs WHERE item_id = i.id AND kind = 'document' AND state = 'pending')
		`).bind(crypto.randomUUID(), now(), itemId).run();
	} catch {
		// D1 still filters every search hit by its own shared flag; a stale vector only costs recall.
	}
}

/** After an item is deleted. A failure leaves an orphan vector that D1 never shows. */
export async function removeVector(env: Env, itemId: string): Promise<void> {
	if (aiMode(env) === 'off') return;
	try {
		await vectorsFromEnv(env).remove(itemId);
	} catch (error) {
		console.error(`Vector for ${itemId} not removed:`, error instanceof Error ? error.message : error);
	}
}
