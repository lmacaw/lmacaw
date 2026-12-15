import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';

test('creates the reports and audit_log tables', async () => {
	const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('reports', 'audit_log') ORDER BY name").all();
	expect(tables.results).toEqual([{ name: 'audit_log' }, { name: 'reports' }]);
});
