/** Spans and their OTLP/JSON encoding. Nothing here knows about turns. */
import { randomBytes } from 'node:crypto';
import type { IDataObject } from 'n8n-workflow';

export type AttributeValue = string | number | string[];

export interface Span {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	startMs: number;
	endMs: number;
	/** Empty values are not sent. */
	attributes: Record<string, AttributeValue | undefined>;
	error?: { type: string; message?: string };
}

export function newTraceId(): string {
	return randomBytes(16).toString('hex');
}

export function newSpanId(): string {
	return randomBytes(8).toString('hex');
}

function nanos(ms: number): string {
	return `${Math.round(ms)}000000`;
}

function anyValue(value: AttributeValue): IDataObject {
	if (typeof value === 'number') return { intValue: String(value) };
	if (typeof value === 'string') return { stringValue: value };
	return { arrayValue: { values: value.map((stringValue) => ({ stringValue })) } };
}

function keyValues(attributes: Span['attributes']): IDataObject[] {
	return Object.entries(attributes).flatMap(([key, value]) =>
		value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
			? []
			: [{ key, value: anyValue(value) }],
	);
}

export function encodeSpan(span: Span): IDataObject {
	const { error } = span;
	return {
		traceId: span.traceId,
		spanId: span.spanId,
		parentSpanId: span.parentSpanId,
		name: span.name,
		kind: 1,
		startTimeUnixNano: nanos(span.startMs),
		endTimeUnixNano: nanos(span.endMs),
		attributes: keyValues({ ...span.attributes, 'error.type': error?.type }),
		status: error ? { code: 2, message: error.message } : { code: 1 },
	};
}

export function traceRequest(
	spans: IDataObject[],
	serviceName: string,
	scope: { name: string; version: string },
): IDataObject {
	return {
		resourceSpans: [
			{
				resource: { attributes: keyValues({ 'service.name': serviceName }) },
				scopeSpans: [{ scope, spans }],
			},
		],
	};
}

/**
 * Groups of consecutive entries whose JSON stays under `maxBytes`. An entry is never split: one that
 * is larger than the limit is alone in its group.
 */
export function groupBySize(entries: IDataObject[][], maxBytes: number): number[][] {
	const groups: number[][] = [];
	let size = 0;
	entries.forEach((entry, index) => {
		const bytes = Buffer.byteLength(JSON.stringify(entry));
		const group = groups[groups.length - 1];
		if (group === undefined || size + bytes > maxBytes) {
			groups.push([index]);
			size = bytes;
		} else {
			group.push(index);
			size += bytes;
		}
	});
	return groups;
}
