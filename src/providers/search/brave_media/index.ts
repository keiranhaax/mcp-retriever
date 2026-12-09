import * as v from 'valibot';
import { SearchResult } from '../../../common/types.js';
import { input_error } from '../../../common/errors.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';
import {
	brave_request,
	brave_result_fields,
	set_query_params,
	validate_brave_filters,
	validate_integer_range,
} from '../brave/params.js';

// Brave image search knows only off and strict; video search also has
// moderate.
const SAFESEARCH = {
	images: ['off', 'strict'],
	videos: ['off', 'moderate', 'strict'],
} as const;

const brave_media_response_schema = v.object({
	results: v.array(
		v.object({
			...brave_result_fields,
			source: v.optional(v.string()),
			confidence: v.optional(v.string()),
			properties: v.optional(
				v.object({
					url: v.optional(v.string()),
					width: v.optional(v.number()),
					height: v.optional(v.number()),
				}),
			),
		}),
	),
});

export type BraveMediaType = 'images' | 'videos';

const DEFAULT_IMAGE_COUNT = 20;

export interface BraveMediaSearchOptions {
	query: string;
	type: BraveMediaType;
	count?: number;
	offset?: number;
	country?: string;
	search_lang?: string;
	safesearch?: string;
	freshness?: string;
}

export class BraveMediaSearchProvider {
	name = 'brave_media_search';
	description =
		'Search for images and videos via Brave Search. Images: up to 200 results from billions of indexed images with confidence scoring. Videos: up to 50 results with thumbnails and metadata. Supports SafeSearch filtering and country/language targeting.';

	async search(
		options: BraveMediaSearchOptions,
	): Promise<SearchResult[]> {
		validate_integer_range(
			'count',
			options.count,
			1,
			options.type === 'images' ? 200 : 50,
			this.name,
		);
		validate_integer_range('offset', options.offset, 0, 9, this.name);
		if (options.type === 'images') {
			if (options.offset !== undefined)
				throw input_error(
					'offset is only supported for video search',
					this.name,
				);
			if (options.freshness)
				throw input_error(
					'freshness is only supported for video search',
					this.name,
				);
		}
		const safesearch: readonly string[] = SAFESEARCH[options.type];
		if (
			options.safesearch &&
			!safesearch.includes(options.safesearch)
		)
			throw input_error(
				options.type === 'images'
					? 'safesearch for images must be off or strict'
					: 'safesearch for videos must be off, moderate or strict',
				this.name,
			);
		validate_brave_filters(options, this.name);
		const api_key = validate_api_key(
			config.search.brave_media.api_key,
			this.name,
		);

		const params = new URLSearchParams({
			q: options.query.trim(),
		});
		// An unsized image search gets a default page, not Brave's own.
		const count =
			options.count ??
			(options.type === 'images' ? DEFAULT_IMAGE_COUNT : undefined);
		// Images never reach here with an offset or freshness (refused
		// above), so one key list serves both types.
		set_query_params(params, { ...options, count }, [
			'count',
			'offset',
			'country',
			'search_lang',
			'safesearch',
			'freshness',
		]);

		const kind = options.type === 'images' ? 'images' : 'videos';
		return brave_request(
			this.name,
			`/${kind}/search?${params}`,
			{
				api_key,
				timeout_ms: config.search.brave_media.timeout,
				schema: brave_media_response_schema,
				operation: `search ${kind}`,
			},
			(response) =>
				response.results.map((result) =>
					kind === 'images'
						? this.image_result(result)
						: this.video_result(result),
				),
		);
	}

	private image_result(
		result: v.InferOutput<
			typeof brave_media_response_schema
		>['results'][number],
	): SearchResult {
		return {
			title: result.title || 'Untitled Image',
			url: result.url || result.properties?.url || '',
			snippet: [
				result.source ? `Source: ${result.source}` : '',
				result.properties?.width && result.properties?.height
					? `Dimensions: ${result.properties.width}x${result.properties.height}`
					: '',
				result.confidence ? `Relevance: ${result.confidence}` : '',
				// The image and thumbnail URLs are in metadata.
			]
				.filter(Boolean)
				.join('\n'),
			source_provider: this.name,
			metadata: {
				media_type: 'image',
				image_url: result.properties?.url,
				thumbnail_url: result.thumbnail?.src,
				width: result.properties?.width,
				height: result.properties?.height,
				confidence: result.confidence,
				source_hostname: result.meta_url?.hostname,
			},
		};
	}

	private video_result(
		result: v.InferOutput<
			typeof brave_media_response_schema
		>['results'][number],
	): SearchResult {
		return {
			title: result.title || 'Untitled Video',
			url: result.url || '',
			snippet: [
				result.description || '',
				result.age ? `Published: ${result.age}` : '',
				result.meta_url?.hostname
					? `Source: ${result.meta_url.hostname}`
					: '',
			]
				.filter(Boolean)
				.join('\n'),
			source_provider: this.name,
			metadata: {
				media_type: 'video',
				age: result.age,
				page_age: result.page_age,
				source_hostname: result.meta_url?.hostname,
				thumbnail: result.thumbnail?.src,
			},
		};
	}
}
