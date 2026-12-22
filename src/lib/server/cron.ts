import { processJobs } from './ai/analyse';
import { drainBackupJobs } from './backup';
import type { Env } from './env';
import { cleanupDeletedMedia } from './library';

export type ScheduledTask = { name: string; run: (env: Env) => Promise<void> };

export const scheduledTasks: ScheduledTask[] = [
	// ponytail: one batch of 50 per minute; loop batches if the queue ever outgrows that.
	{ name: 'media cleanup', run: (env) => cleanupDeletedMedia(env) },
	// ponytail: 5 backups per minute (~300/hour); raise the batch if uploads outpace it.
	{ name: 'backup', run: (env) => drainBackupJobs(env) },
	// Two AI jobs per minute within the daily neuron budget (#14).
	{ name: 'ai', run: (env) => processJobs(env) }
];

/** Runs every task in turn; one task's failure is logged and never stops the rest. */
export async function runScheduled(env: Env, tasks: ScheduledTask[] = scheduledTasks): Promise<void> {
	for (const task of tasks) {
		try {
			await task.run(env);
		} catch (error) {
			console.error(`Scheduled task ${task.name} failed:`, error instanceof Error ? error.message : error);
		}
	}
}
