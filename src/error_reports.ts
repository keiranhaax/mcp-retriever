import type {
	ErrorEvent,
	EventHint,
	ExhaustiveDataCollection,
	NodeOptions,
} from '@sentry/node';
import { build_info } from './build_info.js';

/**
 * Optional Sentry error reports.
 *
 * Off unless SENTRY_DSN is set. When on, only an error's type and the
 * code locations it passed through leave the server: no exception
 * messages, no local variables, no source lines, no request data, no
 * breadcrumbs, no tags, no user, no server name, no attachments, no
 * spans or traces, no sessions, no check-ins, no logs, no metrics and
 * no client reports. Tool inputs and outputs, provider keys and result
 * contents therefore never reach Sentry, even when they appear in an
 * exception message or a local variable.
 *
 * This module loads nothing heavy: @sentry/node is imported only when
 * SENTRY_DSN is set.
 */

const FRAME_KEYS = [
	'filename',
	'module',
	'function',
	'lineno',
	'in_app',
] as const;
const EVENT_KEYS = [
	'event_id',
	'timestamp',
	'platform',
	'level',
	'release',
	'environment',
	'sdk',
] as const;

const is_plain = (
	value: unknown,
): value is string | number | boolean =>
	typeof value === 'string' ||
	typeof value === 'boolean' ||
	Number.isInteger(value);

const is_record = (
	value: unknown,
): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/**
 * Sentry beforeSend hook. Rebuilds the event from an allowlist; an
 * event without an exception is dropped. The SDK adds scope
 * attachments to the envelope after this hook, so they are emptied
 * here first.
 */
export const scrub = (
	event: ErrorEvent,
	hint?: EventHint,
): ErrorEvent | null => {
	if (hint) hint.attachments = [];
	const values: unknown[] = event.exception?.values ?? [];
	const exceptions = values.filter(is_record).map((exception) => {
		const stacktrace = exception.stacktrace;
		const raw_frames: unknown[] =
			is_record(stacktrace) && Array.isArray(stacktrace.frames)
				? stacktrace.frames
				: [];
		const frames = raw_frames
			.filter(is_record)
			.map((frame) =>
				Object.fromEntries(
					FRAME_KEYS.filter((key) => is_plain(frame[key])).map(
						(key) => [key, frame[key]],
					),
				),
			);
		return {
			type:
				typeof exception.type === 'string' && exception.type
					? exception.type
					: 'Error',
			...(is_plain(exception.module)
				? { module: exception.module }
				: {}),
			stacktrace: { frames },
		};
	});
	if (exceptions.length === 0) return null;
	return {
		...Object.fromEntries(
			EVENT_KEYS.filter((key) => key in event).map((key) => [
				key,
				event[key],
			]),
		),
		exception: { values: exceptions },
	} as unknown as ErrorEvent;
};

const drop = (): null => null;

/** The init settings, in one place so a test checks what runs. */
export const error_report_options = (dsn: string): NodeOptions => ({
	dsn,
	release: `${build_info.name}@${build_info.version}${
		build_info.commit ? `+${build_info.commit}` : ''
	}`,
	environment: 'production',
	// v11 replaced sendDefaultPii with dataCollection. Every category
	// is named so an SDK update that adds one fails the type check.
	dataCollection: {
		userInfo: false,
		cookies: false,
		httpHeaders: false,
		httpBodies: [],
		urlQueryParams: false,
		graphQL: { document: false, variables: false },
		genAI: { inputs: false, outputs: false },
		mcp: { inputs: false, outputs: false },
		databaseQueryData: false,
		queues: false,
		stackFrameVariables: false,
		frameContextLines: 0,
	} satisfies ExhaustiveDataCollection,
	maxBreadcrumbs: 0,
	sendClientReports: false,
	includeServerName: false,
	enableRuntimeChannelInjection: false,
	// No tracesSampleRate: tracing stays off. Should a span appear, it
	// is ignored. 'static' because the SDK's default, 'stream', adds a
	// span integration and warns that beforeSendTransaction is ignored.
	traceLifecycle: 'static',
	tracePropagationTargets: [],
	ignoreSpans: [/.*/s],
	beforeSend: scrub,
	beforeSendTransaction: drop,
	beforeSendLog: drop,
	beforeSendMetric: drop,
	beforeBreadcrumb: drop,
});

// The SDK echoes a malformed DSN to the console, so the shape is
// checked first and a bad value never reaches it.
const DSN_SHAPE =
	/^https?:\/\/[^\s@/:]+(?::[^\s@/]*)?@[^\s/]+(?:\/[^\s/]+)*\/\d+$/;

let sentry: typeof import('@sentry/node') | undefined;

/**
 * Turn error reports on when SENTRY_DSN is set. Never stops the server
 * and never prints the DSN. Only the handlers for uncaught exceptions
 * and unhandled rejections are installed; the rejection handler
 * exits the process, as Node does without it. `overrides` is for
 * tests.
 */
export const start_error_reports = async (
	env: NodeJS.ProcessEnv = process.env,
	overrides: Partial<NodeOptions> = {},
): Promise<boolean> => {
	const dsn = env.SENTRY_DSN?.trim();
	if (!dsn) return false;
	try {
		if (!DSN_SHAPE.test(dsn)) throw new Error('malformed DSN');
		const loaded = await import('@sentry/node');
		const client = loaded.initWithoutDefaultIntegrations({
			...error_report_options(dsn),
			integrations: [
				loaded.onUncaughtExceptionIntegration(),
				loaded.onUnhandledRejectionIntegration({ mode: 'strict' }),
			],
			...overrides,
		});
		if (!client?.getDsn()) throw new Error('unusable DSN');
		sentry = loaded;
		return true;
	} catch {
		console.error(
			'Error reports off: SENTRY_DSN or @sentry/node unusable',
		);
		return false;
	}
};

/** Report a fatal error the server already caught. Never throws. */
export const report_error = (error: unknown): void => {
	try {
		sentry?.captureException(error);
	} catch {
		// Reporting must not hide the failure being reported.
	}
};

/** Wait for queued reports before the process exits. Never throws. */
export const flush_error_reports = async (
	timeout_ms = 2000,
): Promise<void> => {
	try {
		await sentry?.flush(timeout_ms);
	} catch {
		// The process is exiting anyway.
	}
};
