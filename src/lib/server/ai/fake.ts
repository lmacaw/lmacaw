import type { D1Database } from '@cloudflare/workers-types';
import { foldText } from '../search';
import type { AiModels, Analysis } from './models';
import type { VectorFilter, VectorStore } from './vectors';

const size = 1024;

/** Deterministic stand-in for Workers AI (AI_MODE=fake): similar text gives similar vectors via character trigrams. */
export class FakeModels implements AiModels {
	readonly embeddingModel = 'fake';

	async describe(): Promise<Analysis> {
		return { description: 'fake description', extractedText: '', tags: ['meme', 'fake'] };
	}

	async embed(text: string): Promise<number[]> {
		const vector = new Array<number>(size).fill(0);
		const folded = ` ${foldText(text).normalize('NFD').replace(/\p{M}+/gu, '')} `;
		for (let index = 0; index + 3 <= folded.length; index++) {
			let hash = 2166136261;
			for (const char of folded.slice(index, index + 3)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
			vector[(hash >>> 0) % size] += 1;
		}
		const norm = Math.hypot(...vector) || 1;
		return vector.map((value) => value / norm);
	}
}

/** Stand-in for Vectorize on the dev_vectors table: cosine in JS, fine for development sizes. */
export class FakeVectors implements VectorStore {
	constructor(private db: D1Database) {}

	async upsert(id: string, values: number[], ownerId: string, shared: boolean) {
		await this.db.prepare(`INSERT INTO dev_vectors (id, owner_id, shared, vector) VALUES (?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET owner_id = excluded.owner_id, shared = excluded.shared, vector = excluded.vector`)
			.bind(id, ownerId, Number(shared), JSON.stringify(values)).run();
	}

	async remove(id: string) {
		await this.db.prepare('DELETE FROM dev_vectors WHERE id = ?').bind(id).run();
	}

	async query(values: number[], filter: VectorFilter, topK: number) {
		const where = filter === null ? '1 = 1' : 'ownerId' in filter ? 'owner_id = ?' : 'shared = 1';
		const params = filter && 'ownerId' in filter ? [filter.ownerId] : [];
		const { results } = await this.db.prepare(`SELECT id, vector FROM dev_vectors WHERE ${where}`).bind(...params)
			.all<{ id: string; vector: string }>();
		const score = (vector: number[]) => vector.reduce((sum, value, index) => sum + value * (values[index] ?? 0), 0);
		return results.map((row) => ({ id: row.id, score: score(JSON.parse(row.vector)) }))
			.sort((a, b) => b.score - a.score).slice(0, topK).map((row) => row.id);
	}

	async setShared(id: string, shared: boolean) {
		const row = await this.db.prepare('UPDATE dev_vectors SET shared = ? WHERE id = ? RETURNING id').bind(Number(shared), id).first();
		return row !== null;
	}

	async count() {
		const row = await this.db.prepare('SELECT count(*) AS n FROM dev_vectors').first<{ n: number }>();
		return row?.n ?? 0;
	}
}
