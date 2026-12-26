export const tool_descriptions = {
	web_search:
		'Search links. Brave supports operators, Exa semantic queries, Tavily fast mode and Context.dev highlights.',
	github_search:
		'Search GitHub code, repositories or users. For a file at a tag or commit use search_type=file, query=owner/repo, path and ref.',
	ai_search:
		'Answer/Research: synthesized answers from Exa, Tavily, Linkup, or Context.dev; Brave Answers provides plain-text grounding without inline citations.',
	web_extract:
		'Advanced extraction. Firecrawl actions, crawl or custom formats, Exa similar pages, Tavily extraction and Context.dev highlights.',
	brave_llm_context:
		'Get Brave grounding passages for a query when links alone lack context.',
	brave_news_search:
		'Search recent Brave news by freshness, country and language.',
	brave_media_search:
		'Search Brave images or videos with locale and SafeSearch filters.',
	firecrawl_agent:
		'Credit-sensitive Firecrawl task (default cap 100 credits, or the operator ceiling if lower). Each start bills a new job. Use job_id for status or cancel.',
	context_web_extract:
		'Context.dev Web scraping, screenshots, crawl, sitemap, topic map or search with optional highlights.',
	context_brand_intel:
		'Context.dev brand data, logos and company matches by domain, name or ticker.',
	context_styleguide:
		'Context.dev design and fonts for a URL or domain.',
	context_classify:
		'Context.dev business classification by NAICS, SIC or EIC.',
	context_transaction_identify:
		'Context.dev transactions. Identify the company behind a card or bank descriptor.',
	context_news:
		'Context.dev news by query or company, with publisher and date filters and cursor pagination.',
} as const;

export const describe_ai_search = (
	provider_names: string[],
): string => {
	const available = new Set(provider_names);
	const hints: string[] = [];
	if (
		available.has('exa_answer') &&
		available.has('exa_deep_research')
	) {
		hints.push('Exa for fast or deep research');
	} else if (available.has('exa_answer')) {
		hints.push('Exa for fast answers');
	} else if (available.has('exa_deep_research')) {
		hints.push('Exa for deep research');
	}
	if (available.has('brave_answers')) {
		hints.push('Brave Answers for plain-text grounded answers');
	}
	if (available.has('tavily_research')) {
		hints.push(
			'Tavily for research; use action=status with request_id to resume without creating another paid job',
		);
	}
	if (available.has('linkup')) {
		hints.push('Linkup for sourced answers');
	}
	if (available.has('context_answers')) {
		hints.push(
			'Context.dev Answers for researched JSON with source URLs (context_mode fast=10 credits, ultra=100)',
		);
	}
	const use = hints.length ? ` Use ${hints.join(', ')}.` : '';
	return `Answer/Research: get synthesized answers; citation availability depends on the provider.${use}`;
};
