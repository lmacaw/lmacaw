import { json } from '@sveltejs/kit';
import { authMode, getEnv } from '$lib/server/env';
import { addToCollection } from '$lib/server/collections';
import { one } from '$lib/server/db';
import { anonPageLimit, createItem, decodeCursor, getItemDto, InvalidItemError, libraryOwner, listItems, validItemId, type SourceMetadata } from '$lib/server/library';
import { getOpenverseImage } from '$lib/server/openverse';
import { requireRole, trustedOrigin } from '$lib/server/request';
import type { RequestHandler } from './$types';

const bodyLimit = 21 * 1024 * 1024 + 300 * 1024;
const privateHeaders = { 'cache-control': 'private, no-store' };
// Vary on Cookie so a browser never serves a signed-in caller the anonymous copy.
const publicListHeaders = { 'cache-control': 'public, max-age=60', vary: 'Cookie' };

export const GET: RequestHandler = async (event) => {
	const { url, platform } = event;
	const env = getEnv(platform);
	const scope = url.searchParams.get('scope');
	const caller = requireRole(event, scope === 'shared' ? 'anon' : 'member', env);
	if (caller instanceof Response) return caller;

	const page = Number(url.searchParams.get('page') ?? 1);
	if (!Number.isInteger(page) || page < 1 || page > 10_000) {
		return json({ error: 'Invalid page' }, { status: 400 });
	}
	// ?cursor (from nextCursor) replaces ?page; ?page stays for older clients, with OFFSET and the anonymous cap.
	const cursorParam = url.searchParams.get('cursor');
	const cursor = cursorParam === null ? null : decodeCursor(cursorParam);
	if (cursorParam !== null && !cursor) return json({ error: 'Invalid cursor' }, { status: 400 });
	if (!cursor && caller === null && page > anonPageLimit) return json({ error: 'Page too deep' }, { status: 400 });
	const collection = url.searchParams.get('collection');
	if (collection !== null && !validItemId(collection)) return json({ error: 'Invalid collection' }, { status: 400 });

	const sort = url.searchParams.get('sort') ?? 'new';
	if (sort !== 'new' && sort !== 'old') return json({ error: 'Invalid sort' }, { status: 400 });

	const query = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
	const result = await listItems(env, caller, { scope, collection: collection?.toLowerCase(), query, page, cursor, sort });
	// The last allowed page reports no more, so infinite scroll stops instead of hitting the 400.
	if (!cursor && caller === null && page >= anonPageLimit) Object.assign(result, { hasMore: false, nextCursor: null });
	// Only the anonymous unsearched shared feed is the same for everyone; search stays uncached to keep the CDN key space small.
	const headers = caller === null && !query ? publicListHeaders : privateHeaders;
	return json({ ...result, semanticAvailable: false }, { headers });
};

export const POST: RequestHandler = async (event) => {
	const { request, url, platform } = event;
	const env = getEnv(platform);
	if (!trustedOrigin(request, url, env.ORIGIN)) return json({ error: 'Forbidden' }, { status: 403 });
	const caller = requireRole(event, 'member', env);
	if (caller instanceof Response) return caller;

	const length = request.headers.get('content-length');
	if (length === null) return json({ error: 'Length required' }, { status: 411 });
	if (!/^\d+$/.test(length)) return json({ error: 'Invalid upload' }, { status: 400 });
	if (Number(length) > bodyLimit) return json({ error: 'File too large' }, { status: 413 });

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return json({ error: 'Invalid upload' }, { status: 400 });
	}

	const original = form.get('file');
	const thumbnail = form.get('thumbnail');
	const sha256 = form.get('sha256');
	if (!(original instanceof File)) return json({ error: 'File required' }, { status: 400 });
	if (!(thumbnail instanceof File)) return json({ error: 'Invalid thumbnail' }, { status: 400 });
	if (typeof sha256 !== 'string') return json({ error: 'Invalid hash' }, { status: 400 });

	const width = form.get('width');
	const height = form.get('height');
	if (typeof width !== 'string' || typeof height !== 'string') {
		return json({ error: 'Invalid dimensions' }, { status: 400 });
	}

	// The collection open in the app, if any: checked before anything is written.
	const collection = form.get('collection');
	if (collection !== null && (typeof collection !== 'string' || !validItemId(collection))) {
		return json({ error: 'Invalid collection' }, { status: 400 });
	}
	const collectionId = collection?.toLowerCase();
	if (collectionId && !await one(env.DB, 'SELECT 1 FROM collections WHERE id = ? AND (? IS NULL OR owner_id = ?)', collectionId, libraryOwner(env, caller!), libraryOwner(env, caller!))) {
		return new Response(null, { status: 404 });
	}

	let source: SourceMetadata | null = null;
	const openverse = form.get('openverse');
	if (openverse !== null) {
		if (typeof openverse !== 'string' || !validItemId(openverse)) {
			return json({ error: 'Invalid image' }, { status: 400 });
		}
		try {
			const image = await getOpenverseImage(openverse.toLowerCase());
			if (!image.id || !image.imageUrl) return json({ error: 'Invalid image' }, { status: 400 });
			const { title, creator, creatorUrl, license, licenseUrl, attribution } = image;
			source = { source: image.source, title, creator, creatorUrl, license, licenseUrl, attribution };
		} catch {
			return json({ error: 'Unable to save image' }, { status: 400 });
		}
	}

	// Optional fields typed in the Add dialog, checked by createItem like an item patch.
	const description = form.get('description') ?? '';
	const tags = form.getAll('tags');
	if (typeof description !== 'string' || !tags.every((tag) => typeof tag === 'string')) {
		return json({ error: 'Invalid request' }, { status: 400 });
	}
	const initial = description || tags.length ? { description, tags: tags as string[], extractedText: null } : undefined;

	try {
		const { item, duplicate } = await createItem(env, caller!.id, {
			original, thumbnail, sha256, width: Number(width), height: Number(height), source, initial,
			shared: authMode(env) === 'public'
		});
		// Duplicates too, so re-adding an image from a collection puts it there.
		if (collectionId) await addToCollection(env.DB, libraryOwner(env, caller!), collectionId, item.id, libraryOwner(env, caller!));
		const dto = await getItemDto(env, caller!.id, item.id);
		if (!dto) return new Response(null, { status: 404 });
		return json({ item: dto, duplicate }, {
			status: duplicate ? 200 : 201, headers: privateHeaders
		});
	} catch (error) {
		if (error instanceof InvalidItemError) return json({ error: error.message }, { status: 400 });
		throw error;
	}
};
