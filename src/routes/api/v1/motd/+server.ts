import { json } from '@sveltejs/kit';
import { authMode, getEnv } from '$lib/server/env';
import { memeOfTheDay } from '$lib/server/library';
import { requireRole } from '$lib/server/request';
import type { RequestHandler } from './$types';

// The pick is the same for every caller all day, but a hidden meme must leave the card as fast as the anonymous feed.
export const GET: RequestHandler = async (event) => {
	const env = getEnv(event.platform);
	const caller = requireRole(event, 'anon', env);
	if (caller instanceof Response) return caller;
	const item = await memeOfTheDay(env);
	// Password mode shows shared items to members only, so their copy stays out of shared caches.
	const cacheControl = `${authMode(env) === 'public' ? 'public' : 'private'}, max-age=60`;
	return json({ item }, { headers: { 'cache-control': cacheControl } });
};
