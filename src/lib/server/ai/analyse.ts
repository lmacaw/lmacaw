import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../env';
import { sniffImageType } from '../media-validation';
import { indexItem } from '../search';
import { aiLimits, charge, embeddingNeurons, imageNeurons, remainingNeurons } from './budget';
import { claimJobs, completeStatement, failJob, releaseJob, requeueDocumentStatement, type Job } from './jobs';
import { aiMode, modelsFromEnv, type AiModels } from './models';
import { vectorsFromEnv, type VectorStore } from './vectors';

// Two jobs a minute is ~2,900 a day, far above the ~250 images the neuron budget allows, and keeps
// one cron run to about 20 D1 queries next to the media cleanup and backup tasks (Workers Free: 50).
const batchSize = 2;
const originalFallbackLimit = 1024 * 1024;

/** Retrying cannot help: the item has no image the model can read. */
class UnusableImageError extends Error {}

type DocumentFields = {
	description: string; tags: string; ocr_override: string | null; source_metadata: string | null;
	ai_description: string | null; suggested_tags: string | null; extracted_text: string | null;
};
type JobItem = DocumentFields & {
	id: string; owner_id: string; thumbnail_key: string | null; storage_key: string; content_type: string;
	shared: number; revision: number; embedding_model: string | null;
};

/** The text that is embedded: owner fields win over AI fields, as in the keyword index (indexItem). */
export function documentText(row: DocumentFields): string {
	const tags: string[] = JSON.parse(row.tags);
	const source = row.source_metadata ? JSON.parse(row.source_metadata) as { title?: string; creator?: string } : null;
	return [
		row.description || row.ai_description || '',
		(tags.length ? tags : JSON.parse(row.suggested_tags ?? '[]') as string[]).join(' '),
		row.ocr_override ?? row.extracted_text ?? '',
		source?.title ?? '',
		source?.creator ?? ''
	].join('\n').trim().slice(0, 8000);
}

const readItem = (db: D1Database, id: string) => db.prepare(`
	SELECT i.id, i.owner_id, i.thumbnail_key, i.storage_key, i.content_type, i.shared, i.revision,
		i.description, i.tags, i.ocr_override, i.source_metadata,
		a.description AS ai_description, a.suggested_tags, a.extracted_text, a.embedding_model
	FROM items i LEFT JOIN item_analysis a ON a.item_id = i.id WHERE i.id = ?
`).bind(id).first<JobItem>();

/**
 * Embeds `text`, upserts the vector with the item's shared flag, and records the embedding only if the
 * item's revision is still the one the text came from. Then it checks for races with the owner:
 * a deleted item loses the vector, a shared toggle re-upserts it, a newer edit gets a document job.
 */
async function embedAndRecord(env: Env, job: Job, item: JobItem, text: string, models: AiModels, vectors: VectorStore, vectorLimit: number) {
	const db = env.DB;
	const embed = text !== '' && (item.embedding_model !== null || await vectors.count() < vectorLimit);
	if (!embed) {
		await completeStatement(db, job).run();
		return;
	}
	const values = await models.embed(text);
	await vectors.upsert(item.id, values, item.owner_id, Boolean(item.shared));
	const [recorded, , current] = await db.batch<{ item_id?: string; shared?: number }>([
		db.prepare(`
			INSERT INTO item_analysis (item_id, embedding_model, embedded_revision, updated_at)
			SELECT id, ?, revision, ? FROM items WHERE id = ? AND revision = ?
			ON CONFLICT(item_id) DO UPDATE SET embedding_model = excluded.embedding_model, embedded_revision = excluded.embedded_revision
			RETURNING item_id
		`).bind(models.embeddingModel ?? 'unknown', Date.now(), item.id, item.revision),
		completeStatement(db, job),
		db.prepare('SELECT shared FROM items WHERE id = ?').bind(item.id)
	]);
	const now = current.results[0];
	if (!now) {
		await vectors.remove(item.id);
		return;
	}
	if (Boolean(now.shared) !== Boolean(item.shared)) await vectors.upsert(item.id, values, item.owner_id, Boolean(now.shared));
	if (!recorded.results.length) await requeueDocumentStatement(db, item.id).run();
}

/** Describes the thumbnail, stores the result beside (never over) the owner's fields, then embeds. */
export async function analyseImage(env: Env, job: Job, models: AiModels, vectors: VectorStore, vectorLimit: number) {
	const db = env.DB;
	const item = await readItem(db, job.itemId);
	if (!item) return;
	const key = item.thumbnail_key ?? item.storage_key;
	const object = await env.MEDIA.get(key);
	if (!object) throw new UnusableImageError('media missing');
	if (!item.thumbnail_key && object.size > originalFallbackLimit) {
		await object.body.cancel();
		throw new UnusableImageError('no thumbnail and the original is too large');
	}
	const bytes = new Uint8Array(await object.arrayBuffer());
	const contentType = sniffImageType(bytes);
	if (!contentType) throw new UnusableImageError('not an image');

	const analysis = await models.describe(bytes, contentType);
	const tags = JSON.stringify(analysis.tags);
	await db.batch([
		db.prepare(`
			INSERT INTO item_analysis (item_id, description, extracted_text, suggested_tags, updated_at)
			SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM ai_jobs WHERE id = ?6 AND lease_token = ?7)
			ON CONFLICT(item_id) DO UPDATE SET description = excluded.description, extracted_text = excluded.extracted_text,
				suggested_tags = excluded.suggested_tags, updated_at = excluded.updated_at
		`).bind(item.id, analysis.description, analysis.extractedText, tags, Date.now(), job.id, job.leaseToken),
		...indexItem(db, item.id)
	]);
	const merged = { ...item, ai_description: analysis.description, suggested_tags: tags, extracted_text: analysis.extractedText };
	await embedAndRecord(env, job, merged, documentText(merged), models, vectors, vectorLimit);
}

/** Re-embeds after an owner edit. */
export async function embedDocument(env: Env, job: Job, models: AiModels, vectors: VectorStore, vectorLimit: number) {
	const item = await readItem(env.DB, job.itemId);
	if (!item) return;
	await embedAndRecord(env, job, item, documentText(item), models, vectors, vectorLimit);
}

type Options = { models?: AiModels; vectors?: VectorStore; limit?: number };

/** One cron step: claim a few jobs and run each within today's neuron budget. */
export async function processJobs(env: Env, options: Options = {}): Promise<void> {
	if (aiMode(env) === 'off') return;
	const { models = modelsFromEnv(env), vectors = vectorsFromEnv(env), limit = batchSize } = options;
	const db = env.DB;
	const limits = aiLimits(env);
	const left = await remainingNeurons(db, limits);
	if (left < embeddingNeurons) return;
	const jobs = await claimJobs(db, limit, { images: left >= imageNeurons });
	for (const [index, job] of jobs.entries()) {
		if (!await charge(db, { neurons: job.kind === 'image' ? imageNeurons : embeddingNeurons }, limits)) {
			for (const rest of jobs.slice(index)) await releaseJob(db, rest);
			return;
		}
		try {
			if (job.kind === 'image') await analyseImage(env, job, models, vectors, limits.vectors);
			else await embedDocument(env, job, models, vectors, limits.vectors);
		} catch (error) {
			console.error(`AI ${job.kind} job ${job.id} failed (attempt ${job.attempts}):`, error instanceof Error ? error.message : error);
			await failJob(db, job, error instanceof UnusableImageError);
		}
	}
}
