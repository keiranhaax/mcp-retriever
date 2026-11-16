// Types for sync-server-json.mjs so the offline tests under src/ can
// import it without enabling JavaScript compilation for the project.

export declare const sync_server_json: (
	server_text: string,
	pkg: { name: string; version: string },
) => string;
