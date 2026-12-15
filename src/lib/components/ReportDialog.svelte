<script lang="ts">
	import { lightDismiss } from '$lib/dialog';
	import { reportReasonLabels, type ReportReason } from '$lib/types';

	type Props = { itemId: string | null; onclose: () => void; onsent: () => void };
	let { itemId, onclose, onsent }: Props = $props();
	let dialog = $state<HTMLDialogElement>(undefined!);
	let reason = $state<ReportReason | ''>(''), error = $state(''), sending = $state(false);
	const reasons = Object.entries(reportReasonLabels) as [ReportReason, string][];

	$effect(() => {
		if (!itemId) { if (dialog?.open) dialog.close(); return; }
		reason = ''; error = '';
		if (!dialog.open) dialog.showModal();
	});

	async function send(event: SubmitEvent) {
		event.preventDefault();
		if (!itemId || !reason || sending) return;
		sending = true; error = '';
		try {
			const response = await fetch('/api/v1/reports', {
				method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemId, reason })
			});
			if (response.status === 204) { dialog.close(); onsent(); return; }
			error = response.status === 404 ? 'This meme is no longer public.' : 'Could not send the report. Try again.';
		} catch { error = 'Could not send the report. Check your connection.'; }
		finally { sending = false; }
	}
</script>

<dialog bind:this={dialog} use:lightDismiss class="form-dialog" aria-labelledby="report-title" {onclose}>
	<form onsubmit={send}>
		<h2 id="report-title">Report this meme</h2>
		<fieldset class="choices">
			<legend class="field-label">What's wrong with it?</legend>
			{#each reasons as [value, label] (value)}
				<label class="check"><input type="radio" name="reason" {value} bind:group={reason} required />{label}</label>
			{/each}
		</fieldset>
		<p class="hint">We don't collect anything about you.</p>
		{#if error}<p class="error" role="alert">{error}</p>{/if}
		<div class="form-actions">
			<button class="button ghost" type="button" onclick={() => dialog.close()}>Cancel</button>
			<button class="button primary" type="submit" disabled={!reason || sending}>{sending ? 'Sending…' : 'Send'}</button>
		</div>
	</form>
</dialog>
