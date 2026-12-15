import { json } from '@sveltejs/kit';
import { getEnv } from '$lib/server/env';
import { validItemId } from '$lib/server/library';
import { isReportReason, listReports, reportItem } from '$lib/server/moderation';
import { readJson, requireRole, trustedOrigin } from '$lib/server/request';
import type { RequestHandler } from './$types';

/** Anyone may report a public meme. Nothing about the caller is stored; flood control is a WAF rule. */
export const POST: RequestHandler = async (event) => {
	const { request, url, platform } = event;
	const env = getEnv(platform);
	if (!trustedOrigin(request, url, env.ORIGIN)) return json({ error: 'Forbidden' }, { status: 403 });
	const caller = requireRole(event, 'anon', env);
	if (caller instanceof Response) return caller;

	let body: unknown;
	try {
		body = await readJson(request, 1024);
	} catch {
		return json({ error: 'Invalid request' }, { status: 400 });
	}
	const { itemId, reason } = (body ?? {}) as { itemId?: unknown; reason?: unknown };
	if (typeof itemId !== 'string' || !validItemId(itemId) || !isReportReason(reason)) {
		return json({ error: 'Invalid request' }, { status: 400 });
	}
	const counted = await reportItem(env.DB, itemId.toLowerCase(), reason);
	return new Response(null, { status: counted ? 204 : 404 });
};

export const GET: RequestHandler = async (event) => {
	const env = getEnv(event.platform);
	const caller = requireRole(event, 'moderator', env);
	if (caller instanceof Response) return caller;
	return json({ reports: await listReports(env) }, { headers: { 'cache-control': 'private, no-store' } });
};
