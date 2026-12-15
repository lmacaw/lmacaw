import { expect, test } from 'vitest';
import { hasOperator, viewFromUrl, viewHref, withOperator } from '$lib/view';

const at = (href: string) => viewFromUrl(new URL(href, 'https://lmacaw.test'));

test('the home URL is the library, so the brand link returns to it', () => {
	expect(at('/')).toEqual({ scope: 'library', collection: '' });
	expect(viewHref('library')).toBe('/');
});

test('every view round-trips through the URL', () => {
	for (const scope of ['library', 'favorites', 'shared', 'discover', 'reports', 'activity'] as const) expect(at(viewHref(scope))).toEqual({ scope, collection: '' });
	expect(at(viewHref('collection', 'a b&c'))).toEqual({ scope: 'collection', collection: 'a b&c' });
});

test('an unknown view falls back to the library', () => {
	expect(at('/?view=collection')).toEqual({ scope: 'library', collection: '' });
	expect(at('/?view=nope')).toEqual({ scope: 'library', collection: '' });
});

test('filter chips add, replace and remove operators in the query, keeping the rest', () => {
	expect(withOperator('cat', 'type:', 'type:gif')).toBe('cat type:gif');
	expect(withOperator('cat TYPE:image  #meo', 'type:', 'type:gif')).toBe('cat #meo type:gif');
	expect(withOperator('cat type:gif', 'type:', null)).toBe('cat');
	expect(withOperator('', 'is:fav', 'is:fav')).toBe('is:fav');
	expect(hasOperator('cat Type:GIF', 'type:gif')).toBe(true);
	expect(hasOperator('cat type:gifs', 'type:gif')).toBe(false);
});
