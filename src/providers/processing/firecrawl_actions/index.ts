import * as v from 'valibot';
import {
	count_words,
	terminal_error,
} from '../../../common/provider_request.js';
import { handle_provider_error } from '../../../common/errors.js';
import {
	firecrawl_credits,
	make_firecrawl_request,
	record_firecrawl_credits,
	single_firecrawl_url,
	validate_firecrawl_response,
} from '../../../common/firecrawl_utils.js';
import { retry_with_backoff } from '../../../common/retry.js';
import {
	ProcessingProvider,
	ProcessingResult,
} from '../../../common/types.js';
import { validate_api_key } from '../../../common/validation.js';
import { config } from '../../../config/env.js';

const firecrawl_actions_response_schema = v.object({
	success: v.boolean(),
	data: v.optional(
		v.object({
			markdown: v.optional(v.string()),
			html: v.optional(v.string()),
			rawHtml: v.optional(v.string()),
			screenshot: v.optional(v.string()),
			actions: v.optional(
				v.object({
					screenshots: v.optional(v.array(v.string())),
				}),
			),
			metadata: v.optional(v.record(v.string(), v.unknown())),
		}),
	),
	creditsUsed: v.optional(v.unknown()),
	error: v.optional(v.string()),
});

type Action =
	| { type: 'wait'; milliseconds: number }
	| { type: 'scroll'; direction: 'down' }
	| { type: 'click'; selector: string };

const describe_action = (action: Action) => {
	switch (action.type) {
		case 'click':
			return `Click on ${action.selector}`;
		case 'scroll':
			return `Scroll ${action.direction}`;
		case 'wait':
			return `Wait for ${action.milliseconds}ms`;
	}
};

export interface FirecrawlActionsOptions {
	/** Also request a page screenshot; costs extra latency and credits. */
	screenshot?: boolean;
}

// Playwright locator syntax; jQuery's `:contains()` is not supported.
const expand_more_selector = [
	'button:has-text("Read more")',
	'button:has-text("Show more")',
	'a:has-text("Read more")',
	'a:has-text("Show more")',
].join(', ');

export class FirecrawlActionsProvider implements ProcessingProvider {
	name = 'firecrawl_actions';
	description =
		'Support for page interactions (clicking, scrolling, etc.) before extraction for dynamic content using Firecrawl. Enables extraction from JavaScript-heavy sites, single-page applications, and content behind user interactions. Best for accessing content that requires navigation, form filling, or other interactions.';

	async process_content(
		url: string | string[],
		extract_depth: 'basic' | 'advanced' = 'basic',
		options?: Record<string, unknown>,
	): Promise<ProcessingResult> {
		const with_screenshot =
			(options as FirecrawlActionsOptions | undefined)?.screenshot ===
			true;
		// Actions works with a single URL
		const actions_url = single_firecrawl_url(url, this.name);

		const actions_request = async () => {
			const api_key = validate_api_key(
				config.processing.firecrawl_actions.api_key,
				this.name,
			);

			// What the response reports; an empty page was billed too.
			let credits: number | undefined;
			try {
				// Define actions based on extract_depth
				// For basic, we'll just scroll down once to load more content
				// For advanced, we'll perform more complex interactions
				const actions: Action[] =
					extract_depth === 'advanced'
						? [
								{ type: 'wait', milliseconds: 2000 },
								{ type: 'scroll', direction: 'down' },
								{ type: 'wait', milliseconds: 1000 },
								{ type: 'scroll', direction: 'down' },
								{ type: 'wait', milliseconds: 1000 },
								{ type: 'click', selector: expand_more_selector },
								{ type: 'wait', milliseconds: 2000 },
							]
						: [
								{ type: 'wait', milliseconds: 2000 },
								{ type: 'scroll', direction: 'down' },
								{ type: 'wait', milliseconds: 1000 },
							];

				// Start the actions
				const actions_data = await make_firecrawl_request(
					this.name,
					config.processing.firecrawl_actions.base_url,
					api_key,
					{
						url: actions_url,
						// Screenshots are opt-in: they add credits and a blob to
						// every result while the content path only uses markdown.
						formats: with_screenshot
							? ['markdown', 'screenshot']
							: ['markdown'],
						actions: actions,
					},
					config.processing.firecrawl_actions.timeout,
					firecrawl_actions_response_schema,
				);

				validate_firecrawl_response(
					actions_data,
					this.name,
					'Error performing actions',
				);
				credits =
					firecrawl_credits(actions_data) ??
					firecrawl_credits(actions_data.data);

				// Check if we have data
				if (!actions_data.data) {
					throw terminal_error(
						'No data returned from API',
						this.name,
						{ cause: 'no_content' },
					);
				}

				// Check if we have content
				if (
					!actions_data.data.markdown &&
					!actions_data.data.html &&
					!actions_data.data.rawHtml &&
					!actions_data.data.screenshot &&
					!actions_data.data.actions?.screenshots?.length
				) {
					throw terminal_error(
						'No content extracted after performing actions',
						this.name,
						{ cause: 'no_content' },
					);
				}

				// Prefer markdown, fallback to HTML, then rawHtml
				const content =
					actions_data.data.markdown ||
					actions_data.data.html ||
					actions_data.data.rawHtml ||
					'';

				// Add information about the actions performed
				const actions_description =
					`# Content from ${actions_url} after interactions\n\n` +
					`The following actions were performed before extraction:\n\n` +
					actions
						.map(
							(action, index) =>
								`${index + 1}. ${describe_action(action)}`,
						)
						.join('\n') +
					'\n\n---\n\n' +
					content;

				// Create a single raw_content entry
				const raw_contents = [
					{
						url: actions_url,
						content: actions_description,
					},
				];

				// Calculate word count
				const word_count = count_words(actions_description);

				const result: ProcessingResult = {
					content: actions_description,
					raw_contents,
					metadata: {
						title: `Content from ${actions_url} after interactions`,
						word_count,
						urls_processed: 1,
						successful_extractions: 1,
						extract_depth,
						screenshot: actions_data.data.screenshot,
						screenshots: actions_data.data.actions?.screenshots,
					},
					source_provider: this.name,
				};
				record_firecrawl_credits(result, this.name, credits);
				return result;
			} catch (error) {
				try {
					handle_provider_error(error, this.name, 'perform actions');
				} catch (typed) {
					record_firecrawl_credits(typed, this.name, credits);
					throw typed;
				}
			}
		};

		return retry_with_backoff(actions_request, { max_retries: 0 });
	}
}
