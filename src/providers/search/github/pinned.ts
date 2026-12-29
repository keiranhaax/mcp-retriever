import { isUtf8 } from 'node:buffer';
import * as v from 'valibot';
import { input_error } from '../../../common/errors.js';
import {
	http_json,
	type HttpJsonOptions,
} from '../../../common/http.js';
import { parse_provider_response } from '../../../common/provider_response.js';
import { ErrorType, ProviderError } from '../../../common/types.js';
import { config } from '../../../config/env.js';

export const MAX_FILE_BYTES = 256 * 1024;
const MAX_LINES = 200;
const MAX_SLICE_BYTES = 16 * 1024;
const commit_pattern = /^[0-9a-f]{40}$/i;
const sha = v.pipe(v.string(), v.regex(commit_pattern));
const commit = v.object({ type: v.literal('commit'), sha });

export interface FileRequest {
	repository: string;
	path: string;
	ref: string;
	start_line?: number;
	end_line?: number;
}

const safe_path = (value: string) =>
	!/[\p{Cc}\p{Cs}\\]/u.test(value) &&
	value
		.split('/')
		.every((part) => part && part !== '.' && part !== '..');

const encode_path = (value: string) =>
	value.split('/').map(encodeURIComponent).join('/');

const validate_request = ({
	repository,
	path,
	ref,
	start_line = 1,
	end_line,
}: FileRequest) => {
	if (
		!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(
			repository,
		) ||
		!safe_path(repository) ||
		!safe_path(path) ||
		path.length > 1024 ||
		!path.trim()
	)
		throw input_error(
			'Expected owner/repo and a relative file path',
			'github',
		);
	if (
		!safe_path(ref) ||
		ref.length > 256 ||
		/[\s~^:?*[]|\.\.|@\{|\.$/u.test(ref) ||
		ref
			.split('/')
			.some((part) => part.startsWith('.') || part.endsWith('.lock'))
	)
		throw input_error(
			'Expected an exact tag or full commit SHA',
			'github',
		);
	if (
		!Number.isSafeInteger(start_line) ||
		start_line < 1 ||
		start_line > MAX_FILE_BYTES ||
		(end_line !== undefined &&
			(!Number.isSafeInteger(end_line) ||
				end_line < start_line ||
				end_line > MAX_FILE_BYTES ||
				end_line - start_line >= MAX_LINES))
	)
		throw input_error(
			'Expected a one-based range of at most 200 lines',
			'github',
		);
};

const malformed = () =>
	new ProviderError(
		ErrorType.PROVIDER_ERROR,
		'Malformed github response',
		'github',
		{ retryable: false },
	);

const decode_file = (data: unknown, path: string) => {
	const { size, content } = parse_provider_response(
		'github',
		v.object({
			type: v.literal('file'),
			path: v.literal(path),
			sha,
			encoding: v.literal('base64'),
			size: v.pipe(v.number(), v.integer(), v.minValue(0)),
			content: v.string(),
			target: v.optional(v.never()),
			submodule_git_url: v.optional(v.never()),
			truncated: v.optional(v.literal(false)),
		}),
		data,
	);
	if (size > MAX_FILE_BYTES)
		throw input_error('GitHub file exceeds 256 KiB', 'github');
	// Node accepts malformed and URL-safe base64. Require GitHub's
	// canonical encoding, allowing only its line wrapping.
	const encoded = content.replace(/\r?\n/g, '');
	if (Buffer.byteLength(encoded, 'base64') !== size)
		throw malformed();
	const bytes = Buffer.from(encoded, 'base64');
	if (bytes.length !== size || bytes.toString('base64') !== encoded)
		throw malformed();
	if (!isUtf8(bytes))
		throw input_error('GitHub file must be UTF-8 text', 'github');
	const text = bytes.toString('utf8');
	if (/\p{Cc}/u.test(text.replace(/[\t\r\n]/g, '')))
		throw input_error(
			'GitHub file contains binary or control data',
			'github',
		);
	return text;
};

const select_lines = (
	text: string,
	start_line = 1,
	end_line?: number,
) => {
	// Retain CRLF and final newlines without inventing a line after EOF.
	const lines = text.split(/(?<=\n)/);
	if (
		!text ||
		start_line > lines.length ||
		(end_line !== undefined && end_line > lines.length)
	)
		throw input_error(
			'Requested lines are outside the GitHub file',
			'github',
		);
	const last =
		end_line ?? Math.min(lines.length, start_line + MAX_LINES - 1);
	let end = start_line - 1;
	let bytes = 2; // JSON string quotes
	while (end < last) {
		bytes += Buffer.byteLength(JSON.stringify(lines[end])) - 2;
		if (bytes > MAX_SLICE_BYTES) {
			if (end < start_line || end_line !== undefined)
				throw input_error(
					'GitHub line selection exceeds 16 KiB escaped',
					'github',
				);
			break;
		}
		end++;
	}
	return {
		content: lines.slice(start_line - 1, end).join(''),
		start_line,
		end_line: end,
		total_lines: lines.length,
		truncated: end < (end_line ?? lines.length),
	};
};

export const read_pinned_file = async (
	params: FileRequest,
	options: Pick<
		HttpJsonOptions,
		'headers' | 'on_http_error' | 'on_success_headers'
	>,
) => {
	validate_request(params);
	const { repository, ref, path, start_line, end_line } = params;
	const { base_url, timeout } = config.search.github;
	const signal = AbortSignal.timeout(timeout);
	const get = (resource: string, final = false) =>
		http_json<unknown>(
			'github',
			`${base_url}/repos/${repository}/${resource}`,
			{
				...options,
				signal,
				max_response_bytes: 512 * 1024,
				on_success_headers: final
					? undefined
					: options.on_success_headers,
			},
		);

	let commit_sha: string;
	if (commit_pattern.test(ref)) {
		const result = parse_provider_response(
			'github',
			v.object({ sha }),
			await get(`commits/${ref}`),
		);
		if (result.sha.toLowerCase() !== ref.toLowerCase())
			throw malformed();
		commit_sha = result.sha;
	} else {
		// The exact tags namespace cannot resolve a same-named branch.
		const { object } = parse_provider_response(
			'github',
			v.object({
				ref: v.literal(`refs/tags/${ref}`),
				object: v.object({
					type: v.picklist(['commit', 'tag']),
					sha,
				}),
			}),
			await get(`git/ref/tags/${encode_path(ref)}`),
		);
		commit_sha =
			object.type === 'commit'
				? object.sha
				: parse_provider_response(
						'github',
						v.object({ sha: v.literal(object.sha), object: commit }),
						await get(`git/tags/${object.sha}`),
					).object.sha;
	}

	const encoded = encode_path(path);
	const data = await get(
		`contents/${encoded}?ref=${commit_sha}`,
		true,
	);
	const slice = select_lines(
		decode_file(data, path),
		start_line,
		end_line,
	);
	const anchor =
		slice.end_line === slice.start_line
			? `#L${slice.start_line}`
			: `#L${slice.start_line}-L${slice.end_line}`;
	return {
		source_provider: 'github',
		repository,
		ref,
		commit_sha,
		path,
		url: `https://github.com/${repository}/blob/${commit_sha}/${encoded}${anchor}`,
		...slice,
	};
};
