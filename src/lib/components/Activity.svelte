<script lang="ts">
	import { onMount } from 'svelte';

	type Entry = { id: string; action: string; actor_email: string; item_id: string | null; detail: { note?: string } | null; created_at: number };
	let entries = $state<Entry[]>([]), nextCursor = $state<string | null>(null), loaded = $state(false), failed = $state(false), loading = $state(false);
	const labels: Record<string, string> = { report_hide: 'Hid a reported meme', report_dismiss: 'Dismissed reports', hide: 'Hid a meme' };
	const time = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

	async function load(more = false) {
		if (loading) return;
		loading = true; failed = false;
		try {
			const params = new URLSearchParams(more && nextCursor ? { cursor: nextCursor } : {});
			const response = await fetch(`/api/v1/audit?${params}`);
			if (!response.ok) { failed = true; return; }
			const page = await response.json();
			entries = more ? [...entries, ...page.entries] : page.entries;
			nextCursor = page.nextCursor; loaded = true;
		} catch { failed = true; }
		finally { loading = false; }
	}
	onMount(() => load());
</script>

{#if failed && !entries.length}
	<div class="empty"><p>Could not load activity.</p><button class="button ghost" onclick={() => load()}>Retry</button></div>
{:else if loaded && !entries.length}
	<div class="empty"><p>No moderation activity yet.</p></div>
{:else if loaded}
	<ol class="activity" aria-label="Moderation activity">
		{#each entries as entry (entry.id)}
			<li>
				<span class="activity-action">{labels[entry.action] ?? entry.action}</span>
				{#if entry.detail?.note}<span class="activity-note">“{entry.detail.note}”</span>{/if}
				<span class="activity-meta">{[entry.actor_email, entry.item_id && `meme ${entry.item_id.slice(0, 8)}`].filter(Boolean).join(' · ')} · <time datetime={new Date(entry.created_at).toISOString()}>{time.format(entry.created_at)}</time></span>
			</li>
		{/each}
	</ol>
	{#if nextCursor}<div class="more"><button class="button ghost" disabled={loading} onclick={() => load(true)}>{loading ? 'Loading…' : 'Load more'}</button></div>{/if}
{/if}
