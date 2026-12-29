/** What the items of model calls and tool calls say. */
import { textHash } from './textHash';
import { asArray, asRecord, asString, asText, isRecord, parseJson } from './values';

/** The result of a tool call from the JSON of its output items. */
export function toolResult(items: unknown[]): unknown {
	if (items.length !== 1) return items.length === 0 ? undefined : items;
	const item = asRecord(items[0]);
	const keys = Object.keys(item);
	if (keys.length !== 1 || (keys[0] !== 'response' && keys[0] !== 'output')) return items[0];
	const value = item[keys[0]];
	// An AI Agent Tool can give its answer as `[{ output }]`.
	const [only, ...more] = asArray(value);
	const isAnswer = more.length === 0 && Object.keys(asRecord(only)).join() === 'output';
	return isAnswer ? asRecord(only).output : value;
}

/** The arguments of a tool call, without the tool name that n8n adds for toolkit tools. */
export function toolArguments(input: unknown, toolName: string): unknown {
	if (!isRecord(input) || input.tool !== toolName) return input;
	return Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'tool'));
}

export function messagesText(input: unknown): string {
	return asArray(asRecord(input).messages).map(asText).join('\n');
}

export function generationText(json: unknown): string {
	return asArray(asRecord(asRecord(json).response).generations)
		.flatMap(asArray)
		.map((generation) => asString(asRecord(generation).text) ?? '')
		.filter((text) => text !== '')
		.join('\n');
}

function documentId(value: unknown): string {
	if (typeof value === 'string') return value;
	return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '';
}

export interface RetrievedItems {
	ids: string[];
	hashes: string[];
	metadata: string[];
}

/** The documents of the result of a vector store tool: one JSON text for each document. */
export function retrievedItems(result: unknown, idField: string): RetrievedItems {
	const items: RetrievedItems = { ids: [], hashes: [], metadata: [] };
	for (const block of asArray(result)) {
		const document = parseJson(asString(asRecord(block).text) ?? '');
		if (!isRecord(document) || typeof document.pageContent !== 'string') continue;
		const id = documentId(asRecord(document.metadata)[idField]);
		items.ids.push(id);
		items.hashes.push(textHash(document.pageContent));
		items.metadata.push(JSON.stringify(id === '' ? {} : { 'ctxflow.source_id': id }));
	}
	return items;
}
