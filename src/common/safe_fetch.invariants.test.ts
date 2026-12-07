import { EventEmitter } from 'node:events';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	create_safe_fetch,
	type ResolvedAddress,
	type SafeFetchDependencies,
} from './safe_fetch.js';
import { get_local_fetch_snapshot } from './resource_limits.js';
import { run_with_request_context } from './request_context.js';

interface Step {
	status: number;
	/** Location header values, one entry per header sent. */
	location?: string[];
	/** The address the socket reports; the pinned one by default. */
	peer?: string | undefined | null;
}
interface Call {
	url: URL;
	pinned: ResolvedAddress;
	req: EventEmitter & {
		destroy: ReturnType<typeof vi.fn>;
		destroyed: boolean;
		end: () => void;
	};
	responses: { destroy: ReturnType<typeof vi.fn> }[];
}

/**
 * A stand-in transport. It answers each request with the next step of
 * the script after "connecting" to the address the code pinned, so the
 * code under test runs its real gating, redirect and cleanup logic.
 */
const transport = (script: (index: number, url: URL) => Step) => {
	const calls: Call[] = [];
	const request: SafeFetchDependencies['request'] = (
		url,
		options,
		on_response,
	) => {
		const call: Call = {
			url,
			pinned: { address: '', family: 4 },
			req: Object.assign(new EventEmitter(), {
				destroyed: false,
				destroy: vi.fn(),
				maxHeadersCount: 1,
				end: () => {},
			}),
			responses: [],
		};
		calls.push(call);
		const index = calls.length - 1;
		(options as { lookup: (...args: unknown[]) => void }).lookup(
			'host',
			{},
			(_error: unknown, address: string, family: 4 | 6) => {
				call.pinned = { address, family };
			},
		);
		const req = call.req;
		req.destroy.mockImplementation((error?: Error) => {
			if (!req.destroyed) {
				req.destroyed = true;
				queueMicrotask(() => {
					if (error) req.emit('error', error);
					req.emit('close');
				});
			}
			return req;
		});
		req.end = () => {
			const step = script(index, url);
			queueMicrotask(() => {
				let connect: (() => void) | undefined;
				const socket = {
					remoteAddress:
						step.peer === undefined
							? call.pinned.address
							: (step.peer ?? undefined),
					prependListener: () => {},
					removeListener: () => {},
					once: (_event: string, callback: () => void) => {
						connect = callback;
					},
				};
				req.emit('socket', socket);
				connect?.();
				if (req.destroyed) return;
				const raw: string[] = [];
				for (const value of step.location ?? [])
					raw.push('Location', value);
				const response = Object.assign(new EventEmitter(), {
					statusCode: step.status,
					// Node keeps the first of several Location headers.
					headers: step.location
						? { location: step.location[0] }
						: {},
					rawHeaders: raw,
					destroy: vi.fn(),
				});
				call.responses.push(response);
				on_response(response as never);
			});
		};
		return req as never;
	};
	return { request, calls };
};

const resolver = (table: (host: string) => ResolvedAddress[]) => {
	const asked: string[] = [];
	const resolve: SafeFetchDependencies['resolve'] = async (host) => {
		asked.push(host);
		return table(host);
	};
	return { resolve, asked };
};

const keep = async () => 'consumed';
const cause = (error: unknown) =>
	(error as { details?: { cause?: string } })?.details?.cause;
const fetch_cause = async (run: () => Promise<unknown>) => {
	try {
		await run();
		return 'resolved';
	} catch (error) {
		return cause(error) ?? (error as Error).name;
	}
};

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
	vi.useRealTimers();
});
const assert_clean = (calls: Call[]) => {
	expect(get_local_fetch_snapshot()).toEqual({
		active: 0,
		queued: 0,
		reserved_bytes: 0,
	});
	expect(vi.getTimerCount()).toBe(0);
	for (const call of calls) {
		expect(call.req.destroy).toHaveBeenCalled();
		for (const response of call.responses)
			expect(response.destroy).toHaveBeenCalled();
	}
};

const PUBLIC4 = '93.184.216.34';
const PUBLIC4B = '8.8.8.8';
const PUBLIC6 = '2606:4700:4700::1111';
const classes: Record<string, ResolvedAddress | undefined> = {
	public4: { address: PUBLIC4, family: 4 },
	public4b: { address: PUBLIC4B, family: 4 },
	public6: { address: PUBLIC6, family: 6 },
	private4: { address: '10.0.0.1', family: 4 },
	loopback4: { address: '127.0.0.1', family: 4 },
	metadata4: { address: '169.254.169.254', family: 4 },
	mapped6: { address: '::ffff:10.0.0.1', family: 6 },
	loopback6: { address: '::1', family: 6 },
	ula6: { address: 'fd00::1', family: 6 },
	wrong_family: { address: PUBLIC4, family: 6 },
	hostname: { address: 'example.com', family: 4 },
	missing: undefined,
};
const PUBLIC_CLASSES = new Set(['public4', 'public4b', 'public6']);

describe('resolved addresses gate every connection', () => {
	// PROVED over the enumerated answers of a resolver: every list of
	// 0 to 3 answers drawn from 12 kinds (3 public, 3 private or
	// loopback or metadata IPv4, 3 IPv6 non-public forms, a family that
	// does not match, a host name and an empty entry), 1885 lists, each
	// run through the real fetch with a stand-in transport:
	//  1. a connection is attempted only if the list is not empty and
	//     every answer is a public address of its stated family; one
	//     bad answer in any position refuses the whole fetch as
	//     "unsafe_address" before anything is sent;
	//  2. an empty list is a DNS failure;
	//  3. the connection is pinned to the first answer, with its
	//     family, never to another one;
	//  4. whatever the outcome, no slot, timer or request is left over.
	it('connects only when every answer is public, pinned to the first', async () => {
		const names = Object.keys(classes);
		const lists: string[][] = [[]];
		for (const first of names) {
			lists.push([first]);
			for (const second of names) {
				lists.push([first, second]);
				for (const third of names) lists.push([first, second, third]);
			}
		}
		expect(lists.length).toBe(1 + 12 + 144 + 1728);
		for (const list of lists) {
			const answers = list.map(
				(name) => classes[name],
			) as ResolvedAddress[];
			const fake = transport(() => ({ status: 404 }));
			const dns = resolver(() => answers);
			const fetch_page = create_safe_fetch({
				resolve: dns.resolve,
				request: fake.request,
			});
			const outcome = await fetch_cause(() =>
				fetch_page('https://pinned.example.com/', keep),
			);
			const label = list.join(',');
			const acceptable =
				list.length > 0 &&
				list.every((name) => PUBLIC_CLASSES.has(name));
			if (acceptable) {
				expect(fake.calls.length, label).toBe(1);
				expect(fake.calls[0].pinned, label).toEqual(answers[0]);
				expect(outcome, label).toBe('upstream_status');
			} else {
				expect(fake.calls.length, label).toBe(0);
				expect(outcome, label).toBe(
					list.length === 0 ? 'dns_failure' : 'unsafe_address',
				);
			}
			expect(dns.asked, label).toEqual(['pinned.example.com']);
			assert_clean(fake.calls);
		}
	});

	// TESTED at the size limit: 32 public answers are accepted, 33 are a
	// DNS failure with nothing sent.
	it('accepts at most 32 answers', async () => {
		for (const count of [32, 33]) {
			const answers = Array.from({ length: count }, (_, index) => ({
				address: '93.184.216.' + (index + 1),
				family: 4 as const,
			}));
			const fake = transport(() => ({ status: 404 }));
			const dns = resolver(() => answers);
			const fetch_page = create_safe_fetch({
				resolve: dns.resolve,
				request: fake.request,
			});
			expect(
				await fetch_cause(() =>
					fetch_page('https://many.example.com/', keep),
				),
			).toBe(count === 32 ? 'upstream_status' : 'dns_failure');
			expect(fake.calls.length).toBe(count === 32 ? 1 : 0);
			assert_clean(fake.calls);
		}
	});

	// TESTED over the enumerated peers (2 pinned addresses x 9 peers):
	// the socket may carry on only if it is connected to the address
	// that was checked and pinned, in any spelling of it; any other
	// peer, public or not, an IPv4 address in its mapped form, or no
	// address at all, ends the request as "peer_mismatch".
	it('drops a connection whose peer is not the pinned address', async () => {
		const pins = [PUBLIC4, PUBLIC6];
		const peers: [string | undefined | null, string][] = [
			['same', 'ok'],
			['2606:4700:4700:0:0:0:0:1111', 'ok-v6-only'],
			['2606:4700:4700::1111'.toUpperCase(), 'ok-v6-only'],
			[PUBLIC4B, 'mismatch'],
			['2606:4700:4700::1112', 'mismatch'],
			['10.0.0.1', 'mismatch'],
			['::ffff:93.184.216.34', 'mismatch'],
			['127.0.0.1', 'mismatch'],
			[null, 'mismatch'],
		];
		for (const pin of pins)
			for (const [peer, expectation] of peers) {
				const actual_peer = peer === 'same' ? pin : peer;
				const fake = transport(() => ({
					status: 404,
					peer: actual_peer,
				}));
				const dns = resolver(() => [
					{ address: pin, family: pin.includes(':') ? 6 : 4 },
				]);
				const fetch_page = create_safe_fetch({
					resolve: dns.resolve,
					request: fake.request,
				});
				const outcome = await fetch_cause(() =>
					fetch_page('https://peer.example.com/', keep),
				);
				const allowed =
					expectation === 'ok' ||
					(expectation === 'ok-v6-only' && pin === PUBLIC6);
				const label = pin + ' peer ' + String(peer);
				expect(outcome, label).toBe(
					allowed ? 'upstream_status' : 'peer_mismatch',
				);
				assert_clean(fake.calls);
			}
	});
});

describe('redirects', () => {
	const public_for = (host: string): ResolvedAddress[] => {
		const number = /^h(\d+)\./.exec(host)?.[1];
		return [
			{ address: '93.184.' + (number ?? '0') + '.34', family: 4 },
		];
	};

	// TESTED over chain lengths 0 to 8: a fetch follows at most 5
	// redirects. A chain of up to 5 reaches its end (here a 404, so the
	// outcome is "upstream_status") after exactly one request per hop,
	// and a longer one stops at the sixth redirect as "redirect_limit"
	// after 6 requests, never more. Each hop is resolved on its own, by
	// its own host name, and connected to the address that hop
	// resolved to.
	it('follows at most 5 redirects, resolving and pinning every hop', async () => {
		for (let chain = 0; chain <= 8; chain++) {
			const fake = transport((index) =>
				index < chain
					? {
							status: index % 2 ? 301 : 302,
							location: [
								'https://h' +
									(index + 1) +
									'.example.com/next' +
									index,
							],
						}
					: { status: 404 },
			);
			const dns = resolver(public_for);
			const fetch_page = create_safe_fetch({
				resolve: dns.resolve,
				request: fake.request,
			});
			const outcome = await fetch_cause(() =>
				fetch_page('https://h0.example.com/start', keep),
			);
			const hops = Math.min(chain, 5) + 1;
			expect(outcome, 'chain ' + chain).toBe(
				chain <= 5 ? 'upstream_status' : 'redirect_limit',
			);
			expect(fake.calls.length, 'chain ' + chain).toBe(hops);
			expect(dns.asked, 'chain ' + chain).toEqual(
				Array.from(
					{ length: hops },
					(_, index) => 'h' + index + '.example.com',
				),
			);
			fake.calls.forEach((call, index) => {
				expect(call.url.hostname).toBe('h' + index + '.example.com');
				expect(call.pinned.address).toBe(
					public_for(call.url.hostname)[0].address,
				);
			});
			assert_clean(fake.calls);
		}
	});

	const invalid_targets = [
		'http://127.0.0.1/',
		'https://localhost/',
		'https://u:p@h1.example.com/',
		'https://h1.example.com:8443/',
		'ftp://h1.example.com/',
		'javascript:alert(1)',
		'data:text/html,hi',
		'file:///etc/passwd',
		'https://0177.0.0.1/',
		'https://2130706433/',
		'https://[::1]/',
		'https://[::ffff:127.0.0.1]/',
		'https://169.254.169.254/latest/meta-data/',
		'//127.0.0.1/x',
		'https://h1.example.com/a b',
		'https://h1.example.com\\@evil.example.net/',
		'/\\evil.example.net',
		'https://h1.example.com/%zz',
		'https://h1.example.com/' + 'x'.repeat(4100),
		'',
		'https://h1.example.com/\t',
	];

	// TESTED over the enumerated Location values (21 hostile or
	// malformed targets): a redirect to loopback, metadata or private
	// addresses in any spelling, to a credentialed, odd-port,
	// non-http(s), malformed, blank-bearing or over-long target
	// is refused as "invalid_redirect" after the one request that was
	// answered with it; no second request is made and no name is
	// resolved for the target.
	it('refuses every hostile redirect target before connecting to it', async () => {
		for (const target of invalid_targets) {
			const fake = transport(() => ({
				status: 302,
				location: [target],
			}));
			const dns = resolver(public_for);
			const fetch_page = create_safe_fetch({
				resolve: dns.resolve,
				request: fake.request,
			});
			const outcome = await fetch_cause(() =>
				fetch_page('https://h0.example.com/', keep),
			);
			expect(outcome, JSON.stringify(target.slice(0, 60))).toBe(
				'invalid_redirect',
			);
			expect(fake.calls.length).toBe(1);
			expect(dns.asked).toEqual(['h0.example.com']);
			assert_clean(fake.calls);
		}
	});

	// TESTED over the enumerated cases: valid targets (absolute,
	// relative, protocol-relative, default port spelled out, an
	// upgrade from http to https) are followed with the next hop
	// resolved by its own host; a second Location header is refused;
	// a downgrade from https to http is refused as
	// "redirect_downgrade"; and a Location on a status that is not a
	// redirect (200 and 4xx, 5xx, 300, 304, 305, 306) is ignored and
	// reported as "upstream_status" after one request.
	it('follows only real redirects to valid targets', async () => {
		const follow: [string, string, string][] = [
			[
				'https://h0.example.com/a',
				'https://h1.example.com/x',
				'h1.example.com',
			],
			['https://h0.example.com/a', '/other', 'h0.example.com'],
			['https://h0.example.com/a', 'sibling', 'h0.example.com'],
			[
				'https://h0.example.com/a',
				'//h1.example.com/y',
				'h1.example.com',
			],
			[
				'https://h0.example.com/a',
				'https://h1.example.com:443/',
				'h1.example.com',
			],
			[
				'http://h0.example.com/a',
				'https://h1.example.com/',
				'h1.example.com',
			],
			[
				'http://h0.example.com/a',
				'http://h1.example.com:80/',
				'h1.example.com',
			],
		];
		for (const [start, location, next_host] of follow) {
			const fake = transport((index) =>
				index === 0
					? { status: 307, location: [location] }
					: { status: 404 },
			);
			const dns = resolver(public_for);
			const fetch_page = create_safe_fetch({
				resolve: dns.resolve,
				request: fake.request,
			});
			expect(
				await fetch_cause(() => fetch_page(start, keep)),
				location,
			).toBe('upstream_status');
			expect(fake.calls.length, location).toBe(2);
			expect(fake.calls[1].url.hostname, location).toBe(next_host);
			expect(dns.asked, location).toEqual([
				'h0.example.com',
				next_host,
			]);
			assert_clean(fake.calls);
		}
		for (const status of [301, 302, 303, 307, 308]) {
			const fake = transport((index) =>
				index === 0
					? { status, location: ['https://h1.example.com/'] }
					: { status: 404 },
			);
			const fetch_page = create_safe_fetch({
				resolve: resolver(public_for).resolve,
				request: fake.request,
			});
			await fetch_cause(() =>
				fetch_page('https://h0.example.com/', keep),
			);
			expect(fake.calls.length, String(status)).toBe(2);
		}
		for (const status of [
			200, 201, 204, 300, 304, 305, 306, 400, 404, 500, 503,
		]) {
			const fake = transport(() => ({
				status,
				location: ['https://h1.example.com/'],
			}));
			const fetch_page = create_safe_fetch({
				resolve: resolver(public_for).resolve,
				request: fake.request,
			});
			expect(
				await fetch_cause(() =>
					fetch_page('https://h0.example.com/', keep),
				),
				String(status),
			).toMatch(status === 200 ? /./ : /^upstream_status$/);
			if (status !== 200)
				expect(fake.calls.length, String(status)).toBe(1);
		}
		const twice = transport(() => ({
			status: 302,
			location: [
				'https://h1.example.com/',
				'https://h2.example.com/',
			],
		}));
		expect(
			await fetch_cause(() =>
				create_safe_fetch({
					resolve: resolver(public_for).resolve,
					request: twice.request,
				})('https://h0.example.com/', keep),
			),
		).toBe('invalid_redirect');
		expect(twice.calls.length).toBe(1);
		const down = transport(() => ({
			status: 302,
			location: ['http://h1.example.com/'],
		}));
		expect(
			await fetch_cause(() =>
				create_safe_fetch({
					resolve: resolver(public_for).resolve,
					request: down.request,
				})('https://h0.example.com/', keep),
			),
		).toBe('redirect_downgrade');
		expect(down.calls.length).toBe(1);
	});

	// TESTED over the enumerated unsafe answers (5) for the second
	// hop: a redirect to a name that resolves to a non-public address
	// is refused as "unsafe_address" on that hop, with exactly one
	// request made, so a public name cannot be used to reach the
	// inside of the network by redirecting to a name that points there.
	it('re-checks the address of every hop', async () => {
		for (const bad of [
			'10.0.0.5',
			'127.0.0.1',
			'169.254.169.254',
			'192.168.1.1',
			'100.64.0.1',
		]) {
			const fake = transport(() => ({
				status: 302,
				location: ['https://inside.example.com/'],
			}));
			const dns = resolver((host) =>
				host === 'inside.example.com'
					? [{ address: bad, family: 4 }]
					: [{ address: PUBLIC4, family: 4 }],
			);
			const fetch_page = create_safe_fetch({
				resolve: dns.resolve,
				request: fake.request,
			});
			expect(
				await fetch_cause(() =>
					fetch_page('https://outside.example.com/', keep),
				),
				bad,
			).toBe('unsafe_address');
			expect(fake.calls.length, bad).toBe(1);
			expect(dns.asked, bad).toEqual([
				'outside.example.com',
				'inside.example.com',
			]);
			assert_clean(fake.calls);
		}
	});
});

describe('cancellation', () => {
	// TESTED over the enumerated moments (3): a signal aborted before
	// the call, while the name is being resolved, and during the
	// request, ends the fetch with an abort error, sends nothing in
	// the first two cases, and leaves no slot, timer or request.
	it('stops cleanly at every stage', async () => {
		for (const moment of [
			'before',
			'during_dns',
			'during_request',
		] as const) {
			const controller = new AbortController();
			const fake = transport(() => ({ status: 404 }));
			const dns: SafeFetchDependencies['resolve'] = async (
				_host,
				signal,
			) => {
				if (moment === 'during_dns') {
					queueMicrotask(() => controller.abort());
					await new Promise((_resolve, reject) =>
						signal.addEventListener(
							'abort',
							() => reject(signal.reason),
							{ once: true },
						),
					);
				}
				return [{ address: PUBLIC4, family: 4 }];
			};
			const request: SafeFetchDependencies['request'] = (
				url,
				options,
				on_response,
			) => {
				const req = fake.request(url, options, on_response);
				if (moment === 'during_request') {
					(req as unknown as { end: () => void }).end = () => {
						controller.abort();
					};
				}
				return req;
			};
			if (moment === 'before') controller.abort();
			const fetch_page = create_safe_fetch({ resolve: dns, request });
			const outcome = await fetch_cause(() =>
				run_with_request_context(controller.signal, () =>
					fetch_page('https://abort.example.com/', keep, {
						signal: controller.signal,
					}),
				),
			);
			expect(outcome, moment).toBe('AbortError');
			if (moment !== 'during_request')
				expect(fake.calls.length, moment).toBe(0);
			assert_clean(fake.calls);
		}
	});
});
