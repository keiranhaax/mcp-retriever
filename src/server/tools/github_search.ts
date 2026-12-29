import { McpServer } from 'tmcp';
import type { GenericSchema } from 'valibot';
import * as v from 'valibot';
import { input_error } from '../../common/errors.js';
import { is_api_key_valid } from '../../common/validation.js';
import { config } from '../../config/env.js';
import { GitHubSearchProvider } from '../../providers/search/github/index.js';
import { MAX_FILE_BYTES } from '../../providers/search/github/pinned.js';
import {
	define_legacy_tool,
	read_only_annotations,
} from './define_tool.js';
import { tool_descriptions } from './descriptions.js';
import {
	optional_described,
	optional_integer,
	optional_text,
} from './tool_inputs.js';

let provider: GitHubSearchProvider | undefined;

export const initialize_github_search = (): boolean => {
	if (is_api_key_valid(config.search.github.api_key, 'github')) {
		provider = new GitHubSearchProvider();
		return true;
	}
	provider = undefined;
	return false;
};

export const get_available = () => (provider ? ['github'] : []);

export const register_github_search = (
	server: McpServer<GenericSchema>,
) => {
	if (!provider) return;

	define_legacy_tool(
		server,
		{
			name: 'github_search',
			description: tool_descriptions.github_search,
			annotations: read_only_annotations,
			category: 'search',
			provider: 'github',
			schema: v.object({
				query: v.pipe(
					v.string(),
					v.minLength(1),
					// GitHub allows 256 characters of text plus qualifiers.
					v.maxLength(4096),
					v.description('Search query or owner/repo for file'),
				),
				search_type: optional_described(
					v.picklist(['code', 'repositories', 'users', 'file']),
					'What to search for (default: code)',
				),
				limit: optional_integer(
					1,
					100,
					'Maximum number of results (default: 10)',
				),
				sort: optional_described(
					v.picklist(['stars', 'forks', 'updated']),
					'Sort order (repositories only)',
				),
				path: optional_text(
					1024,
					'Repository path (required for file)',
				),
				ref: optional_text(
					256,
					'Exact tag or full commit SHA (required for file)',
				),
				start_line: optional_integer(
					1,
					MAX_FILE_BYTES,
					'File only, first line (default 1)',
				),
				end_line: optional_integer(
					1,
					MAX_FILE_BYTES,
					'File only, inclusive last line (up to 200 lines)',
				),
			}),
		},
		async ({
			query,
			search_type = 'code',
			limit,
			sort,
			path,
			ref,
			start_line,
			end_line,
		}) => {
			if (search_type === 'file') {
				if (
					!path ||
					!ref ||
					limit !== undefined ||
					sort !== undefined
				)
					throw input_error(
						'File reads require path and ref and do not accept limit or sort',
						'github',
					);
				return provider!.read_file({
					repository: query,
					path,
					ref,
					start_line,
					end_line,
				});
			}
			if (
				path !== undefined ||
				ref !== undefined ||
				start_line !== undefined ||
				end_line !== undefined
			)
				throw input_error(
					'path, ref, start_line and end_line require search_type=file',
					'github',
				);
			if (sort !== undefined && search_type !== 'repositories')
				throw input_error(
					'sort is only supported for repository search',
					'github',
				);
			switch (search_type) {
				case 'code':
					return provider!.search_code({ query, limit });
				case 'repositories':
					return provider!.search_repositories({
						query,
						limit,
						sort,
					} as any);
				case 'users':
					return provider!.search_users({ query, limit });
			}
		},
	);
};
