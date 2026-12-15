<script lang="ts">
	import { onMount, tick } from 'svelte';
	import Icon from './Icon.svelte';
	import { reportReasonLabels, type ReportGroup } from '$lib/types';

	type Props = { onnotify: (text: string) => void };
	let { onnotify }: Props = $props();
	let groups = $state<ReportGroup[]>([]), loaded = $state(false), failed = $state(false), busy = $state(false);
	let selectedId = $state(''), opened = $state(false), hiding = $state(false), hideReason = $state(''), hideNote = $state('');
	let preview = $state<HTMLElement>(undefined!);
	const selected = $derived(groups.find((group) => group.item.id === selectedId) ?? groups[0]);
	const hideReasons = ['Copyright', 'Offensive', 'Personal information', 'Spam', 'Other'];
	const when = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

	function ago(time: number): string {
		const minutes = Math.round((time - Date.now()) / 60_000);
		if (minutes > -60) return when.format(minutes, 'minute');
		if (minutes > -1440) return when.format(Math.round(minutes / 60), 'hour');
		return when.format(Math.round(minutes / 1440), 'day');
	}

	async function load() {
		failed = false;
		try {
			const response = await fetch('/api/v1/reports');
			if (!response.ok) { failed = true; return; }
			groups = (await response.json()).reports;
			loaded = true;
		} catch { failed = true; }
	}
	onMount(load);

	async function open(id: string) {
		selectedId = id; hiding = false; opened = true;
		await tick();
		preview?.focus();
	}
	function move(step: number) {
		if (!groups.length) return;
		const index = Math.max(0, groups.findIndex((group) => group.item.id === selected?.item.id));
		void open(groups[Math.min(groups.length - 1, Math.max(0, index + step))].item.id);
	}
	// The next report opens after an action, so the queue can be cleared without the mouse.
	function drop(id: string) {
		const index = groups.findIndex((group) => group.item.id === id);
		groups = groups.filter((group) => group.item.id !== id);
		const next = groups[Math.min(index, groups.length - 1)];
		selectedId = next?.item.id ?? ''; hiding = false;
		if (!next) opened = false;
	}

	async function resolve(action: 'dismiss' | 'hide') {
		if (!selected || busy) return;
		const id = selected.item.id;
		const note = hideReason === 'Other' ? hideNote.trim() : hideReason;
		if (action === 'hide' && !note) return;
		busy = true;
		try {
			const response = await fetch(`/api/v1/reports/${id}/resolve`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify(action === 'hide' ? { action, note } : { action })
			});
			if (response.status === 204) { onnotify(action === 'hide' ? 'Hidden from the public site.' : 'Reports dismissed.'); drop(id); }
			else if (response.status === 404 || response.status === 409) { onnotify('Someone already handled this meme.'); drop(id); }
			else onnotify('Could not update the reports. Try again.');
		} catch { onnotify('Could not update the reports. Check your connection.'); }
		finally { busy = false; }
	}
	function startHide() { hiding = true; hideReason = ''; hideNote = ''; }

	function keydown(event: KeyboardEvent) {
		const target = event.target as HTMLElement | null;
		// Held keys never repeat an action, and nothing fires while typing, in a form or dialog, or behind the open menu.
		if (event.repeat || event.metaKey || event.ctrlKey || event.altKey || target?.closest('input, textarea, select, dialog, form, [inert], .sidebar.open')) return;
		if (event.key === 'j') move(1);
		else if (event.key === 'k') move(-1);
		else if (event.key === 'd' && selected) void resolve('dismiss');
		else if (event.key === 'h' && selected) startHide();
		else return;
		event.preventDefault();
	}
</script>

<svelte:window onkeydown={keydown} />
{#if failed}
	<div class="empty"><p>Could not load reports.</p><button class="button ghost" onclick={load}>Retry</button></div>
{:else if loaded && !groups.length}
	<div class="empty"><p>No open reports.</p></div>
{:else if loaded}
	<div class="queue" class:opened>
		<ul class="queue-list" aria-label="Reported memes">
			{#each groups as group (group.item.id)}
				<li>
					<button class="queue-row" class:active={group.item.id === selected?.item.id} aria-current={group.item.id === selected?.item.id ? 'true' : undefined} onclick={() => open(group.item.id)}>
						<img src={group.item.thumbnail_url} alt="" loading="lazy" />
						<span class="queue-row-text">
							<span class="queue-row-title">{reportReasonLabels[group.reasons[0].reason]}</span>
							<span class="queue-row-meta">{group.total} {group.total === 1 ? 'report' : 'reports'} · {ago(group.lastAt)}</span>
						</span>
					</button>
				</li>
			{/each}
		</ul>
		{#if selected}
			{@const item = selected.item}
			<section class="queue-preview" aria-label="Selected meme" tabindex="-1" bind:this={preview}>
				<div class="queue-preview-bar">
					<button class="icon-button queue-back" aria-label="Back to reports" onclick={() => (opened = false)}><Icon name="arrow-left" /></button>
					<span class="hint">J / K to move · D dismiss · H hide</span>
				</div>
				<div class="queue-media"><img src={`/api/v1/items/${item.id}/media`} alt={item.description || 'Reported meme'} /></div>
				<div class="queue-details">
					<ul class="queue-reasons" aria-label="Reasons">
						{#each selected.reasons as { reason, count } (reason)}<li><Icon name="flag" size={14} />{reportReasonLabels[reason]}<span class="queue-count">×{count}</span></li>{/each}
					</ul>
					{#if item.description}<p>{item.description}</p>{/if}
					{#if item.tags.length}<p class="hint">{item.tags.join(', ')}</p>{/if}
				</div>
				{#if hiding}
					<form class="queue-actions queue-hide" onsubmit={(event) => { event.preventDefault(); void resolve('hide'); }}>
						<label class="field-label" for="hide-reason">Why hide it?</label>
						<select id="hide-reason" class="input" bind:value={hideReason} required>
							<option value="" disabled>Choose a reason</option>
							{#each hideReasons as reason (reason)}<option>{reason}</option>{/each}
						</select>
						{#if hideReason === 'Other'}
							<input class="input" maxlength="200" placeholder="Reason, kept in the activity log" aria-label="Reason" bind:value={hideNote} required />
						{/if}
						<div class="form-actions">
							<button type="button" class="button ghost" onclick={() => (hiding = false)}>Cancel</button>
							<button class="button danger" type="submit" disabled={busy || !(hideReason === 'Other' ? hideNote.trim() : hideReason)}><Icon name="eye-off" size={15} />Hide</button>
						</div>
					</form>
				{:else}
					<div class="queue-actions">
						<button class="button ghost" disabled={busy} onclick={() => resolve('dismiss')}><Icon name="check" size={15} />Dismiss</button>
						<button class="button danger" disabled={busy} onclick={startHide}><Icon name="eye-off" size={15} />Hide</button>
					</div>
				{/if}
			</section>
		{/if}
	</div>
{/if}
