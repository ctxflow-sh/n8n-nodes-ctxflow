/**
 * Turn → Link: one span for each agent run in the trace that n8n exports, with the conversation and
 * the user. ctxflow gives a turn the ones of the span that holds it in time.
 */
import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import { rangeOf, type CallGraph, type Range } from './callGraph';
import {
	agentNodeName,
	DID_NOT_RUN,
	failedItem,
	findAgentRun,
	hintNotSent,
	notAnAgent,
	withResult,
} from './items';
import { encodeSpan, newSpanId } from './otlp';
import { Parameters } from './parameters';
import type { NodeRun } from './runData';
import { NO_CREDENTIAL, Server } from './send';
import { asString } from './values';

const MARGIN_MS = 5;

const NO_TIME = 'The time of the AI Agent run is not known: nothing is linked';
const NOTHING_TO_LINK = 'Conversation ID and End User ID are empty: there is nothing to link';
const UNSEEN =
	'The AI Agent ran for items that the ctxflow node does not see: nothing is linked, so that the turn of one customer does not get the ids of another. Put the ctxflow node before the node that drops items, or loop over the items';
const DIFFERENT =
	'Items of one AI Agent run have different conversations or users: nothing is linked. Loop over the items to link each one';
const NO_TRACE =
	'n8n does not export a trace of this execution: nothing is linked. Use Record, or enable the OpenTelemetry export of n8n with its outbound trace headers. By default n8n exports only production executions, not manual runs';
const NOT_SAMPLED = 'n8n did not sample the trace of this execution: nothing is linked';

const TRACEPARENT = /^00-(?!0{32})([0-9a-f]{32})-(?!0{16})([0-9a-f]{16})-([0-9a-f]{2})$/;

interface Entry {
	index: number;
	conversationId: string;
	endUserId: string;
	warnings: string[];
	/** The index of the item among the input items of the agent run, when it is known. */
	item?: number;
}

/** The items of one agent run that the node sees. */
interface Link {
	range: Range;
	/** How many items the agent run had. */
	itemCount: number;
	entries: Entry[];
}

/** The trace of the execution and the span of this node in it. */
interface NodeTrace {
	traceId: string;
	spanId: string;
}

/** The position, among all node runs, of the first one of an agent run and of what it called. */
function firstOrder(graph: CallGraph, run: NodeRun): number {
	return Math.min(run.order, ...graph.analyze(run).called.map((child) => firstOrder(graph, child)));
}

/**
 * An interval that holds the span that n8n writes for the agent run. An agent that went on after its
 * tools keeps only its last start in the run data, so the interval starts where the node before it
 * ended. The margin covers the run data, which counts in whole milliseconds.
 */
function linkRange(graph: CallGraph, run: NodeRun): Range {
	const { startMs, endMs } = graph.analyze(run).range;
	const before = graph.data.mainRunBefore(firstOrder(graph, run));
	return {
		startMs: Math.min(startMs, before ? rangeOf(before).endMs : startMs) - MARGIN_MS,
		endMs: endMs + MARGIN_MS,
	};
}

interface LinkedRun {
	run: NodeRun;
	range: Range;
	itemCount: number;
	item?: number;
}

/** The agent run behind an item with its time, or why the item cannot be linked. */
function agentRunOf(
	context: IExecuteFunctions,
	graph: CallGraph | undefined,
	parameters: Parameters,
	itemIndex: number,
): LinkedRun | string {
	const agentName = agentNodeName(context, graph, parameters, itemIndex);
	if (agentName === undefined) return DID_NOT_RUN;
	const other = notAnAgent(context, agentName);
	if (other !== undefined) return other;
	try {
		const agent = graph && findAgentRun(context, graph, agentName, itemIndex);
		if (typeof agent === 'string') return agent;
		if (agent) {
			const { run, itemCount, itemIndex: item } = agent;
			return { run, range: linkRange(agent.graph, run), itemCount, item };
		}
	} catch {
		// The run data has a shape that cannot be read.
	}
	return NO_TIME;
}

/** Why the items of a run are not linked, or `undefined`. */
function refusal({ entries, itemCount }: Link): string | undefined {
	const seen = new Set(entries.flatMap(({ item }) => (item === undefined ? [] : [item])));
	if (seen.size < itemCount) return UNSEEN;
	const [first] = entries;
	const same = entries.every(
		(entry) => entry.conversationId === first.conversationId && entry.endUserId === first.endUserId,
	);
	if (!same) return DIFFERENT;
	return first.conversationId === '' && first.endUserId === '' ? NOTHING_TO_LINK : undefined;
}

/**
 * The trace that n8n exports, from the `traceparent` that it writes into the headers of a request,
 * or why there is none.
 */
async function nodeTrace(server: Server): Promise<NodeTrace | string> {
	const headers: IDataObject = {};
	const failure = await server.whoAmI(headers);
	if (failure !== undefined) return failure;
	const match = TRACEPARENT.exec(asString(headers.traceparent) ?? '');
	if (!match) return NO_TRACE;
	const [, traceId, spanId, flags] = match;
	return parseInt(flags, 16) % 2 === 1 ? { traceId, spanId } : NOT_SAMPLED;
}

function linkSpan(trace: NodeTrace, spanId: string, { range, entries }: Link): IDataObject {
	const [{ conversationId, endUserId }] = entries;
	return encodeSpan({
		traceId: trace.traceId,
		spanId,
		parentSpanId: trace.spanId,
		name: 'link turn',
		...range,
		attributes: {
			'ctxflow.conversation.id': conversationId,
			'ctxflow.end_user.id': endUserId,
		},
	});
}

/** Sends one span for each link, all in the trace of n8n, and returns what each item gets. */
async function send(
	context: IExecuteFunctions,
	links: Link[],
): Promise<Array<{ entry: Entry; result: IDataObject }>> {
	if (links.length === 0) return [];
	const server = await Server.open(context);
	const trace = server ? await nodeTrace(server) : NO_CREDENTIAL;
	const spanIds = links.map(() => newSpanId());
	let failures: Array<string | undefined>;
	if (!server || typeof trace === 'string') {
		const reason = typeof trace === 'string' ? trace : NO_CREDENTIAL;
		failures = links.map(() => reason);
	} else {
		failures = await server.send(links.map((entry, at) => [linkSpan(trace, spanIds[at], entry)]));
	}
	hintNotSent(context, failures, 'links');

	return links.flatMap(({ entries }, at) =>
		entries.map((entry) => {
			const failure = failures[at];
			const warnings = failure === undefined ? entry.warnings : [failure, ...entry.warnings];
			const ids = typeof trace === 'string' ? {} : { traceId: trace.traceId, spanId: spanIds[at] };
			return {
				entry,
				result: {
					...ids,
					sent: failure === undefined,
					...(warnings.length > 0 && { warning: warnings.join('; ') }),
				},
			};
		}),
	);
}

export async function link(
	context: IExecuteFunctions,
	graph: CallGraph | undefined,
): Promise<INodeExecutionData[]> {
	const items = context.getInputData();
	const output: INodeExecutionData[] = [];
	const links = new Map<NodeRun, Link>();
	const skip = (index: number, warnings: string[]) => {
		output[index] = withResult(items[index], index, { sent: false, warning: warnings.join('; ') });
	};

	for (let index = 0; index < items.length; index++) {
		try {
			const parameters = new Parameters(context, index);
			const agent = agentRunOf(context, graph, parameters, index);
			if (typeof agent === 'string') {
				skip(index, [agent]);
				continue;
			}
			const entry = {
				index,
				conversationId: parameters.optionalText('conversationId', 'Conversation ID'),
				endUserId: parameters.optionalText('options.endUserId', 'End User ID'),
				warnings: parameters.warnings,
				item: agent.item,
			};
			const known = links.get(agent.run);
			if (known) known.entries.push(entry);
			else {
				const { range, itemCount } = agent;
				links.set(agent.run, { range, itemCount, entries: [entry] });
			}
		} catch (error) {
			const what = 'The turn could not be linked';
			output[index] = failedItem(context, items[index], index, error, what);
		}
	}

	const linked: Link[] = [];
	for (const each of links.values()) {
		const reason = refusal(each);
		if (reason === undefined) linked.push(each);
		else for (const entry of each.entries) skip(entry.index, [reason, ...entry.warnings]);
	}
	for (const { entry, result } of await send(context, linked)) {
		output[entry.index] = withResult(items[entry.index], entry.index, result);
	}
	return output;
}
