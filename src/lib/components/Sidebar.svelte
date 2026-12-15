<script lang="ts">
	import Icon from './Icon.svelte';
	import ThemeToggle from './ThemeToggle.svelte';
	import { version } from '../../../package.json';
	import type { Collection, Scope } from '$lib/types';

	type Props = {
		scope: Scope; selectedCollection: string; collections: Collection[]; email: string; canInvite: boolean; publicMode: boolean; canModerate: boolean; isAdmin: boolean;
		theme: 'system' | 'light' | 'dark'; invitationLink: string; open: boolean;
		onselect: (scope: Scope, collection?: string) => void; onnewcollection: () => void; oninvite: () => void;
		ontheme: (value: 'system' | 'light' | 'dark') => void; onsignout: () => void; onclose: () => void;
	};
	let { scope, selectedCollection, collections, email, canInvite, publicMode, canModerate, isAdmin, theme, invitationLink, open, onselect, onnewcollection, oninvite, ontheme, onsignout, onclose }: Props = $props();
	const views = [
		{ scope: 'library', label: 'Library', icon: 'image' },
		{ scope: 'favorites', label: 'Favorites', icon: 'heart' },
		{ scope: 'shared', label: 'Shared', icon: 'share' },
		{ scope: 'discover', label: 'Discover', icon: 'globe' }
	] as const;
	let sidebar: HTMLElement = $state(undefined!);
	// On small screens the sidebar is a drawer: move focus into it and let Escape close it.
	$effect(() => { if (open) sidebar.querySelector<HTMLElement>('.nav-item')?.focus(); });
</script>

<svelte:window onkeydown={(event) => { if (open && event.key === 'Escape') onclose(); }} />
{#if open}<button class="scrim" aria-label="Close menu" onclick={onclose}></button>{/if}
<aside class="sidebar" class:open bind:this={sidebar}>
	<a class="brand" href="/" onclick={(event) => { event.preventDefault(); onselect('library'); }}><img class="brand-mark" src="/favicon.svg" alt="" width="24" height="24" /><span>Lmacaw</span></a>
	<nav aria-label="Library">
		{#each views as view (view.scope)}
			<button class="nav-item" class:active={scope === view.scope} aria-current={scope === view.scope ? 'page' : undefined} onclick={() => onselect(view.scope)}>
				<Icon name={view.icon} size={16} /><span>{view.label}</span>
			</button>
		{/each}
		<div class="nav-heading"><span>Collections</span><button class="icon-button small" aria-label="New collection" title="New collection" onclick={onnewcollection}><Icon name="plus" size={15} /></button></div>
		{#each collections as collection (collection.id)}
			<button class="nav-item" class:active={scope === 'collection' && selectedCollection === collection.id} aria-current={scope === 'collection' && selectedCollection === collection.id ? 'page' : undefined} onclick={() => onselect('collection', collection.id)}>
				<Icon name="folder" size={16} /><span>{collection.name}</span>
			</button>
		{:else}
			<p class="nav-empty">No collections</p>
		{/each}
		{#if canModerate}
			<div class="nav-heading"><span>Review</span></div>
			<button class="nav-item" class:active={scope === 'reports'} aria-current={scope === 'reports' ? 'page' : undefined} onclick={() => onselect('reports')}>
				<Icon name="flag" size={16} /><span>Reports</span>
			</button>
			{#if isAdmin}
				<button class="nav-item" class:active={scope === 'activity'} aria-current={scope === 'activity' ? 'page' : undefined} onclick={() => onselect('activity')}>
					<Icon name="refresh" size={16} /><span>Activity</span>
				</button>
			{/if}
		{/if}
	</nav>
	<div class="sidebar-footer">
		{#if canInvite}
			<button class="nav-item" onclick={oninvite}><Icon name="link" size={16} /><span>Invite</span></button>
			{#if invitationLink}
				<label class="field-label" for="invite-link">Invitation link</label>
				<input id="invite-link" class="input compact" value={invitationLink} readonly onfocus={(event) => event.currentTarget.select()} />
			{/if}
		{/if}
		<div class="account">
			<span class="account-email" title={email}>{email}</span>
			<ThemeToggle {theme} {ontheme} small />
			{#if publicMode}
				<a class="icon-button small" aria-label="Sign out" title="Sign out" href="/cdn-cgi/access/logout" data-sveltekit-reload><Icon name="logout" size={15} /></a>
			{:else}
				<button class="icon-button small" aria-label="Sign out" title="Sign out" onclick={onsignout}><Icon name="logout" size={15} /></button>
			{/if}
		</div>
		<div class="sidebar-meta">
			{#if !publicMode}<a href={`https://lmacaw.meme${typeof window === 'undefined' ? '/' : window.location.pathname}`}><Icon name="globe" size={13} />User view</a>{/if}
			<a href="/about">About and licences</a>
			{#if publicMode}<a href="mailto:hello@lmacaw.meme" aria-label="Takedown requests: hello@lmacaw.meme">hello@lmacaw.meme</a>{/if}
			<span class="sidebar-version">v{version}</span>
		</div>
	</div>
</aside>
