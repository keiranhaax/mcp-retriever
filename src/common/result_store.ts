import {
	chmodSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	renameSync,
	rmdirSync,
	openSync,
	readSync,
	readdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
	note_eviction,
	note_stored,
	type RetentionOrigin,
} from './invocation_metrics.js';
import { randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { with_cause } from './errors.js';
import { ErrorType, ProviderError } from './types.js';

const DEFAULT_RESULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RESULT_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_STORE_BYTES = 256 * 1024 * 1024;
const MAX_CONFIGURED_BYTES = 1024 * 1024 * 1024;
// Physical quotas remain configurable; decoded data has an independent hard cap.
const MAX_LOGICAL_BYTES = 100 * 1024 * 1024;
const INDEX_BLOCK_BYTES = 64 * 1024;
const MAX_CACHED_INDEXES = 16;
// OMR1: four-byte magic, uint32 LE decoded length, then a gzip member.
const COMPRESSED_MAGIC = Buffer.from('OMR1');
interface Checkpoint {
	position: number;
	line: number;
	line_start: number;
}
interface LineIndex {
	fingerprint: string;
	size: number;
	total_lines: number;
	checkpoints: Checkpoint[];
}
const indexes = new Map<string, LineIndex>();
// One decoded result (at most MAX_LOGICAL_BYTES), never one per index.
// Expiry is lazy: idle processes retain this bounded buffer until a read,
// cleanup, or replacement. No timer or background disk work is needed.
let decoded_cache:
	| { path: string; fingerprint: string; bytes: Buffer }
	| undefined;
const forget_result = (path: string) => {
	indexes.delete(path);
	if (decoded_cache?.path === path) decoded_cache = undefined;
};
const is_result_file = (name: string) =>
	(name.endsWith('.txt') || name.endsWith('.omr')) &&
	RESULT_ID_PATTERN.test(name.slice(0, -4));
const MAX_READ_LINES = 500;
// Leave room for JSON escaping and the tool envelope, not just text.
const MAX_READ_BYTES = 12000;
const RESULT_ID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const result_error = (message: string) =>
	new ProviderError(ErrorType.INVALID_INPUT, message, 'result_read');

// Preserve the public paging error while allowing process-local counters
// to distinguish an observed expiry from a file that is already gone.
const unavailable = new WeakMap<Error, 'expired' | 'missing'>();
const unavailable_result = (reason: 'expired' | 'missing') => {
	const error = result_error('Result not found or expired');
	unavailable.set(error, reason);
	return error;
};
export const lookup_failure = (error: unknown) =>
	error instanceof Error
		? (unavailable.get(error) ??
			((error as NodeJS.ErrnoException).code === 'ENOENT'
				? 'missing'
				: 'failed'))
		: 'failed';

// The stored file is damaged or changed underneath the read: a local
// storage failure, not something the caller can fix with other input.
const stored_result_error = (message: string) =>
	new ProviderError(
		ErrorType.PROVIDER_ERROR,
		message,
		'result_read',
		{
			retryable: false,
			cause: 'storage',
		},
	);

const storage_error = (message: string) =>
	new ProviderError(
		ErrorType.PROVIDER_ERROR,
		message,
		'result_store',
	);

const get_result_dir = () =>
	process.env.RETRIEVER_RESULT_DIR ||
	join(homedir(), '.cache', 'mcp-retriever', 'results');

const get_result_ttl_ms = () => {
	const configured = Number(process.env.RETRIEVER_RESULT_TTL_MS);
	if (!Number.isFinite(configured) || configured <= 0) {
		return DEFAULT_RESULT_TTL_MS;
	}
	return Math.min(Math.floor(configured), MAX_RESULT_TTL_MS);
};

const get_byte_limit = (name: string, fallback: number) => {
	const configured = Number(process.env[name]);
	if (!Number.isFinite(configured) || configured <= 0)
		return fallback;
	return Math.min(Math.floor(configured), MAX_CONFIGURED_BYTES);
};

const get_max_result_bytes = () =>
	get_byte_limit(
		'RETRIEVER_RESULT_MAX_BYTES',
		DEFAULT_MAX_RESULT_BYTES,
	);

const get_max_store_bytes = () =>
	get_byte_limit(
		'RETRIEVER_RESULT_STORE_MAX_BYTES',
		DEFAULT_MAX_STORE_BYTES,
	);

export const get_result_storage_limit = () =>
	Math.min(
		get_max_result_bytes(),
		get_max_store_bytes(),
		MAX_LOGICAL_BYTES,
	);

export const ensure_result_dir = () => {
	const result_dir = get_result_dir();
	mkdirSync(result_dir, { recursive: true, mode: 0o700 });
	chmodSync(result_dir, 0o700);
	return result_dir;
};

const result_path = (result_id: string) => {
	if (!RESULT_ID_PATTERN.test(result_id)) {
		throw result_error('Invalid result ID');
	}
	const base = join(ensure_result_dir(), result_id);
	return existsSync(`${base}.txt`) ? `${base}.txt` : `${base}.omr`;
};

export interface StoredResult {
	result_id: string;
	total_lines: number;
	expires_at: string;
}

export interface ResultChunk extends StoredResult {
	offset: number;
	limit: number;
	byte_offset: number;
	content: string;
	next_offset?: number;
	next_byte_offset?: number;
}

interface StoredFile {
	path: string;
	size: number;
	mtime_ms: number;
}

// One pass over the result directory: stat each result file once and,
// when `now` is given, delete the ones past the TTL. Returns the files
// that remain, in directory order, and how many were deleted.
//
// Nothing is kept between calls on purpose. Other server processes share
// this directory and add or delete files at any time, and a file's mtime
// is what expiry and eviction read: anyone may change it (touch, an
// operator, a test aging a file). A cached size or mtime could therefore
// go stale without any signal, so every call stats every file once.
const scan_results = (result_dir: string, now?: number) => {
	const ttl_ms = get_result_ttl_ms();
	const live: StoredFile[] = [];
	let removed = 0;
	// join(result_dir, name) for every name, with the directory part
	// normalized once. A result file name is a plain base name, so
	// normalizing it again changes nothing.
	const prefix = join(result_dir, 'x').slice(0, -1);

	for (const entry of readdirSync(result_dir, {
		withFileTypes: true,
	})) {
		if (
			now !== undefined &&
			entry.isDirectory() &&
			entry.name.startsWith('.pending-')
		)
			reclaim_stage(
				prefix + entry.name,
				entry.name.slice('.pending-'.length),
			);
		if (!entry.isFile() || !is_result_file(entry.name)) continue;
		const path = prefix + entry.name;
		try {
			const stats = statSync(path);
			if (now !== undefined && now - stats.mtimeMs > ttl_ms) {
				unlinkSync(path);
				forget_result(path);
				removed++;
			} else {
				live.push({
					path,
					size: stats.size,
					mtime_ms: stats.mtimeMs,
				});
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
				throw error;
		}
	}

	return { live, removed };
};

export const cleanup_expired_results = (now = Date.now()): number =>
	scan_results(ensure_result_dir(), now).removed;

const prune_to_fit = (
	files: StoredFile[],
	required_bytes: number,
	max_store_bytes: number,
) => {
	let total_bytes = files.reduce((sum, file) => sum + file.size, 0);
	if (total_bytes + required_bytes <= max_store_bytes) return;
	files.sort((left, right) => left.mtime_ms - right.mtime_ms);
	for (const file of files) {
		if (total_bytes + required_bytes <= max_store_bytes) break;
		try {
			unlinkSync(file.path);
			note_eviction(basename(file.path).slice(0, -4));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
				throw error;
		}
		// A concurrent expiry sweep can remove the file after our scan.
		forget_result(file.path);
		total_bytes -= file.size;
	}
};

const release_slot = (folder: string) => {
	try {
		rmdirSync(folder);
	} catch (error) {
		// The next writer may already have claimed the empty slot.
		if (
			!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(
				(error as NodeJS.ErrnoException).code ?? '',
			)
		)
			throw error;
	}
};

// A local store may be shared by processes on the same host. Signal
// zero tests existence. A restarted container can reuse a PID, so a
// marker older than this process (same PID) or five minutes (other
// PID) cannot keep the entire store busy indefinitely.
const reclaim_stage = (folder: string, name?: string) => {
	if (!name) return;
	const split = name.indexOf('-');
	const pid = Number(name.slice(0, split));
	if (
		!Number.isSafeInteger(pid) ||
		pid <= 0 ||
		pid > 2147483647 ||
		!RESULT_ID_PATTERN.test(name.slice(split + 1))
	)
		return;
	const marker = statSync(join(folder, name), {
		throwIfNoEntry: false,
	});
	if (
		// A live process can be between mkdir and open.
		!marker ||
		Date.now() - marker.mtimeMs <
			(pid === process.pid
				? Math.min(300000, process.uptime() * 1000)
				: 300000)
	) {
		try {
			process.kill(pid, 0);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
		}
	}
	try {
		unlinkSync(join(folder, name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
			throw error;
	}
	release_slot(folder);
};

// Rename cannot replace a nonempty directory. Only the final quota
// scan, eviction and publication run inside this short critical section.
const claim_slot = (candidate: string, slot: string) => {
	const pause = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 0; ; attempt++) {
		try {
			renameSync(candidate, slot);
			return;
		} catch (error) {
			if (
				!['ENOTEMPTY', 'EEXIST'].includes(
					(error as NodeJS.ErrnoException).code ?? '',
				)
			)
				throw error;
			if (attempt >= 50) throw storage_error('Result store is busy');
			try {
				reclaim_stage(slot, readdirSync(slot)[0]);
			} catch (race) {
				if ((race as NodeJS.ErrnoException).code !== 'ENOENT')
					throw race;
			}
			Atomics.wait(pause, 0, 0, 2);
		}
	}
};

const publish_result = (
	dir: string,
	id: string,
	path: string,
	body: string | Buffer,
	bytes: number,
	quota: number,
) => {
	const slot = join(dir, '.publishing');
	const name = process.pid + '-' + id;
	let folder = join(dir, '.pending-' + name);
	mkdirSync(folder, { mode: 0o700 });
	let owned = false;
	try {
		const fd = openSync(join(folder, name), 'wx', 0o600);
		owned = true;
		try {
			writeFileSync(fd, body);
		} finally {
			closeSync(fd);
		}
		claim_slot(folder, slot);
		folder = slot;
		if (existsSync(path))
			throw storage_error('Result id already exists');
		prune_to_fit(scan_results(dir).live, bytes, quota);
		renameSync(join(slot, name), path);
		owned = false;
	} finally {
		if (owned) unlinkSync(join(folder, name));
		release_slot(folder);
	}
};

export const store_result = (
	content: string,
	origin?: RetentionOrigin,
): StoredResult => {
	const result_dir = ensure_result_dir();
	scan_results(result_dir, Date.now());
	const content_bytes = Buffer.byteLength(content, 'utf8');
	const max_result_bytes = get_max_result_bytes();
	if (content_bytes > MAX_LOGICAL_BYTES) {
		throw storage_error(
			`Result exceeds the ${MAX_LOGICAL_BYTES}-byte logical limit`,
		);
	}
	let compressed: Buffer | undefined;
	let stored_bytes = content_bytes;
	let extension = 'txt';
	if (content_bytes > get_result_storage_limit()) {
		const header = Buffer.alloc(8);
		COMPRESSED_MAGIC.copy(header);
		header.writeUInt32LE(content_bytes, 4);
		compressed = Buffer.concat([
			header,
			gzipSync(Buffer.from(content, 'utf8'), { level: 1 }),
		]);
		stored_bytes = compressed.length;
		extension = 'omr';
	}
	if (stored_bytes > max_result_bytes) {
		throw storage_error(
			`Result exceeds the configured ${max_result_bytes}-byte storage limit`,
		);
	}
	const max_store_bytes = get_max_store_bytes();
	if (stored_bytes > max_store_bytes) {
		throw storage_error(
			`Result exceeds the configured ${max_store_bytes}-byte total storage quota`,
		);
	}
	const result_id = randomUUID();
	const path = join(result_dir, result_id + '.' + extension);
	publish_result(
		result_dir,
		result_id,
		path,
		compressed ?? content,
		stored_bytes,
		max_store_bytes,
	);
	const created_at = statSync(path).mtimeMs;
	let total_lines = content.length === 0 ? 0 : 1;
	for (
		let i = content.indexOf('\n');
		i >= 0;
		i = content.indexOf('\n', i + 1)
	)
		total_lines++;

	const expires_at = new Date(
		created_at + get_result_ttl_ms(),
	).toISOString();
	note_stored(result_id, expires_at, origin);
	return { result_id, total_lines, expires_at };
};

type ReadBytes = (buffer: Buffer, position: number) => number;

const read_bytes = (fd: number, length: number, offset: number) => {
	const bytes = Buffer.alloc(length);
	let position = 0;
	while (position < length) {
		const count = readSync(
			fd,
			bytes,
			position,
			length - position,
			position + offset,
		);
		if (!count) throw new Error('Short result read');
		position += count;
	}
	return bytes;
};

const lookup_too_large = new Error(
	'Result too large for local lookup',
);
const decode_result = (
	fd: number,
	size: number,
	lookup_limit?: number,
): Buffer => {
	try {
		// Bound both allocation and inflate, even for forged on-disk headers.
		if (size < 8 || size > MAX_LOGICAL_BYTES + INDEX_BLOCK_BYTES)
			throw new Error();
		const header = Buffer.alloc(8);
		if (
			readSync(fd, header, 0, 8, 0) !== 8 ||
			!header.subarray(0, 4).equals(COMPRESSED_MAGIC)
		)
			throw new Error();
		const expected = header.readUInt32LE(4);
		if (lookup_limit !== undefined && expected > lookup_limit)
			throw lookup_too_large;
		if (expected > MAX_LOGICAL_BYTES) throw new Error();
		const encoded = read_bytes(fd, size - 8, 8);
		const bytes = gunzipSync(encoded, {
			maxOutputLength: Math.max(1, expected),
		});
		if (bytes.length !== expected) throw new Error();
		return bytes;
	} catch (failure) {
		if (failure === lookup_too_large) throw failure;
		// Keep the fs/zlib failure reachable for diagnostics; an EIO or
		// EBADF is not the same operator problem as a corrupt file.
		throw with_cause(
			stored_result_error(
				'Stored result is corrupt or exceeds the logical limit',
			),
			failure,
		);
	}
};

// Lookup parses one complete document synchronously. It never populates
// the larger paging cache or trusts a length from before open.
export const EVIDENCE_MAX_BYTES = 1024 * 1024;
export const read_result_document = (result_id: string) => {
	const path = result_path(result_id);
	const fd = openSync(path, 'r');
	try {
		const stats = fstatSync(fd);
		if (!stats.isFile())
			throw stored_result_error('Invalid stored result');
		if (Date.now() > stats.mtimeMs + get_result_ttl_ms())
			throw unavailable_result('expired');
		const compressed = path.endsWith('.omr');
		if (
			stats.size >
			EVIDENCE_MAX_BYTES + (compressed ? INDEX_BLOCK_BYTES : 0)
		)
			throw lookup_too_large;
		const bytes = compressed
			? decode_result(fd, stats.size, EVIDENCE_MAX_BYTES)
			: read_bytes(fd, stats.size, 0);
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} finally {
		closeSync(fd);
	}
};

export const document_failure = (error: unknown) => {
	if (error === lookup_too_large) return 'too_large';
	if (lookup_failure(error) !== 'failed') return 'not_found';
	// A local I/O failure says nothing about the integrity of the result.
	// decode_result preserves the original read error in its cause.
	const cause =
		error instanceof Error ? (error.cause ?? error) : error;
	const code = (cause as NodeJS.ErrnoException | null)?.code;
	return code && /^E[A-Z]+$/.test(code)
		? 'storage_failure'
		: 'corrupt';
};

const get_line_index = (
	path: string,
	fingerprint: string,
	size: number,
	read: ReadBytes,
): LineIndex => {
	const cached = indexes.get(path);
	if (cached?.fingerprint === fingerprint) {
		indexes.delete(path);
		indexes.set(path, cached);
		return cached;
	}
	const scan = Buffer.alloc(INDEX_BLOCK_BYTES);
	const checkpoints: Checkpoint[] = [];
	let line = size === 0 ? 0 : 1;
	let line_start = 0;
	for (let position = 0; position < size; ) {
		checkpoints.push({ position, line, line_start });
		const count = read(scan, position);
		if (count === 0)
			throw stored_result_error(
				'Stored result changed while reading',
			);
		for (
			let i = scan.indexOf(10);
			i >= 0 && i < count;
			i = scan.indexOf(10, i + 1)
		) {
			line++;
			line_start = position + i + 1;
		}
		position += count;
	}
	const index = { fingerprint, size, total_lines: line, checkpoints };
	indexes.delete(path);
	while (indexes.size >= MAX_CACHED_INDEXES)
		indexes.delete(indexes.keys().next().value!);
	indexes.set(path, index);
	return index;
};

const find_line_start = (
	index: LineIndex,
	target: number,
	read: ReadBytes,
): number => {
	if (target <= 1) return 0;
	if (target > index.total_lines) return index.size;
	// Last block at or before this line. Repeated checkpoints inside a
	// huge line retain its start, avoiding a rescan for byte continuations.
	let low = 0;
	let high = index.checkpoints.length;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (index.checkpoints[mid].line <= target) low = mid + 1;
		else high = mid;
	}
	const checkpoint = index.checkpoints[Math.max(0, low - 1)];
	if (checkpoint.line === target) return checkpoint.line_start;
	let line = checkpoint.line;
	const scan = Buffer.alloc(INDEX_BLOCK_BYTES);
	const count = read(scan, checkpoint.position);
	for (
		let i = scan.indexOf(10);
		i >= 0 && i < count;
		i = scan.indexOf(10, i + 1)
	) {
		if (++line === target) return checkpoint.position + i + 1;
	}
	throw stored_result_error('Stored result changed while reading');
};

export const read_result_chunk = (
	result_id: string,
	offset = 1,
	limit = 200,
	byte_offset = 0,
): ResultChunk => {
	if (!Number.isSafeInteger(offset) || offset < 1) {
		throw result_error('Offset must be a positive integer');
	}
	if (
		!Number.isInteger(limit) ||
		limit < 1 ||
		limit > MAX_READ_LINES
	) {
		throw result_error(
			`Limit must be an integer between 1 and ${MAX_READ_LINES}`,
		);
	}
	if (!Number.isSafeInteger(byte_offset) || byte_offset < 0) {
		throw result_error(
			'Byte offset must be a non-negative safe integer',
		);
	}

	const path = result_path(result_id);
	if (!existsSync(path)) {
		forget_result(path);
		throw unavailable_result('missing');
	}

	const stats = statSync(path);
	const expires_at_ms = stats.mtimeMs + get_result_ttl_ms();
	if (Date.now() > expires_at_ms) {
		unlinkSync(path);
		forget_result(path);
		throw unavailable_result('expired');
	}

	const fd = openSync(path, 'r');
	try {
		const fingerprint = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
		let decoded: Buffer | undefined;
		if (path.endsWith('.omr')) {
			if (
				decoded_cache?.path !== path ||
				decoded_cache.fingerprint !== fingerprint
			) {
				decoded_cache = undefined;
				decoded_cache = {
					path,
					fingerprint,
					bytes: decode_result(fd, stats.size),
				};
			}
			decoded = decoded_cache.bytes;
		} else if (stats.size > MAX_LOGICAL_BYTES) {
			throw stored_result_error(
				'Stored result exceeds the logical limit',
			);
		}
		const size = decoded?.length ?? stats.size;
		const read: ReadBytes = decoded
			? (buffer, position) =>
					decoded.copy(
						buffer,
						0,
						position,
						Math.min(size, position + buffer.length),
					)
			: (buffer, position) =>
					readSync(fd, buffer, 0, buffer.length, position);
		const index = get_line_index(path, fingerprint, size, read);
		const total_lines = index.total_lines;
		const line_start = find_line_start(index, offset, read);
		const line_end =
			offset < total_lines
				? find_line_start(index, offset + 1, read) - 1
				: size;
		if (byte_offset > line_end - line_start) {
			throw result_error('Byte offset exceeds the selected line');
		}
		const start = line_start + byte_offset;
		const page = Buffer.alloc(MAX_READ_BYTES + 4);
		const available = read(page, start);
		if (
			byte_offset > 0 &&
			available > 0 &&
			(page[0] & 0xc0) === 0x80
		) {
			throw result_error(
				'Byte offset must be on a UTF-8 character boundary',
			);
		}
		let end = Math.min(available, MAX_READ_BYTES);
		// The first excluded byte must not be a UTF-8 continuation byte.
		while (end < available && (page[end] & 0xc0) === 0x80) end--;
		let newlines = 0;
		let last_newline = -1;
		let next_offset: number | undefined;
		let next_byte_offset: number | undefined;
		for (let i = 0; i <= end && i < available; i++) {
			if (page[i] !== 10) continue;
			if (newlines + 1 === limit) {
				// Preserve old line-offset pages: separator LF is omitted.
				end = i;
				next_offset = offset + limit;
				break;
			}
			if (i < end) {
				newlines++;
				last_newline = i;
			}
		}
		if (next_offset === undefined && start + end < size) {
			next_offset = offset + newlines;
			next_byte_offset =
				last_newline < 0 ? byte_offset + end : end - last_newline - 1;
		}
		return {
			result_id,
			offset,
			limit,
			byte_offset,
			content: page.toString('utf8', 0, end),
			total_lines,
			next_offset,
			next_byte_offset,
			expires_at: new Date(expires_at_ms).toISOString(),
		};
	} finally {
		closeSync(fd);
	}
};

export const RESULT_READ_LIMIT = MAX_READ_LINES;
export const RESULT_READ_MAX_BYTES = MAX_READ_BYTES;
