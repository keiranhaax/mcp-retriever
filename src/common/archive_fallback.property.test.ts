import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	gone_urls_of,
	is_gone_message,
	is_gone_status,
	parse_wayback_snapshot,
} from './archive_fallback.js';
import { ErrorType, ProviderError } from './types.js';

// Property tests for the archive fallback of 2684dc0 and 70d3f50: a
// snapshot is trusted only when it is a successful capture of the page
// that was asked for, served from web.archive.org; "gone" is read from a
// status or a fixed set of phrases, never from a URL that happens to
// contain 404.

const label = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/);
const host = fc
	.tuple(label, fc.constantFrom('test', 'example', 'org'))
	.map(([name, tld]) => name + '.' + tld);
const segment = fc.stringMatching(
	/^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,7}$/,
);
const pairs = fc.uniqueArray(
	fc.tuple(
		fc.stringMatching(/^[a-z]{1,4}$/),
		fc.stringMatching(/^[a-z0-9]{1,5}$/),
	),
	{ selector: ([key]) => key, maxLength: 3 },
);
const target = fc.record({
	host,
	path: fc.array(segment, { maxLength: 3 }),
	pairs,
});
const text_of = (
	page: { host: string; path: string[]; pairs: string[][] },
	variant: {
		scheme: string;
		www: boolean;
		slash: boolean;
		reverse: boolean;
	},
) => {
	const query = (
		variant.reverse ? [...page.pairs].reverse() : page.pairs
	)
		.map(([key, value]) => key + '=' + value)
		.join('&');
	return (
		variant.scheme +
		'://' +
		(variant.www ? 'www.' : '') +
		page.host +
		'/' +
		page.path.join('/') +
		(variant.slash && page.path.length ? '/' : '') +
		(query ? '?' + query : '')
	);
};
const variant = fc.record({
	scheme: fc.constantFrom('http', 'https'),
	www: fc.boolean(),
	slash: fc.boolean(),
	reverse: fc.boolean(),
});
const plain = {
	scheme: 'https',
	www: false,
	slash: false,
	reverse: false,
};
const moment = fc.date({
	min: new Date('2000-01-01T00:00:00Z'),
	max: new Date('2035-12-31T23:59:59Z'),
	noInvalidDate: true,
});
const stamp_of = (date: Date) =>
	date.toISOString().replace(/[-:T]/g, '').slice(0, 14);
const reply = (closest: unknown) => ({
	archived_snapshots: { closest },
});

describe('parse_wayback_snapshot (2684dc0, 70d3f50)', () => {
	it('accepts a successful capture of the requested page, however its address is written, and reports the capture time', () => {
		fc.assert(
			fc.property(
				target,
				variant,
				variant,
				moment,
				fc.constantFrom('', 'id_', 'if_', 'js_'),
				fc.constantFrom('200', '203', '299'),
				(page, asked, filed, date, flag, status) => {
					const wanted = text_of(page, asked);
					const archived = text_of(page, filed);
					const stamp = stamp_of(date);
					const found = parse_wayback_snapshot(
						wanted,
						reply({
							available: true,
							status,
							url:
								'http://web.archive.org/web/' +
								stamp +
								flag +
								'/' +
								archived,
						}),
					);
					expect(found).toEqual({
						url: wanted,
						snapshot_url:
							'https://web.archive.org/web/' + stamp + '/' + archived,
						extract_url:
							'https://web.archive.org/web/' +
							stamp +
							'id_/' +
							archived,
						timestamp: new Date(
							Math.floor(date.getTime() / 1000) * 1000,
						).toISOString(),
					});
				},
			),
			{ numRuns: 150 },
		);
	});

	it('refuses everything but a 2xx capture on web.archive.org of the same page', () => {
		const stamp = '20240131123000';
		const other_host = fc.constantFrom(
			'archive.org',
			'web.archive.org.evil.test',
			'evil.test',
			'xweb.archive.org',
			'localhost',
		);
		fc.assert(
			fc.property(
				target,
				target,
				fc.oneof(
					fc.constantFrom(
						'301',
						'302',
						'404',
						'500',
						'503',
						'',
						'ok',
					),
					fc.constant(undefined),
				),
				other_host,
				fc.constantFrom(
					'status',
					'available',
					'foreign_host',
					'scheme',
					'other_page',
					'no_url',
					'no_capture_path',
				),
				(page, other, bad_status, foreign, flaw) => {
					fc.pre(
						flaw !== 'other_page' ||
							text_of(page, plain) !== text_of(other, plain),
					);
					const wanted = text_of(page, plain);
					const good = {
						available: true,
						status: '200',
						url:
							'https://web.archive.org/web/' + stamp + '/' + wanted,
					};
					const closest: Record<string, unknown> = { ...good };
					if (flaw === 'status') closest.status = bad_status;
					if (flaw === 'available') closest.available = false;
					if (flaw === 'foreign_host')
						closest.url =
							'https://' + foreign + '/web/' + stamp + '/' + wanted;
					if (flaw === 'scheme')
						closest.url =
							'ftp://web.archive.org/web/' + stamp + '/' + wanted;
					if (flaw === 'other_page')
						closest.url =
							'https://web.archive.org/web/' +
							stamp +
							'/' +
							text_of(other, plain);
					if (flaw === 'no_url') delete closest.url;
					if (flaw === 'no_capture_path')
						closest.url = 'https://web.archive.org/save/' + wanted;
					if (flaw === 'status' && bad_status?.startsWith('2'))
						return;
					expect(
						parse_wayback_snapshot(wanted, reply(closest)),
					).toBeUndefined();
					expect(
						parse_wayback_snapshot(wanted, reply(good)),
					).toBeDefined();
				},
			),
			{ numRuns: 200 },
		);
	});

	it('never throws, whatever the answer or the requested address looks like', () => {
		fc.assert(
			fc.property(fc.string(), fc.anything(), (url, answer) => {
				expect(() =>
					parse_wayback_snapshot(url, answer),
				).not.toThrow();
				expect(() =>
					parse_wayback_snapshot(url, reply(answer)),
				).not.toThrow();
			}),
			{ numRuns: 200 },
		);
	});
});

describe('is_gone_status and is_gone_message (2684dc0)', () => {
	it('treats exactly the numbers 404 and 410 as a gone status', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.integer({ min: 0, max: 1000 }),
					fc.constantFrom(
						200,
						301,
						400,
						401,
						403,
						405,
						408,
						429,
						451,
						500,
						503,
					),
					fc.constantFrom(
						404,
						410,
						'404',
						'410',
						null,
						undefined,
						true,
					),
					fc.anything(),
				),
				(status) => {
					expect(is_gone_status(status)).toBe(
						status === 404 || status === 410,
					);
				},
			),
			{ numRuns: 200 },
		);
	});

	const neutral = fc
		.array(
			fc.constantFrom(
				'failed',
				'to',
				'scrape',
				'request',
				'timed',
				'out',
				'for',
				'api',
				'key',
				'the',
				'provider',
				'said',
			),
			{ maxLength: 5 },
		)
		.map((words) => words.join(' '));
	const phrase = fc.constantFrom(
		'404 Client Error',
		'410 Gone',
		'404 Not Found',
		'HTTP 404',
		'HTTP/1.1 410',
		'status code: 404',
		'error: 410',
		'Page not found (404)',
		'The page was not found',
		'resource has been gone',
	);
	it('recognises the fixed phrases for a missing page in any prose, and nothing else', () => {
		fc.assert(
			fc.property(
				neutral,
				phrase,
				neutral,
				(before, found, after) => {
					expect(
						is_gone_message(before + ' ' + found + ' ' + after),
					).toBe(true);
					expect(is_gone_message(before + ' ' + after)).toBe(false);
					expect(is_gone_message('API key not found')).toBe(false);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('never takes a 404 or 410 inside a URL for a gone page', () => {
		const path = fc
			.array(
				fc.constantFrom(
					'404',
					'410',
					'not-found',
					'page',
					'gone',
					'a',
					'error:404',
					'code:410',
					'status:404',
					'(404)',
					'(410)',
				),
				{
					minLength: 1,
					maxLength: 4,
				},
			)
			.map((parts) => parts.join('/'));
		fc.assert(
			fc.property(
				neutral,
				host,
				path,
				fc.constantFrom('http', 'https', 'ftp'),
				neutral,
				(before, domain, route, scheme, after) => {
					const message =
						before +
						' ' +
						scheme +
						'://' +
						domain +
						'/' +
						route +
						'?code=404 ' +
						after;
					expect(is_gone_message(message)).toBe(false);
					expect(is_gone_message(message + ' 404 Not Found')).toBe(
						true,
					);
				},
			),
			{ numRuns: 100 },
		);
	});

	it('is false for anything that is not text', () => {
		fc.assert(
			fc.property(
				fc.anything().filter((value) => typeof value !== 'string'),
				(value) => {
					expect(is_gone_message(value)).toBe(false);
				},
			),
			{ numRuns: 50 },
		);
	});
});

describe('gone_urls_of (2684dc0)', () => {
	const listed = fc
		.array(
			fc.oneof(
				fc.webUrl(),
				fc.constantFrom('not a url', '', 'javascript:alert(1)'),
				fc.integer(),
				fc.constant(null),
			),
			{ maxLength: 8, size: 'max' },
		)
		.map((entries) => [...entries, ...entries.slice(0, 3)]);
	it('lists each valid URL once, in order, from a result or a thrown provider error, and ignores everything else', () => {
		fc.assert(
			fc.property(listed, (entries) => {
				const urls = [
					...new Set(
						entries.filter(
							(entry): entry is string =>
								typeof entry === 'string' &&
								/^https?:\/\//.test(entry),
						),
					),
				];
				const from_result = gone_urls_of({
					metadata: { gone_urls: entries },
				});
				const from_error = gone_urls_of(
					new ProviderError(ErrorType.PROVIDER_ERROR, 'gone', 'p', {
						gone_urls: entries,
					} as never),
				);
				expect(from_result).toEqual(urls);
				expect(from_error).toEqual(urls);
			}),
			{ numRuns: 100 },
		);
	});

	it('never throws on arbitrary values', () => {
		fc.assert(
			fc.property(fc.anything(), (value) => {
				expect(Array.isArray(gone_urls_of(value))).toBe(true);
			}),
			{ numRuns: 100 },
		);
	});
});
