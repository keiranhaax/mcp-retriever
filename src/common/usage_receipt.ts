import { AsyncLocalStorage } from 'node:async_hooks';
import {
	PROVIDER_FAMILIES,
	provider_family,
} from './provider_family.js';
import {
	reported_attempts,
	reported_usage_unit,
} from './response_metadata.js';

type Amount = { usd: number } | { credits: number };
type Usage = { usd?: number; credits?: number };
interface Account {
	http_attempts: number;
	cache_hits: number;
	reported?: Amount;
	estimated_bound?: Amount;
	unknown: boolean;
}

// Only public search/read account names can become keys. Adapter names
// such as tavily_extract share their search account.
const workflow_accounts = new Set<string>([
	...PROVIDER_FAMILIES,
	'you',
	'searxng',
]);

const add = (
	previous: Usage | undefined,
	unit: 'usd' | 'credits',
	value: number,
): Amount | undefined => {
	const total = (previous?.[unit] ?? 0) + value;
	if (!Number.isFinite(total) || value < 0) return;
	return unit === 'usd' ? { usd: total } : { credits: total };
};

// One workflow can have concurrent reads on the same account. A bound
// covers only its own dispatched operation, never a sibling or a replay.
const operations = new AsyncLocalStorage<{ attempts: number }>();

export class UsageReceipt {
	operations = 0;
	refused = 0;
	private readonly totals = new Map<
		string,
		Omit<Account, 'unknown'> & { covered: number }
	>();

	private account(provider: string) {
		const family = provider_family(provider);
		const key = workflow_accounts.has(family) ? family : 'other';
		let account = this.totals.get(key);
		if (!account) {
			account = { http_attempts: 0, cache_hits: 0, covered: 0 };
			this.totals.set(key, account);
		}
		return account;
	}

	attempt(provider: string) {
		this.account(provider).http_attempts++;
		const operation = operations.getStore();
		if (operation) operation.attempts++;
	}

	cache_hit(provider: string) {
		this.account(provider).cache_hits++;
	}

	track<T>(provider: string, run: () => Promise<T>, bound?: Usage) {
		const operation = { attempts: 0 };
		return {
			run: () => operations.run(operation, run),
			finish: (usage: Usage | null | undefined, partial: boolean) => {
				if (!operation.attempts) return;
				const unit = reported_usage_unit(provider);
				if (!unit) return;
				const account = this.account(provider);
				const estimate = bound?.[unit];
				if (estimate !== undefined)
					account.estimated_bound = add(
						account.estimated_bound,
						unit,
						estimate,
					);
				const amount = usage?.[unit];
				if (amount === undefined) return;
				const total = add(account.reported, unit, amount);
				if (!total) return;
				account.reported = total;
				if (
					!partial &&
					usage &&
					reported_attempts(usage) === operation.attempts
				)
					account.covered += operation.attempts;
			},
		};
	}

	snapshot() {
		const accounts: Record<string, Account> = {};
		let http_attempts = 0;
		let cache_hits = 0;
		for (const [name, account] of this.totals) {
			http_attempts += account.http_attempts;
			cache_hits += account.cache_hits;
			const { covered, reported, estimated_bound, ...counts } =
				account;
			accounts[name] = {
				...counts,
				...(reported && { reported: { ...reported } }),
				...(estimated_bound && {
					estimated_bound: { ...estimated_bound },
				}),
				unknown: covered < account.http_attempts,
			};
		}
		return {
			operations: this.operations,
			refused: this.refused,
			http_attempts,
			cache_hits,
			accounts,
		};
	}
}
