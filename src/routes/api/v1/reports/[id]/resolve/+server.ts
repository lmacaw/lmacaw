import { json } from '@sveltejs/kit';
import { getEnv } from '$lib/server/env';
import { validItemId } from '$lib/server/library';
import { dismissReports, hideItem, reviewNote } from '$lib/server/moderation';
import { readJson, requireRole, trustedOrigin } from '$lib/server/request';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async (event) => {
	const { request, url, params, platform } = event;
	const env = getEnv(platform);
	if (!trustedOrigin(request, url, env.ORIGIN)) return json({ error: 'Forbidden' }, { status: 403 });
	const caller = requireRole(event, 'moderator', env);
	if (caller instanceof Response) return caller;
	if (!validItemId(params.id)) return new Response(null, { status: 404 });
	const itemId = params.id.toLowerCase();

	let body: unknown;
	try {
		body = await readJson(request, 2048);
	} catch {
		return json({ error: 'Invalid request' }, { status: 400 });
	}
	const { action, note } = (body ?? {}) as { action?: unknown; note?: unknown };
	if (action === 'dismiss') {
		return new Response(null, { status: await dismissReports(env.DB, caller!.id, itemId) ? 204 : 404 });
	}
	if (action !== 'hide') return json({ error: 'Invalid request' }, { status: 400 });
	const reason = reviewNote(note);
	if (!reason) return json({ error: 'A reason is required' }, { status: 400 });
	const result = await hideItem(env, caller!.id, itemId, reason, 'report');
	return new Response(null, { status: { hidden: 204, conflict: 409, missing: 404 }[result] });
};
