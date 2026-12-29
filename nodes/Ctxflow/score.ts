/** Score → Create: one score for each item, on a turn or a trace that ctxflow has. */
import {
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type INodeExecutionData,
} from 'n8n-workflow';

import { apiError, failedWithError, itemError, type ItemError, withResult } from './items';
import { NO_CREDENTIAL, Server } from './send';
import { asArray, asNumber, asRecord, asString, asText } from './values';

/** The most that ctxflow takes in one request. */
const BATCH_SIZE = 100;

const VALUE_TYPES = new Map([
	['number', 'numberValue'],
	['like', 'likeValue'],
	['text', 'textValue'],
]);

interface Score {
	index: number;
	entry: IDataObject;
}

function required(context: IExecuteFunctions, index: number, value: string, label: string): string {
	if (value.trim() !== '') return value;
	throw new NodeOperationError(context.getNode(), `${label} is empty`, { itemIndex: index });
}

function readScore(context: IExecuteFunctions, index: number): Score {
	// An expression that fails must fail the item: without its Span ID, a score goes to the whole trace.
	const text = (name: string) => asText(context.getNodeParameter(name, index, ''));
	const traceId = required(context, index, text('traceId'), 'Trace ID');
	const field = required(context, index, text('scoreField'), 'Score Field');
	const valueType = text('valueType');
	const valueField = VALUE_TYPES.get(valueType);
	if (valueField === undefined) {
		throw new NodeOperationError(context.getNode(), 'Value Type is not number, like or text', {
			itemIndex: index,
		});
	}
	// As it is: ctxflow refuses a value of the wrong kind.
	const value = context.getNodeParameter(valueField, index);
	const optional = (name: string) => text(name) || undefined;
	return {
		index,
		entry: {
			traceId,
			spanId: optional('spanId'),
			field,
			[valueType]: value,
			comment: optional('scoreOptions.comment'),
			source: optional('scoreOptions.source') ?? 'end_user',
			author: optional('scoreOptions.author'),
		},
	};
}

/** Sends one batch; returns why each score of it was not stored, or `undefined`. */
async function sendBatch(
	context: IExecuteFunctions,
	server: Server | undefined,
	batch: Score[],
): Promise<Array<ItemError | undefined>> {
	const all = (reason: string, status?: number) =>
		batch.map(({ index }) => apiError(context, index, reason, status));
	if (!server) return all(NO_CREDENTIAL);
	const result = await server.json('POST', '/v1/scores', {
		scores: batch.map(({ entry }) => entry),
	});
	if ('failure' in result) return all(result.failure, result.status);
	if (asNumber(result.body.accepted) === undefined) {
		return all('The answer is not from ctxflow: check the Server URL');
	}
	const refused = new Map(
		asArray(result.body.errors)
			.map(asRecord)
			.map((error) => [
				asNumber(error.index),
				server.mask(asString(error.reason) ?? 'no reason given'),
			]),
	);
	return batch.map(({ index }, position) => {
		const reason = refused.get(position);
		return reason === undefined
			? undefined
			: new NodeOperationError(context.getNode(), `ctxflow refused the score: ${reason}`, {
					itemIndex: index,
				});
	});
}

export async function createScores(context: IExecuteFunctions): Promise<INodeExecutionData[]> {
	const items = context.getInputData();
	const errors: Array<ItemError | undefined> = items.map(() => undefined);
	const scores: Score[] = [];
	items.forEach((_, index) => {
		try {
			scores.push(readScore(context, index));
		} catch (error) {
			errors[index] = itemError(context, index, error);
		}
	});

	const server = scores.length > 0 ? await Server.open(context) : undefined;
	for (let start = 0; start < scores.length; start += BATCH_SIZE) {
		const batch = scores.slice(start, start + BATCH_SIZE);
		const failures = await sendBatch(context, server, batch);
		batch.forEach(({ index }, position) => (errors[index] = failures[position]));
	}

	const byItem = new Map(scores.map((score) => [score.index, score]));
	return items.map((item, index) => {
		const error = errors[index];
		if (error) return failedWithError(context, index, error);
		return withResult(item, index, {
			...asRecord(item.json.ctxflow),
			score: { field: byItem.get(index)?.entry.field, sent: true },
		});
	});
}
