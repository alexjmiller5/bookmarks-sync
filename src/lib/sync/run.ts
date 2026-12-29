import { fetchStarredRepos, fetchLists, lookupRepos, mutate, type Mutation } from './github';
import { fetchBookmarks, fetchListTags, writeRows, type HubEnv } from './somadata';
import { keysToLookup, planSync, type Base, type RepoPlan } from './plan';

/** GitHub writes per run. GitHub's content-creation limits are about 80/min and 500/h. */
export const MAX_GITHUB_WRITES = 50;
/** Repos one run may unstar or un-bookmark before it refuses (guards against a broken read). */
export const MAX_REMOVALS = 20;

export interface SyncEnv extends HubEnv {
	GITHUB_TOKEN: string;
	GITHUB_PUBLIC_TOKEN: string;
	BOOKMARKS_SYNC_HEALTHCHECK_URL?: string;
}

/** Where the base (last agreed state) lives: a Durable Object in the Worker. */
export interface StateStore {
	load(): Promise<Base | null>;
	save(base: Base): Promise<void>;
}

export interface SyncSummary {
	trigger: string;
	dryRun: boolean;
	starred: number;
	bookmarked: number;
	planned: {
		star: string[];
		unstar: string[];
		createBookmark: string[];
		deleteBookmark: string[];
		setLists: string[];
		createLists: string[];
		updateListDescriptions: string[];
		tagUpdates: number;
		reviews: number;
	};
	applied: number; // repos whose every op landed this run
	deferred: string[]; // repos left for the next run by the write budget
	errors: string[];
}

const has = (p: RepoPlan, kind: string) => p.github.some((o) => o.kind === kind);
const names = (ps: RepoPlan[]) => ps.map((p) => p.fullName);

export async function runSync(
	env: SyncEnv,
	state: StateStore,
	opts: { trigger: string; dryRun?: boolean; allowRemovals?: boolean; scheduledTime?: number }
): Promise<SyncSummary> {
	const atStage = <T>(stage: string, operation: Promise<T>): Promise<T> =>
		operation.catch((error: unknown) => {
			if (opts.trigger === 'cron') {
				console.error({ event: 'bookmark_sync_failed', scheduledTime: opts.scheduledTime, stage });
			}
			throw error;
		});
	const writeGitHub = (token: string, operations: Mutation[]) =>
		atStage('write_github', mutate(token, operations));
	if (!env.GITHUB_TOKEN || !env.GITHUB_PUBLIC_TOKEN)
		throw new Error('Both GITHUB_TOKEN and GITHUB_PUBLIC_TOKEN are required');
	const dryRun = opts.dryRun ?? false;
	const base = (await atStage('load_checkpoint', state.load())) ?? { repos: {} };
	const [stars, lists, bookmarks, tags] = await Promise.all([
		atStage('read_github_stars', fetchStarredRepos(env.GITHUB_TOKEN)),
		atStage('read_github_lists', fetchLists(env.GITHUB_TOKEN)),
		atStage('read_soma_bookmarks', fetchBookmarks(env)),
		atStage('read_soma_tags', fetchListTags(env))
	]);
	const lookups = await atStage(
		'lookup_github_repositories',
		lookupRepos(env.GITHUB_TOKEN, keysToLookup(base, stars, bookmarks))
	);
	const membership: Record<string, string[]> = {};
	for (const l of lists) for (const id of l.itemIds) (membership[id] ??= []).push(l.name);
	const plan = planSync({
		base,
		stars,
		lists: membership,
		bookmarks,
		lookups,
		vocab: tags.map((t) => t.name)
	});

	const repoInfo = new Map(
		[...Object.values(lookups).filter((r) => r !== null), ...stars].map((r) => [r.id, r])
	);
	const privateRepo = (p: RepoPlan) => repoInfo.get(p.id)?.isPrivate !== false;
	const writable = (p: RepoPlan) =>
		p.github.filter((o) => o.kind !== 'setLists' || !privateRepo(p));
	const blocked = plan.repos.filter((p) => privateRepo(p) && has(p, 'setLists'));
	const listIds = new Map(lists.map((l) => [l.name, l.id]));
	const wanted = (p: RepoPlan) =>
		writable(p)
			.flatMap((o) => (o.kind === 'setLists' ? o.lists : []))
			.filter((n) => !listIds.has(n));

	const descriptions = new Map(tags.map((t) => [t.name, t.description.trim().replace(/\.+$/, '')]));
	const descriptionUpdates = lists.flatMap((list) => {
		const description = descriptions.get(list.name);
		return description && description !== list.description ? [{ list, description }] : [];
	});

	const summary: SyncSummary = {
		trigger: opts.trigger,
		dryRun,
		starred: stars.length,
		bookmarked: bookmarks.filter((b) => !b.deletedAt).length,
		planned: {
			star: names(plan.repos.filter((p) => has(p, 'star'))),
			unstar: names(plan.repos.filter((p) => has(p, 'unstar'))),
			createBookmark: names(plan.repos.filter((p) => p.rows.some((r) => r.op === 'create'))),
			deleteBookmark: names(plan.repos.filter((p) => p.rows.some((r) => r.op === 'delete'))),
			setLists: names(plan.repos.filter((p) => has(p, 'setLists'))),
			createLists: [...new Set(plan.repos.flatMap(wanted))],
			updateListDescriptions: descriptionUpdates.map(({ list }) => list.name),
			tagUpdates: plan.repos.flatMap((p) => p.rows).filter((r) => r.op === 'update' && r.tags)
				.length,
			reviews: plan.reviews.length
		},
		applied: 0,
		deferred: [],
		errors: blocked.map(
			(p) =>
				`${p.fullName}: private repository list writes are unsupported by the configured tokens`
		)
	};
	const finish = (complete?: boolean) => {
		console.log(
			JSON.stringify({
				event: 'sync_run',
				scheduledTime: opts.scheduledTime,
				trigger: summary.trigger,
				dryRun,
				applied: summary.applied,
				deferred: summary.deferred.length,
				errors: summary.errors.length,
				errorDetails: summary.errors.slice(0, 20),
				complete
			})
		);
		return summary;
	};

	const removals = plan.repos.filter((p) => !p.target && (p.github.length || p.rows.length));
	if (removals.length > MAX_REMOVALS && !opts.allowRemovals) {
		summary.errors.push(
			`refusing to remove ${removals.length} repos in one run (limit ${MAX_REMOVALS}); rerun with allow_removals=true if intended`
		);
		return finish(false);
	}
	if (dryRun) return finish();

	// soma writes are cheap and uncapped
	const rows = await atStage(
		'write_soma_bookmarks',
		writeRows(env, [...plan.reviews, ...plan.repos.flatMap((p) => p.rows)])
	);
	summary.errors.push(...rows.errors);
	const ok = new Map<string, boolean>();
	const waiting = new Set<string>(); // repos whose list GitHub refused to create
	const refusedLists = new Set<string>();
	let at = plan.reviews.length;
	for (const p of plan.repos) {
		ok.set(p.id, rows.ok.slice(at, at + p.rows.length).every(Boolean));
		at += p.rows.length;
	}

	for (const p of blocked) ok.set(p.id, false);

	// GitHub writes, within the budget; new lists count against it too
	let budget = MAX_GITHUB_WRITES;
	const chosen: RepoPlan[] = [];
	const newLists = new Set<string>();
	for (const p of plan.repos.filter((p) => writable(p).length)) {
		const need = wanted(p).filter((n) => !newLists.has(n));
		const cost = writable(p).length + need.length;
		if (cost > budget) {
			summary.deferred.push(p.fullName);
			ok.set(p.id, false);
			continue;
		}
		budget -= cost;
		chosen.push(p);
		for (const n of need) newLists.add(n);
	}
	if (newLists.size) {
		const created = [...newLists];
		const res = await writeGitHub(
			env.GITHUB_PUBLIC_TOKEN,
			created.map((name) => ({
				kind: 'createList',
				name,
				description: descriptions.get(name) ?? ''
			}))
		);
		summary.errors.push(...res.errors);
		// GitHub refusing one list is reported and retried hourly, not a failed run.
		for (const name of created)
			if (res.errors.some((e) => e.startsWith(`createList ${name}: `))) refusedLists.add(name);
		res.results.forEach((id, i) => typeof id === 'string' && listIds.set(created[i], id));
	}
	const ops: Mutation[] = [];
	const owners: string[] = [];
	const tokens: string[] = [];
	for (const p of chosen) {
		for (const o of writable(p)) {
			if (o.kind !== 'setLists') ops.push({ kind: o.kind, repoId: p.id });
			else if (o.lists.every((n) => listIds.has(n)))
				ops.push({ kind: 'setLists', repoId: p.id, listIds: o.lists.map((n) => listIds.get(n)!) });
			else {
				if (o.lists.every((n) => listIds.has(n) || refusedLists.has(n))) waiting.add(p.id);
				else ok.set(p.id, false);
				continue;
			}
			owners.push(p.id);
			tokens.push(privateRepo(p) ? env.GITHUB_TOKEN : env.GITHUB_PUBLIC_TOKEN);
		}
	}
	for (const token of new Set(tokens)) {
		const indices = ops.map((_, i) => i).filter((i) => tokens[i] === token);
		const res = await writeGitHub(
			token,
			indices.map((i) => ops[i])
		);
		summary.errors.push(...res.errors);
		res.results.forEach((r, i) => r === null && ok.set(owners[indices[i]], false));
	}

	// Membership and star operations take priority within the shared write budget.
	const updates = descriptionUpdates.slice(0, budget);
	if (updates.length) {
		const res = await writeGitHub(
			env.GITHUB_PUBLIC_TOKEN,
			updates.map(({ list, description }) => ({
				kind: 'updateListDescription',
				listId: list.id,
				description
			}))
		);
		summary.errors.push(...res.errors);
		res.results.forEach((result, i) => {
			if (result !== true)
				summary.errors.push(`Description update not confirmed for ${updates[i].list.name}`);
		});
	}

	// Advance the base only for repos whose every op landed; the rest re-plan next run.
	const next: Base = { repos: { ...base.repos } };
	for (const p of plan.repos) {
		if (!ok.get(p.id) || waiting.has(p.id)) continue;
		if (p.target) next.repos[p.id] = p.target;
		else delete next.repos[p.id];
		summary.applied++;
	}
	await atStage('save_checkpoint', state.save(next));
	const complete =
		summary.errors.length === refusedLists.size &&
		rows.ok.every(Boolean) &&
		plan.repos.every((p) => ok.get(p.id)) &&
		updates.length === descriptionUpdates.length;
	if (opts.trigger === 'cron' && complete && env.BOOKMARKS_SYNC_HEALTHCHECK_URL) {
		try {
			const ping = await fetch(env.BOOKMARKS_SYNC_HEALTHCHECK_URL, {
				method: 'POST',
				// Do not follow redirects. Older Workers reject the 'error' mode.
				redirect: 'manual',
				signal: AbortSignal.timeout(5000)
			});
			if (!ping.ok)
				console.warn({
					event: 'bookmark_sync_heartbeat_rejected',
					scheduledTime: opts.scheduledTime,
					status: ping.status
				});
		} catch {
			console.warn({
				event: 'bookmark_sync_heartbeat_delivery_failed',
				scheduledTime: opts.scheduledTime
			});
		}
	}
	return finish(complete);
}

/** The Worker's StateStore: the single `github` instance of the SyncState Durable Object. */
export function syncState(ns: {
	getByName(name: string): { load(): Promise<unknown>; save(b: Base): Promise<unknown> };
}): StateStore {
	const stub = ns.getByName('github');
	return {
		load: async () => (await stub.load()) as Base | null,
		save: async (b) => void (await stub.save(b))
	};
}
