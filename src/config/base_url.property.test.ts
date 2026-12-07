import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalize_base_url } from './base_url.js';

// Property tests for operator-supplied service URLs (FIRECRAWL_BASE_URL
// and the like): the result is always safe to extend with a path, and
// what is wrong with a rejected URL is said without repeating it, since
// it may carry a credential.

const label = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/);
const host = fc
	.tuple(
		fc.array(label, { minLength: 1, maxLength: 3 }),
		fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
	)
	.map(
		([parts, port]) =>
			parts.join('.') + (port === undefined ? '' : ':' + port),
	)
	.filter((text) => !text.includes('xn--'));
const segment = fc
	.stringMatching(/^[A-Za-z0-9._~%-]{1,6}$/)
	.filter((text) => text !== '.' && text !== '..');
const path = fc
	.tuple(
		fc.array(segment, { maxLength: 3 }),
		fc.constantFrom('', '/', '//', '///'),
	)
	.map(
		([parts, tail]) =>
			(parts.length ? '/' + parts.join('/') : '') + tail,
	);
const messages = [
	'is not a valid URL',
	'must be an http:// or https:// URL',
	'must not contain credentials',
	'must not have a query or fragment',
];
const failure = (raw: string) => {
	try {
		normalize_base_url(raw);
	} catch (error) {
		return (error as Error).message;
	}
	return undefined;
};

describe('normalize_base_url', () => {
	it('gives a URL that a path can be appended to, naming the same place, and settles', () => {
		fc.assert(
			fc.property(
				fc.constantFrom('http', 'https', 'HTTP', 'Https'),
				host,
				path,
				fc.constantFrom('', ' ', '\t\n'),
				(scheme, name, tail, blank) => {
					const raw = blank + scheme + '://' + name + tail + blank;
					const base = normalize_base_url(raw);
					expect(base.endsWith('/')).toBe(false);
					const given = new URL(raw.trim());
					const got = new URL(base + '/v2/scrape');
					expect(got.origin).toBe(given.origin);
					expect(got.pathname).toBe(
						given.pathname.replace(/\/+$/, '') + '/v2/scrape',
					);
					expect(
						got.search + got.hash + got.username + got.password,
					).toBe('');
					expect(normalize_base_url(base)).toBe(base);
				},
			),
			{ numRuns: 400 },
		);
	});

	it('refuses a wrong scheme, credentials, a query or a fragment, with a fixed message', () => {
		const marker = 'SECRETVALUE';
		fc.assert(
			fc.property(
				fc.constantFrom(
					'http',
					'https',
					'ftp',
					'file',
					'ws',
					'wss',
					'javascript',
					'data',
					'gopher',
				),
				fc.constantFrom(
					'',
					marker + '@',
					marker + ':' + marker + '@',
					':' + marker + '@',
				),
				host,
				path,
				fc.constantFrom(
					'',
					'?key=' + marker,
					'?' + marker,
					'#' + marker,
					'?a=1#' + marker,
				),
				(scheme, userinfo, name, tail, extra) => {
					const raw = scheme + '://' + userinfo + name + tail + extra;
					const web = scheme === 'http' || scheme === 'https';
					const message = failure(raw);
					if (!web && scheme !== 'file') {
						// Every other scheme is refused outright.
						expect(messages).toContain(message);
					}
					if (web && !userinfo && !extra)
						expect(message).toBeUndefined();
					if (web && userinfo)
						expect(message).toBe('must not contain credentials');
					if (web && !userinfo && extra)
						expect(message).toBe('must not have a query or fragment');
					if (message !== undefined)
						expect(message).not.toContain(marker);
				},
			),
			{ numRuns: 500 },
		);
	});

	it('only ever fails with one of four messages that repeat nothing it was given', () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ unit: 'binary', maxLength: 60 }),
					fc
						.string({ unit: 'grapheme', maxLength: 30 })
						.map((text) => 'http://' + text),
					fc
						.string({ minLength: 3, maxLength: 20 })
						.map((text) => 'https://u:' + text + '@h/'),
				),
				(raw) => {
					const message = failure(raw);
					if (message === undefined) {
						const base = normalize_base_url(raw);
						expect(base).toMatch(
							/^https?:\/\/[^/?#@\s]+(\/[^?#\s]*[^/?#\s])?$/,
						);
						return;
					}
					expect(messages).toContain(message);
				},
			),
			{ numRuns: 500 },
		);
	});
});
