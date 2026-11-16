import { input_error } from '../../../common/errors.js';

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
