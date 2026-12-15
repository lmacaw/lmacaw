import type { Env } from '../env';
import { FakeModels } from './fake';

export const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
export const EMBEDDING_MODEL = '@cf/baai/bge-m3';
export const dimensions = 1024;

export type Analysis = { description: string; extractedText: string; tags: string[] };
export interface AiModels {
	/** Recorded in item_analysis.embedding_model. */
	readonly embeddingModel?: string;
	describe(image: Uint8Array, contentType: string): Promise<Analysis>;
	embed(text: string): Promise<number[]>;
}

/** `off` turns AI off, `fake` runs the deterministic fakes (tests, local dev), anything else uses Workers AI. */
export type AiMode = 'off' | 'fake' | 'live';
export function aiMode(env: Pick<Env, 'AI_MODE'>): AiMode {
	return env.AI_MODE === 'off' || env.AI_MODE === 'fake' ? env.AI_MODE : 'live';
}

export function modelsFromEnv(env: Env): AiModels {
	return aiMode(env) === 'fake' ? new FakeModels() : liveModels(env);
}

const prompt = `You index memes for search. Reply with one JSON object and nothing else:
{"description": "one or two sentences on what the image shows and the joke",
 "text": "all text visible in the image, exactly as written, in its own language",
 "tags": ["up to 10 short lowercase tags"]}
Keep Vietnamese and other languages as written, with their diacritics.`;

// btoa over the whole thumbnail at once would build one huge argument list; 32 KiB chunks keep it cheap.
function base64(bytes: Uint8Array): string {
	let binary = '';
	for (let start = 0; start < bytes.length; start += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
	}
	return btoa(binary);
}

/** Clamps a model reply to the item limits: description ≤ 2000, text ≤ 4000, ≤ 10 unique tags of ≤ 60 characters. */
export function parseAnalysis(reply: string): Analysis {
	const start = reply.indexOf('{');
	const end = reply.lastIndexOf('}');
	let value: Record<string, unknown> | null = null;
	if (start >= 0 && end > start) {
		try {
			value = JSON.parse(reply.slice(start, end + 1));
		} catch {
			value = null;
		}
	}
	if (!value || typeof value !== 'object') return { description: reply.trim().slice(0, 2000), extractedText: '', tags: [] };
	const text = (field: unknown, limit: number) => (typeof field === 'string' ? field.trim().slice(0, limit) : '');
	const tags = Array.isArray(value.tags) ? value.tags : [];
	const unique = new Set(tags.filter((tag): tag is string => typeof tag === 'string')
		.map((tag) => tag.trim().toLowerCase()).filter((tag) => tag && tag.length <= 60));
	return { description: text(value.description, 2000), extractedText: text(value.text, 4000), tags: [...unique].slice(0, 10) };
}

export function liveModels(env: Pick<Env, 'AI'>): AiModels {
	return {
		embeddingModel: EMBEDDING_MODEL,
		async describe(image, contentType) {
			const result = await env.AI.run(VISION_MODEL, {
				messages: [{ role: 'user', content: [
					{ type: 'text', text: prompt },
					{ type: 'image_url', image_url: { url: `data:${contentType};base64,${base64(image)}` } }
				] }],
				max_tokens: 400,
				temperature: 0.2
			}) as { response?: unknown };
			if (typeof result?.response !== 'string') throw new Error('Vision model returned no text');
			return parseAnalysis(result.response);
		},
		async embed(text) {
			const result = await env.AI.run(EMBEDDING_MODEL, { text: [text] }) as { data?: number[][] };
			const vector = result?.data?.[0];
			if (!Array.isArray(vector) || vector.length !== dimensions) throw new Error('Embedding model returned no vector');
			return vector;
		}
	};
}
