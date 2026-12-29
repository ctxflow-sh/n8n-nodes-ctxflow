/** Prompt → Get: the text of the live version of a prompt that is managed in ctxflow. */
import { createHash, randomUUID } from 'node:crypto';
import { NodeOperationError, type IExecuteFunctions, type INodeExecutionData } from 'n8n-workflow';

import { apiError, failedWithError, itemError, withResult } from './items';
import { Parameters } from './parameters';
import { NO_CREDENTIAL, Server } from './send';
import { asArray, asNumber, asRecord, asString, asText } from './values';

const NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const VARIABLE = /\{\{[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*\}\}/g;
const MAX_VERSION = 2_147_483_647;

interface Variant {
	version: number;
	weight: number;
	text: string;
}

interface Published {
	seed: string;
	/** By ascending version; the weights sum 100. */
	variants: Variant[];
}

type Download = Published | { failure: string; status?: number };

function wholeNumber(value: unknown, max: number): number | undefined {
	const number = asNumber(value);
	return number !== undefined && Number.isInteger(number) && number >= 1 && number <= max
		? number
		: undefined;
}

function readPublished(body: Record<string, unknown>): Published | undefined {
	const { seed } = body;
	const variants = asArray(body.variants)
		.map(asRecord)
		.flatMap(({ version, weight, text }) => {
			const variant = {
				version: wholeNumber(version, MAX_VERSION),
				weight: wholeNumber(weight, 100),
				text: typeof text === 'string' ? text : undefined,
			};
			return variant.version && variant.weight && variant.text !== undefined
				? [{ version: variant.version, weight: variant.weight, text: variant.text }]
				: [];
		})
		.sort((a, b) => a.version - b.version);
	const valid =
		typeof seed === 'string' &&
		variants.length === asArray(body.variants).length &&
		new Set(variants.map((variant) => variant.version)).size === variants.length &&
		variants.reduce((sum, variant) => sum + variant.weight, 0) === 100;
	return valid ? { seed, variants } : undefined;
}

async function download(server: Server | undefined, name: string): Promise<Download> {
	if (!server) return { failure: NO_CREDENTIAL };
	const result = await server.json('GET', `/v1/prompts/${name}`);
	if ('failure' in result) {
		return result.status === 404
			? { failure: 'ctxflow has no published prompt with this name (HTTP 404)', status: 404 }
			: result;
	}
	return readPublished(result.body) ?? { failure: 'The answer of ctxflow is not a valid prompt' };
}

/** The same choice as the ctxflow SDKs, so that a conversation gets one version everywhere. */
function choose({ seed, variants }: Published, key: string): Variant {
	const bucket = createHash('sha256').update(`${seed}:${key}`).digest().readUInt32BE(0) % 100;
	let sum = 0;
	// The weights sum 100, so one variant is past the bucket.
	return variants.find((variant) => (sum += variant.weight) > bucket) ?? variants[0];
}

/** One pass: what a value holds is never expanded. */
function render(
	context: IExecuteFunctions,
	itemIndex: number,
	text: string,
	values: Map<string, string>,
): string {
	return text.replace(VARIABLE, (_, variable: string) => {
		const value = values.get(variable);
		if (value !== undefined) return value;
		throw new NodeOperationError(
			context.getNode(),
			`The prompt needs a value for the variable "${variable}": add it under Variables`,
			{ itemIndex },
		);
	});
}

function readVariables(context: IExecuteFunctions, itemIndex: number): Map<string, string> {
	const entries = asArray(context.getNodeParameter('variables.values', itemIndex, [])).map(
		asRecord,
	);
	return new Map(
		entries.flatMap(({ name, value }): Array<[string, string]> => {
			const variable = asString(name);
			return variable === undefined || value === undefined || value === null
				? []
				: [[variable.trim(), asText(value)]];
		}),
	);
}

export async function getPrompts(context: IExecuteFunctions): Promise<INodeExecutionData[]> {
	const server = await Server.open(context);
	const downloads = new Map<string, Download>();
	const output: INodeExecutionData[] = [];

	for (const [index, item] of context.getInputData().entries()) {
		try {
			const parameters = new Parameters(context, index);
			const name = parameters.text('promptName').trim();
			if (!NAME.test(name)) {
				throw new NodeOperationError(
					context.getNode(),
					name === ''
						? 'Prompt Name is empty'
						: 'Prompt Name can only hold lower case letters, digits, ".", "_" and "-"',
					{ itemIndex: index },
				);
			}
			const key = parameters.optionalText('promptKey', 'Conversation ID');
			const fallback = parameters.text('promptOptions.fallbackText');
			const values = readVariables(context, index);

			const published = downloads.get(name) ?? (await download(server, name));
			downloads.set(name, published);
			let variant: { version: number | null; text: string };
			if ('failure' in published) {
				const reason = `The prompt "${name}" could not be downloaded. ${published.failure}`;
				if (fallback === '') throw apiError(context, index, reason, published.status);
				parameters.warnings.push(`The fallback text is used. ${reason}`);
				variant = { version: null, text: fallback };
			} else {
				variant = choose(published, key === '' ? randomUUID() : key);
			}

			const text = render(context, index, variant.text, values);
			const { warnings } = parameters;
			output.push(
				withResult(item, index, {
					...asRecord(item.json.ctxflow),
					prompt: { name, version: variant.version, text },
					...(warnings.length > 0 && { warning: warnings.join('; ') }),
				}),
			);
		} catch (error) {
			output.push(failedWithError(context, index, itemError(context, index, error)));
		}
	}
	return output;
}
