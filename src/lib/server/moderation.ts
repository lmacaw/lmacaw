import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { syncVectorShared } from './ai/vectors';
import { many, now, one } from './db';
import { cleanMediaKey } from './library';
import type { Env } from './env';
import { mediaSigner } from './media-url';
import { indexItem } from './search';
import { copyObject, newKey } from './storage';

export const reportReasons = ['copyright', 'offensive', 'personal_info', 'spam', 'other'] as const;
export type ReportReason = typeof reportReasons[number];
export const isReportReason = (value: unknown): value is ReportReason => reportReasons.includes(value as ReportReason);

export type ReportedItem = {
	id: string; content_type: string; width: number; height: number; description: string; tags: string[];
	thumbnail_url: string;
};
export type ReportGroup = { item: ReportedItem; reasons: { reason: ReportReason; count: number }[]; total: number; lastAt: number };

/** A moderator's note on a hide or reject: required, trimmed, at most 200 characters. */
export function reviewNote(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const note = value.trim();
	return note && note.length <= 200 ? note : null;
}

/**
 * One audit row. With `guard`, the row is written only when that SQL condition holds, so it can sit in
 * the same batch as the change it records and appear only if the change happened.
 */
export function auditStatement(
	db: D1Database, actorId: string, action: string,
	{ itemId = null, targetUserId = null, detail = null, guard = '1', guardParams = [] }:
		{ itemId?: string | null; targetUserId?: string | null; detail?: unknown; guard?: string; guardParams?: unknown[] } = {}
): D1PreparedStatement {
	return db.prepare(`
		INSERT INTO audit_log (id, actor_id, action, item_id, target_user_id, detail, created_at)
		SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
	`).bind(crypto.randomUUID(), actorId, action, itemId, targetUserId, detail === null ? null : JSON.stringify(detail), now(), ...guardParams);
}

/** Counts a visitor's report. False when the item is not public, so nothing is written for it. */
export async function reportItem(db: D1Database, itemId: string, reason: ReportReason): Promise<boolean> {
	const timestamp = now();
	const result = await db.prepare(`
		INSERT INTO reports (item_id, reason, first_at, last_at)
		SELECT id, ?, ?, ? FROM items WHERE id = ? AND shared = 1
		ON CONFLICT(item_id, reason) DO UPDATE SET count = count + 1, last_at = excluded.last_at,
			resolved_at = NULL, resolved_by = NULL, resolution = NULL
	`).bind(reason, timestamp, timestamp, itemId).run();
	return result.meta.changes > 0;
}

type ReportRow = {
	item_id: string; reason: ReportReason; count: number; last_at: number; content_type: string; width: number; height: number;
	description: string; tags: string; storage_key: string; thumbnail_key: string | null;
};

/** Open reports grouped by item, most reported first. */
export async function listReports(env: Env, limit = 50): Promise<ReportGroup[]> {
	const rows = await many<ReportRow>(env.DB, `
		SELECT r.item_id, r.reason, r.count, r.last_at, i.content_type, i.width, i.height, i.description, i.tags,
			i.storage_key, i.thumbnail_key
		FROM reports r JOIN items i ON i.id = r.item_id
		WHERE r.resolved_at IS NULL
	`);
	const sign = mediaSigner(env);
	const groups = new Map<string, ReportGroup & { row: ReportRow }>();
	for (const row of rows) {
		const group = groups.get(row.item_id) ?? { row, item: null!, reasons: [], total: 0, lastAt: 0 };
		group.reasons.push({ reason: row.reason, count: row.count });
		group.total += row.count;
		group.lastAt = Math.max(group.lastAt, row.last_at);
		groups.set(row.item_id, group);
	}
	const sorted = [...groups.values()].sort((a, b) => b.total - a.total || b.lastAt - a.lastAt).slice(0, limit);
	return Promise.all(sorted.map(async ({ row, reasons, total, lastAt }) => ({
		item: {
			id: row.item_id, content_type: row.content_type, width: row.width, height: row.height,
			description: row.description, tags: JSON.parse(row.tags),
			thumbnail_url: sign
				? await (row.thumbnail_key ? sign(row.thumbnail_key) : sign(row.storage_key, row.content_type))
				: `/api/v1/items/${row.item_id}/media?size=thumbnail`
		},
		reasons: reasons.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
		total,
		lastAt
	})));
}

/** Resolves an item's open reports as dismissed. False when it had none. */
export async function dismissReports(db: D1Database, actorId: string, itemId: string): Promise<boolean> {
	const open = 'EXISTS (SELECT 1 FROM reports WHERE item_id = ? AND resolved_at IS NULL)';
	const [, resolved] = await db.batch([
		auditStatement(db, actorId, 'report_dismiss', { itemId, guard: open, guardParams: [itemId] }),
		db.prepare(`
			UPDATE reports SET resolved_at = ?, resolved_by = ?, resolution = 'dismissed'
			WHERE item_id = ? AND resolved_at IS NULL RETURNING item_id
		`).bind(now(), actorId, itemId)
	]);
	return resolved.results.length > 0;
}

export type HideResult = 'hidden' | 'conflict' | 'missing';

/**
 * Takes a public item off the public site at once: it stays in its owner's library, unshared, and a
 * moderator can share it again. Signed R2 links live for up to two hours, so the media moves to new
 * keys and the old ones go to media_deletions, which the cron empties.
 */
export async function hideItem(env: Env, actorId: string, itemId: string, note: string, from: 'review' | 'report'): Promise<HideResult> {
	const db = env.DB;
	const row = await one<{ storage_key: string; thumbnail_key: string | null; shared: number }>(db,
		'SELECT storage_key, thumbnail_key, shared FROM items WHERE id = ?', itemId);
	if (!row) return 'missing';
	if (!row.shared) return 'conflict';

	const key = newKey();
	const thumbnailKey = row.thumbnail_key ? newKey() : null;
	const fresh = [key, thumbnailKey].filter((value) => value !== null);
	const queue = (keys: string[]) => db.batch(keys.map((value) => db.prepare(
		'INSERT INTO media_deletions (storage_key, created_at) VALUES (?, ?) ON CONFLICT(storage_key) DO NOTHING'
	).bind(value, now())));
	try {
		await copyObject(env.MEDIA, row.storage_key, key);
		if (thumbnailKey) await copyObject(env.MEDIA, row.thumbnail_key!, thumbnailKey);
	} catch (error) {
		await queue(fresh).catch(() => {});
		throw error;
	}

	// Every statement after the UPDATE checks that the item now holds our new key, i.e. that this hide won.
	const won = 'EXISTS (SELECT 1 FROM items WHERE id = ? AND storage_key = ?)';
	const timestamp = now();
	const [updated] = await db.batch([
		db.prepare(`
			UPDATE items SET storage_key = ?, thumbnail_key = ?, shared = 0, hidden_at = ?
			WHERE id = ? AND shared = 1 AND storage_key = ? RETURNING id
		`).bind(key, thumbnailKey, timestamp, itemId, row.storage_key),
		...[row.storage_key, row.thumbnail_key].filter((value) => value !== null).map((old) => db.prepare(`
			INSERT INTO media_deletions (storage_key, created_at) SELECT ?, ? WHERE ${won}
			ON CONFLICT(storage_key) DO NOTHING
		`).bind(old, timestamp, itemId, key)),
		db.prepare(`
			UPDATE reports SET resolved_at = ?, resolved_by = ?, resolution = 'hidden'
			WHERE item_id = ? AND resolved_at IS NULL AND ${won}
		`).bind(timestamp, actorId, itemId, itemId, key),
		auditStatement(db, actorId, from === 'report' ? 'report_hide' : 'hide', {
			itemId, detail: { note }, guard: won, guardParams: [itemId, key]
		}),
		...indexItem(db, itemId)
	]);
	if (updated.results.length) {
		// The item no longer references the old keys: delete now, so cached links die at once. The queue rows are the retry.
		await Promise.all([row.storage_key, row.thumbnail_key].filter((old) => old !== null).map((old) => cleanMediaKey(db, env.MEDIA, old)));
		// D1 already keeps a hidden item out of every listing; this keeps the vector's metadata in step.
		await syncVectorShared(env, itemId, false);
		return 'hidden';
	}
	await queue(fresh);
	return await one(db, 'SELECT 1 AS x FROM items WHERE id = ?', itemId) ? 'conflict' : 'missing';
}

export type AuditEntry = {
	id: string; action: string; actor_email: string; item_id: string | null; target_user_id: string | null;
	detail: unknown; created_at: number;
};

/** The moderation log, newest first. `cursor` is the (created_at, id) of the last entry already shown. */
export async function listAudit(db: D1Database, cursor: { createdAt: number; id: string } | null, limit = 50):
	Promise<{ entries: AuditEntry[]; nextCursor: string | null }> {
	const rows = await many<AuditEntry & { detail: string | null }>(db, `
		SELECT a.id, a.action, u.email AS actor_email, a.item_id, a.target_user_id, a.detail, a.created_at
		FROM audit_log a JOIN users u ON u.id = a.actor_id
		WHERE ? IS NULL OR (a.created_at, a.id) < (?, ?)
		ORDER BY a.created_at DESC, a.id DESC LIMIT ?
	`, cursor?.createdAt ?? null, cursor?.createdAt ?? 0, cursor?.id ?? '', limit + 1);
	const entries = rows.slice(0, limit).map((row) => ({ ...row, detail: row.detail === null ? null : JSON.parse(row.detail) }));
	const last = entries.at(-1);
	return { entries, nextCursor: rows.length > limit && last ? `${last.created_at}_${last.id}` : null };
}
