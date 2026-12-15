import { json } from '@sveltejs/kit';
import { getEnv } from '$lib/server/env';
import { decodeCursor } from '$lib/server/library';
import { listAudit } from '$lib/server/moderation';
import { requireRole } from '$lib/server/request';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async (event) => {
	const { url, platform } = event;
	const env = getEnv(platform);
	const caller = requireRole(event, 'admin', env);
	if (caller instanceof Response) return caller;

	const cursorParam = url.searchParams.get('cursor');
	const cursor = cursorParam === null ? null : decodeCursor(cursorParam);
	if (cursorParam !== null && !cursor) return json({ error: 'Invalid cursor' }, { status: 400 });
	const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
	return json(await listAudit(env.DB, cursor, limit), { headers: { 'cache-control': 'private, no-store' } });
};
