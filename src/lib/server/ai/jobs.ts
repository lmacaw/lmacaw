import type { D1Database } from '@cloudflare/workers-types';
import { now } from '../db';

// AI jobs (ai_jobs) are queued in code: image on insert (enqueueImageStatement), document on edit (updateItem).
// The per-minute cron claims a few with a lease token, like backup.ts, and settles each only while the token is ours.
export const maxAttempts = 5;
const leaseMs = 5 * 60_000;

export type Job = { id: string; kind: 'image' | 'document'; itemId: string; ownerId: string; attempts: number; leaseToken: string };
type Row = { id: string; kind: Job['kind']; item_id: string; owner_id: string; attempts: number; created_at: number; seq: number };

/**
 * Leases up to `limit` jobs: documents (cheap re-embeds after edits) first, then expired leases, then images.
 * Each branch reads one index range (migration 0006), so a long image backlog costs a few rows per claim.
 */
export async function claimJobs(db: D1Database, limit: number, { images = true } = {}): Promise<Job[]> {
	const token = crypto.randomUUID();
	const at = now();
	const [, claimed] = await db.batch<Row>([
		db.prepare(`UPDATE ai_jobs SET state = 'failed', lease_token = NULL, lease_until = NULL
			WHERE state = 'leased' AND lease_until <= ? AND attempts >= ?`).bind(at, maxAttempts),
		db.prepare(`
			UPDATE ai_jobs SET state = 'leased', lease_token = ?1, lease_until = ?2, attempts = attempts + 1
			WHERE id IN (
				SELECT id FROM (
					SELECT id, 0 AS rank, created_at, seq FROM (SELECT id, created_at, rowid AS seq FROM ai_jobs
						WHERE state = 'pending' AND kind = 'document' ORDER BY created_at, rowid LIMIT ?4)
					UNION ALL
					SELECT id, 1, created_at, seq FROM (SELECT id, created_at, rowid AS seq FROM ai_jobs
						WHERE state = 'leased' AND lease_until <= ?3 AND (?5 OR kind = 'document') ORDER BY created_at, rowid LIMIT ?4)
					UNION ALL
					SELECT id, 2, created_at, seq FROM (SELECT id, created_at, rowid AS seq FROM ai_jobs
						WHERE ?5 AND state = 'pending' AND kind = 'image' ORDER BY created_at, rowid LIMIT ?4)
				) ORDER BY rank, created_at, seq LIMIT ?4
			)
			RETURNING id, kind, item_id, owner_id, attempts, created_at, rowid AS seq
		`).bind(token, at + leaseMs, at, limit, Number(images))
	]);
	return claimed.results
		.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'document' ? -1 : 1) || a.created_at - b.created_at || a.seq - b.seq)
		.map((row) => ({ id: row.id, kind: row.kind, itemId: row.item_id, ownerId: row.owner_id, attempts: row.attempts, leaseToken: token }));
}

const settle = (db: D1Database, job: Job, set: string) =>
	db.prepare(`UPDATE ai_jobs SET ${set}, lease_token = NULL, lease_until = NULL WHERE id = ? AND lease_token = ?`)
		.bind(job.id, job.leaseToken);

export function completeStatement(db: D1Database, job: Job) {
	return settle(db, job, "state = 'complete'");
}

/** Back to pending without using an attempt: the budget ran out before the job started. */
export async function releaseJob(db: D1Database, job: Job): Promise<void> {
	await settle(db, job, "state = 'pending', attempts = attempts - 1").run();
}

/** Pending again for another attempt, or failed at the last one (or at once when retrying cannot help). */
export async function failJob(db: D1Database, job: Job, permanent = false): Promise<void> {
	await settle(db, job, `state = CASE WHEN ${Number(permanent)} OR attempts >= ${maxAttempts} THEN 'failed' ELSE 'pending' END`).run();
}

/** Queues a document job for the item unless one is already waiting. */
export function requeueDocumentStatement(db: D1Database, itemId: string) {
	return db.prepare(`
		INSERT INTO ai_jobs (id, kind, item_id, owner_id, created_at)
		SELECT ?, 'document', id, owner_id, ? FROM items
		WHERE id = ? AND NOT EXISTS (SELECT 1 FROM ai_jobs WHERE item_id = items.id AND kind = 'document' AND state = 'pending')
	`).bind(crypto.randomUUID(), now(), itemId);
}
