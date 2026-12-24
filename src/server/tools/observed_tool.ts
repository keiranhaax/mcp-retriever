import type { McpServer } from 'tmcp';
import type { GenericSchema, InferInput } from 'valibot';
import { run_call } from '../../common/invocation_metrics.js';

// Keep tmcp's schema inference at the registration site. The callback
// runs after input validation, including on local tools without a provider.
export const observed_tool = <
	S extends GenericSchema,
	O extends GenericSchema | undefined = undefined,
>(
	server: McpServer<GenericSchema>,
	...[definition, handler]: Parameters<typeof server.tool<S, O>>
) => {
	const invoke = (input: InferInput<S>) =>
		run_call(definition.name, () => handler(input));
	server.tool<S, O>(definition, invoke as typeof handler);
};
