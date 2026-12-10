import { env } from 'cloudflare:test';
import type { RequestEvent } from '@sveltejs/kit';
import type { User } from '$lib/server/auth';
import type { Env } from '$lib/server/env';
import { createItem, type NewItem } from '$lib/server/library';
import { newKey } from '$lib/server/storage';
import * as collections from '../src/routes/api/v1/collections/+server';
import * as collection from '../src/routes/api/v1/collections/[id]/+server';
import * as collectionItems from '../src/routes/api/v1/collections/[id]/items/+server';
import { GET as discover } from '../src/routes/api/v1/discover/+server';
import { GET as fetchImage } from '../src/routes/api/v1/fetch/+server';
import * as items from '../src/routes/api/v1/items/+server';
import * as item from '../src/routes/api/v1/items/[id]/+server';
import { POST as copy } from '../src/routes/api/v1/items/[id]/copy/+server';
import { POST as retryAi } from '../src/routes/api/v1/items/[id]/retry-ai/+server';

export const png = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
	0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
	0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
	0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59, 0xe7, 0x00, 0x00, 0x00,
	0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

export const jpeg = new Uint8Array([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
	0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43,
	0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09,
	0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
	0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20,
	0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29,
	0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27, 0x39, 0x3d, 0x38, 0x32,
	0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
	0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01,
	0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
	0x00, 0x00, 0x00, 0x07, 0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, 0x00, 0x00,
	0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
	0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
	0x7f, 0x7f, 0xff, 0xd9,
]);

export const webp = new Uint8Array([
	0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
	0x56, 0x50, 0x38, 0x20, 0x18, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d,
	0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x02, 0x00, 0x34, 0x25, 0xa4, 0x00,
	0x03, 0x70, 0x00, 0xfe, 0xfb, 0x94, 0x00, 0x00,
]);

export const signedBindings = {
	R2_ACCOUNT_ID: 'account',
	R2_BUCKET: 'media',
	R2_ACCESS_KEY_ID: 'id',
	R2_SECRET_ACCESS_KEY: 'secret'
};

export const unsignedEnv = {
	...env, R2_ACCOUNT_ID: undefined, R2_BUCKET: undefined, R2_ACCESS_KEY_ID: undefined, R2_SECRET_ACCESS_KEY: undefined
};

export const publicBindings = { AUTH_MODE: 'public' } satisfies Partial<Env>;

export async function user(isAdmin = false): Promise<User> {
	const id = crypto.randomUUID();
	const email = `${id}@example.com`;
	const role = isAdmin ? 'admin' as const : 'member' as const;
	await env.DB.prepare('INSERT INTO users (id, email, role, is_admin, created_at) VALUES (?, ?, ?, ?, ?)')
		.bind(id, email, role, Number(isAdmin), Date.now()).run();
	return { id, email, role, isAdmin };
}

export function imageInput(overrides: Partial<NewItem> = {}): NewItem {
	return {
		original: new File([png], 'pixel.png', { type: 'image/png' }),
		thumbnail: new File([webp], 'thumbnail.webp', { type: 'image/webp' }),
		width: 1, height: 1, sha256: newKey(),
		...overrides
	};
}

export function createTestItem(owner: User, overrides: Partial<NewItem> = {}) {
	return createItem(unsignedEnv, owner.id, imageInput(overrides));
}

type Route = NonNullable<RequestEvent['route']['id']>;
export function eventFor<Path extends Route>(
	route: Path, path: string, actor: User | null, init?: RequestInit, id?: string, bindings?: Partial<Env>
) {
	const url = new URL(path, 'http://localhost:4173');
	const request = new Request(url, init);
	return {
		request, url, params: id === undefined ? {} : { id }, locals: { user: actor }, route: { id: route },
		platform: { env: { ...unsignedEnv, ...bindings } }
	} as unknown as RequestEvent<Path extends `${string}[id]${string}` ? { id: string } : Record<string, never>, Path>;
}

export function publicEventFor<Path extends Route>(
	route: Path, path: string, actor: User | null, init?: RequestInit, id?: string
) {
	return eventFor(route, path, actor, init, id, publicBindings);
}

export const itemsRoute = '/api/v1/items';
export function listEvent(actor: User | null, search = '', bindings?: Partial<Env>) {
	return eventFor(itemsRoute, itemsRoute + search, actor, undefined, undefined, bindings);
}

export function uploadForm(input = imageInput()): FormData {
	const form = new FormData();
	form.set('file', new Blob([input.original], { type: input.original.type }), input.original.name);
	form.set('thumbnail', new Blob([input.thumbnail], { type: input.thumbnail.type }), input.thumbnail.name);
	form.set('sha256', input.sha256);
	form.set('width', String(input.width));
	form.set('height', String(input.height));
	return form;
}

export async function uploadEvent(actor: User | null, form = uploadForm(), bindings?: Partial<Env>) {
	// Serialize with the runtime's own multipart encoder and supply the wire length explicitly.
	const encoded = new Response(form);
	const contentType = encoded.headers.get('content-type')!;
	const body = await encoded.arrayBuffer();
	return eventFor(itemsRoute, itemsRoute, actor, {
		method: 'POST',
		headers: {
			'content-type': contentType,
			'content-length': String(body.byteLength)
		},
		body
	}, undefined, bindings);
}

export function memberRouteCases(bindings?: Partial<Env>) {
	const id = '67e55044-10b1-426f-9247-bb680e5fe0c8';
	const itemPath = `${itemsRoute}/${id}`;
	const collectionsRoute = '/api/v1/collections';
	const collectionPath = `${collectionsRoute}/${id}`;
	const event = <Path extends Route>(route: Path, method: string, path: string = route, param?: string) =>
		eventFor(route, path, null, { method }, param, bindings);

	return [
		['GET items (default scope)', () => items.GET(listEvent(null, '', bindings))],
		['GET items (library)', () => items.GET(listEvent(null, '?scope=library', bindings))],
		['GET items (favorites)', () => items.GET(listEvent(null, '?scope=favorites', bindings))],
		['GET items (collection)', () => items.GET(listEvent(null, `?scope=collection&collection=${id}`, bindings))],
		['GET items (collection without scope)', () => items.GET(listEvent(null, `?collection=${id}`, bindings))],
		['POST items', () => items.POST(event(itemsRoute, 'POST'))],
		['PATCH item', () => item.PATCH(event('/api/v1/items/[id]', 'PATCH', itemPath, id))],
		['DELETE item', () => item.DELETE(event('/api/v1/items/[id]', 'DELETE', itemPath, id))],
		['POST copy', () => copy(event('/api/v1/items/[id]/copy', 'POST', `${itemPath}/copy`, id))],
		['POST retry-ai', () => retryAi(event('/api/v1/items/[id]/retry-ai', 'POST', `${itemPath}/retry-ai`, id))],
		['GET collections', () => collections.GET(event(collectionsRoute, 'GET'))],
		['POST collections', () => collections.POST(event(collectionsRoute, 'POST'))],
		['PATCH collection', () => collection.PATCH(event('/api/v1/collections/[id]', 'PATCH', collectionPath, id))],
		['DELETE collection', () => collection.DELETE(event('/api/v1/collections/[id]', 'DELETE', collectionPath, id))],
		['POST collection items', () => collectionItems.POST(event('/api/v1/collections/[id]/items', 'POST', `${collectionPath}/items`, id))],
		['DELETE collection items', () => collectionItems.DELETE(event('/api/v1/collections/[id]/items', 'DELETE', `${collectionPath}/items?itemId=${id}`, id))],
		['GET discover', () => discover(event('/api/v1/discover', 'GET', '/api/v1/discover?q=cat'))],
		['GET fetch', () => fetchImage(event('/api/v1/fetch', 'GET', '/api/v1/fetch?url=https://images.example/cat.png'))]
	] as const;
}

/** R2 keys in the test bucket. Earlier tests in a file leave objects behind, so compare against a snapshot. */
export async function mediaKeys(): Promise<string[]> {
	return (await env.MEDIA.list()).objects.map((object) => object.key).sort();
}
