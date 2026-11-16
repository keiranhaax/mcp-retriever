// Types for live-settings.mjs so the offline tests under src/ can
// import it without enabling JavaScript compilation for the project.

export declare const LIVE_PROVIDER_RULES: Readonly<
	Record<string, string>
>;

export declare const live_provider_problem: (
	provider: string,
) => string | undefined;

export declare const live_credential: (
	credentials: Readonly<Record<string, string | undefined>>,
	names: readonly string[],
) => string | undefined;

export declare const SPEND_CAP_NOTICE: string;
