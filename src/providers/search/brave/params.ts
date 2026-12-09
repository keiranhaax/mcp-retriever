import * as v from 'valibot';
import { input_error } from '../../../common/errors.js';
import { provider_json_request } from '../../../common/provider_request.js';
import { config } from '../../../config/env.js';

/**
 * Shared checks for Brave's news, image and video parameters. Brave
 * ignores or rejects values outside these forms, so they are refused
 * locally instead of being sent or silently dropped.
 */

const FRESHNESS = new Set(['pd', 'pw', 'pm', 'py']);
const DATE_RANGE =
	/^(\d{4})-(\d{2})-(\d{2})to(\d{4})-(\d{2})-(\d{2})$/;

const is_date = (year: number, month: number, day: number) => {
	const date = new Date(Date.UTC(year, month - 1, day));
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day
	);
};

const is_freshness = (value: string) => {
	if (FRESHNESS.has(value)) return true;
	const range = DATE_RANGE.exec(value);
	if (!range) return false;
	const [from_y, from_m, from_d, to_y, to_m, to_d] = range
		.slice(1)
		.map(Number);
	return (
		is_date(from_y, from_m, from_d) &&
		is_date(to_y, to_m, to_d) &&
		value.slice(0, 10) <= value.slice(12)
	);
};

export const validate_brave_filters = (
	options: { freshness?: string; country?: string },
	provider: string,
): void => {
	if (options.freshness && !is_freshness(options.freshness))
		throw input_error(
			'freshness must be pd, pw, pm, py or YYYY-MM-DDtoYYYY-MM-DD',
			provider,
		);
	if (options.country && !/^(?:[a-z]{2}|all)$/i.test(options.country))
		throw input_error(
			'country must be a two-letter country code or ALL',
			provider,
		);
};

/** Fields Brave returns on news, image and video results alike. */
export const brave_result_fields = {
	title: v.optional(v.string()),
	url: v.pipe(
		v.string(),
		v.check((value) => value.trim().length > 0),
	),
	description: v.optional(v.string()),
	age: v.optional(v.string()),
	page_age: v.optional(v.string()),
	meta_url: v.optional(
		v.object({
			hostname: v.optional(v.string()),
			favicon: v.optional(v.string()),
		}),
	),
	thumbnail: v.optional(v.object({ src: v.optional(v.string()) })),
};

export const validate_integer_range = (
	name: string,
	value: number | undefined,
	min: number,
	max: number,
	provider: string,
): void => {
	if (
		value !== undefined &&
		(!Number.isInteger(value) || value < min || value > max)
	)
		throw input_error(
			`${name} must be an integer between ${min} and ${max}`,
			provider,
		);
};

/** Copies the options that are set onto the query, in key order. */
export const set_query_params = <Key extends string>(
	params: URLSearchParams,
	options: { [K in Key]?: string | number | boolean },
	keys: Key[],
): void => {
	for (const key of keys) {
		const value = options[key];
		if (value || value === 0) params.set(key, String(value));
	}
};

export const brave_request = <
	TSchema extends v.GenericSchema,
	TResult,
>(
	provider: string,
	url: string,
	request: {
		api_key: string;
		timeout_ms: number;
		schema: TSchema;
		operation: string;
	},
	map: (data: v.InferOutput<TSchema>) => TResult,
): Promise<TResult> =>
	provider_json_request(
		provider,
		{
			url: `${config.search.brave.base_url}${url}`,
			headers: {
				Accept: 'application/json',
				'X-Subscription-Token': request.api_key,
			},
			timeout_ms: request.timeout_ms,
			schema: request.schema,
			operation: request.operation,
		},
		map,
	);
