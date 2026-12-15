-- The #tag and @creator search operators. SQLite folds case and diacritics only inside FTS, so tags and the
-- source creator get their own FTS columns. Tags sit between marker words, so a phrase can match one whole tag.
-- src/lib/server/search.ts (indexItem) keeps rows in step; this fills them for existing items.
CREATE VIRTUAL TABLE item_facets USING fts5(
    item_id UNINDEXED,
    tags,
    creator,
    tokenize = "unicode61 remove_diacritics 2"
);

INSERT INTO item_facets (item_id, tags, creator)
SELECT i.id, replace(replace(
    'lmacawtag ' || coalesce((
        SELECT group_concat(value, ' lmacawtag ')
        FROM json_each(CASE WHEN json_array_length(i.tags) > 0 THEN i.tags ELSE a.suggested_tags END)
    ), '') || ' lmacawtag', 'đ', 'd'), 'Đ', 'd'),
    replace(replace(coalesce(json_extract(i.source_metadata, '$.creator'), ''), 'đ', 'd'), 'Đ', 'd')
FROM items i LEFT JOIN item_analysis a ON a.item_id = i.id;
