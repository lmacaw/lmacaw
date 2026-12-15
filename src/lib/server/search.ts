import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';

export function foldText(value: string): string {
	return value.toLowerCase().replace(/đ/g, 'd').normalize('NFC');
}

export function ftsQuery(input: string): string | null {
	const terms = foldText(input).split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 8);
	return terms.map((term) => `"${stripLatinMarks(term)}"*`).join(' ') || null;
}

// Match unicode61's Latin diacritic folding while preserving other scripts.
function stripLatinMarks(value: string): string {
	return value.normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC');
}

// Separates tags in item_facets, so a phrase between two markers matches one whole tag.
const tagMarker = 'lmacawtag';

export function indexItem(db: D1Database, itemId: string, ownerId?: string): D1PreparedStatement[] {
	// unicode61 handles case and diacritics during indexing. It needs an explicit mapping for đ.
	const ownership = ownerId === undefined ? '' : ' AND i.owner_id = ?';
	const params = ownerId === undefined ? [itemId] : [itemId, ownerId];
	return [
		db.prepare(`
			DELETE FROM item_search WHERE item_id IN (SELECT i.id FROM items i WHERE i.id = ?${ownership})
		`).bind(...params),
		db.prepare(`
			INSERT INTO item_search (item_id, owner_id, shared, body)
			SELECT i.id, i.owner_id, i.shared, replace(replace(lower(
				coalesce(nullif(i.description, ''), a.description, '') || ' ' ||
				coalesce((
					SELECT group_concat(value, ' ')
					FROM json_each(CASE WHEN json_array_length(i.tags) > 0 THEN i.tags ELSE a.suggested_tags END)
				), '') || ' ' ||
				coalesce(i.ocr_override, a.extracted_text, '') || ' ' ||
				coalesce(json_extract(i.source_metadata, '$.creator'), '') || ' ' ||
				coalesce(json_extract(i.source_metadata, '$.title'), '')
			), 'đ', 'd'), 'Đ', 'd')
			FROM items i LEFT JOIN item_analysis a ON a.item_id = i.id
			WHERE i.id = ?${ownership}
		`).bind(...params),
		db.prepare(`
			DELETE FROM item_facets WHERE item_id IN (SELECT i.id FROM items i WHERE i.id = ?${ownership})
		`).bind(...params),
		// Keep in step with migrations/0007_item_facets.sql, which filled the table for existing items.
		db.prepare(`
			INSERT INTO item_facets (item_id, tags, creator)
			SELECT i.id, replace(replace(
				'${tagMarker} ' || coalesce((
					SELECT group_concat(value, ' ${tagMarker} ')
					FROM json_each(CASE WHEN json_array_length(i.tags) > 0 THEN i.tags ELSE a.suggested_tags END)
				), '') || ' ${tagMarker}', 'đ', 'd'), 'Đ', 'd'),
				replace(replace(coalesce(json_extract(i.source_metadata, '$.creator'), ''), 'đ', 'd'), 'Đ', 'd')
			FROM items i LEFT JOIN item_analysis a ON a.item_id = i.id
			WHERE i.id = ?${ownership}
		`).bind(...params)
	];
}

export type MediaType = 'gif' | 'image' | 'video' | 'audio';
export type ParsedQuery = { text: string; tags: string[]; creators: string[]; types: MediaType[]; favorite: boolean };

/**
 * Splits search-box input into operators and free text: `#tag`, `@creator`, `type:gif|image|video|audio`
 * and `is:fav`. Tags and creators come back folded (see foldTerm); everything else stays in `text`.
 * `_` in a tag stands for a space, so `#đồ_ăn` finds the tag "đồ ăn".
 */
export function parseQuery(input: string): ParsedQuery {
	const parsed: ParsedQuery = { text: '', tags: [], creators: [], types: [], favorite: false };
	const text: string[] = [];
	for (const token of input.split(/\s+/).filter(Boolean)) {
		const type = /^type:(gif|image|video|audio)$/i.exec(token)?.[1].toLowerCase() as MediaType | undefined;
		if (token.length > 1 && token[0] === '#') parsed.tags.push(foldTerm(token.slice(1)));
		else if (token.length > 1 && token[0] === '@') parsed.creators.push(foldTerm(token.slice(1)));
		else if (type) { if (!parsed.types.includes(type)) parsed.types.push(type); }
		else if (/^is:fav$/i.test(token)) parsed.favorite = true;
		else text.push(token);
	}
	parsed.text = text.join(' ');
	return parsed;
}

/** Lowercases, folds đ and Latin diacritics as unicode61 does, and reads `_` as a space. */
export function foldTerm(value: string): string {
	return stripLatinMarks(foldText(value)).replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * An FTS5 query over item_facets for the #tag and @creator operators (null if there are none): each tag is a
 * phrase between markers, so it matches a whole tag; each creator is a phrase whose last word may be a prefix.
 * SQLite folds case and diacritics only in FTS, which is why these do not compare columns directly.
 */
export function facetQuery(tags: string[], creators: string[]): string | null {
	const words = (term: string) => term.split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');
	return [
		...tags.map(words).filter(Boolean).map((phrase) => `tags : "${tagMarker} ${phrase} ${tagMarker}"`),
		...creators.map(words).filter(Boolean).map((phrase) => `creator : "${phrase}"*`)
	].join(' AND ') || null;
}
