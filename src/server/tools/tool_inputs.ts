import * as v from 'valibot';
import { ErrorType, ProviderError } from '../../common/types.js';

/**
 * Building blocks the tool modules share: field builders that expand
 * to the exact valibot pipe the schemas spelled out by hand, so the
 * JSON schema clients see does not change, and the invalid-input error.
 */

/** An optional integer field with inclusive bounds. */
export const optional_integer = (
	min: number,
	max: number,
	description: string,
) =>
	v.optional(
		v.pipe(
			v.number(),
			v.integer(),
			v.minValue(min),
			v.maxValue(max),
			v.description(description),
		),
	);

/** An optional integer field that has a default value. */
export const defaulted_integer = (
	min: number,
	max: number,
	value: number,
	description: string,
) =>
	v.optional(
		v.pipe(
			v.number(),
			v.integer(),
			v.minValue(min),
			v.maxValue(max),
			v.description(description),
		),
		value,
	);

/** An optional boolean field. */
export const optional_boolean = (description: string) =>
	v.optional(v.pipe(v.boolean(), v.description(description)));

/** An optional string field with a length cap. */
export const optional_text = (max: number, description: string) =>
	v.optional(
		v.pipe(v.string(), v.maxLength(max), v.description(description)),
	);

/** An optional list of up to 50 domain names (253 characters each). */
export const optional_domain_list = (description: string) =>
	v.optional(
		v.pipe(
			v.array(v.pipe(v.string(), v.maxLength(253))),
			v.maxLength(50),
			v.description(description),
		),
	);

/** An optional field of any non-piped schema, with its description. */
export const optional_described = <
	const TSchema extends v.GenericSchema,
>(
	schema: TSchema,
	description: string,
) => v.optional(v.pipe(schema, v.description(description)));

/**
 * A refused input. Unlike `input_error` it is not marked public, so
 * only the messages the error layer allow-lists reach the client.
 */
export const invalid_input = (
	message: string,
	provider: string,
	details?: ConstructorParameters<typeof ProviderError>[3],
) =>
	new ProviderError(
		ErrorType.INVALID_INPUT,
		message,
		provider,
		details,
	);
