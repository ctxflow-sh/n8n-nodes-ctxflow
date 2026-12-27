/**
 * Reader of the run data of the execution. n8n does not document it and does not type it on the
 * node context, so everything here starts as `unknown`. No other module knows its shape.
 */
import type { IExecuteFunctions, ISourceData } from 'n8n-workflow';

import { asArray, asNumber, asRecord, asString, isRecord } from './values';

export type RunKind = 'model' | 'tool' | 'other';

export interface RunError {
	name: string;
	message: string;
}

/** A tool call the agent asked for, as far as the agent run describes it. */
export interface ToolCall {
	callId?: string;
	toolName?: string;
	itemIndex?: number;
}

/** A tool call of an earlier step of the agent; n8n does not say which node run served it. */
export interface EarlierToolCall extends ToolCall {
	input: unknown;
}

export interface NodeRun {
	node: string;
	run: number;
	kind: RunKind;
	startMs: number;
	durationMs: number;
	/** Position of the run among all the node runs of the execution. */
	order: number;
	/** The run stopped for its tools and went on, as an agent does. */
	resumed: boolean;
	/** The node run that fed or called this one. */
	source?: { node: string; run: number };
	error?: RunError;
	/** JSON of the items a sub-node was called with. */
	input: unknown[];
	/** Items of all the outputs, each `{ json, pairedItem }`. */
	output: unknown[];
	tracing: Record<string, unknown>;
	/** Tool calls of the last step of an agent, by `toolRunKey`. */
	toolCalls: Map<string, ToolCall>;
	earlierToolCalls: EarlierToolCall[];
}

export function toolRunKey(node: string, run: number): string {
	return `${run}:${node}`;
}

const MODEL = 'ai_languageModel';
const TOOL = 'ai_tool';

function itemsOf(connections: unknown): unknown[] {
	return Object.values(asRecord(connections)).flatMap((outputs) =>
		asArray(outputs).flatMap(asArray),
	);
}

function readToolCall(action: Record<string, unknown>, metadata: unknown): ToolCall {
	const details = asRecord(metadata);
	return {
		callId: asString(action.id) ?? asString(action.toolCallId),
		toolName: asString(details.toolName) ?? asString(action.tool),
		itemIndex: asNumber(details.itemIndex),
	};
}

function readRun(node: string, run: number, value: unknown): NodeRun | undefined {
	if (!isRecord(value)) return undefined;
	const startMs = asNumber(value.startTime);
	const durationMs = asNumber(value.executionTime);
	if (startMs === undefined || durationMs === undefined) return undefined;

	const data = asRecord(value.data);
	const inputOverride = asRecord(value.inputOverride);
	const types = [...Object.keys(data), ...Object.keys(inputOverride)];
	const source = asRecord(asArray(value.source)[0]);
	const sourceNode = asString(source.previousNode);
	const error = asRecord(value.error);
	const metadata = asRecord(value.metadata);
	const subNodes = asRecord(metadata.subNodeExecutionData);

	const toolCalls = new Map<string, ToolCall>();
	for (const entry of asArray(subNodes.actions).map(asRecord)) {
		const name = asString(entry.nodeName);
		const index = asNumber(entry.runIndex);
		if (name === undefined || index === undefined) continue;
		const action = asRecord(entry.action);
		toolCalls.set(toolRunKey(name, index), readToolCall(action, action.metadata));
	}
	const earlierToolCalls = asArray(asRecord(subNodes.metadata).previousRequests)
		.map(asRecord)
		.map((step) => {
			const action = asRecord(step.action);
			return { ...readToolCall(action, step), input: action.toolInput };
		});

	return {
		node,
		run,
		kind: types.includes(MODEL) ? 'model' : types.includes(TOOL) ? 'tool' : 'other',
		startMs,
		durationMs,
		order: asNumber(value.executionIndex) ?? 0,
		resumed: metadata.nodeWasResumed === true,
		source:
			sourceNode === undefined
				? undefined
				: { node: sourceNode, run: asNumber(source.previousNodeRun) ?? 0 },
		error: isRecord(value.error)
			? { name: asString(error.name) ?? 'Error', message: asString(error.message) ?? '' }
			: undefined,
		input: itemsOf(inputOverride).map((item) => asRecord(item).json),
		output: itemsOf(data),
		tracing: asRecord(metadata.tracing),
		toolCalls,
		earlierToolCalls,
	};
}

export class RunData {
	private readonly cache = new Map<string, NodeRun[]>();

	private constructor(private readonly nodes: Record<string, unknown>) {}

	/** The run data of the current execution, or `undefined` when it is not available. */
	static read(context: IExecuteFunctions): RunData | undefined {
		const executionData: unknown = Reflect.get(context, 'runExecutionData');
		const nodes = asRecord(asRecord(executionData).resultData).runData;
		return isRecord(nodes) ? new RunData(nodes) : undefined;
	}

	has(node: string): boolean {
		return Object.prototype.hasOwnProperty.call(this.nodes, node);
	}

	/** The readable runs of a node, in run order. */
	runs(node: string): NodeRun[] {
		let runs = this.cache.get(node);
		if (runs === undefined) {
			runs = asArray(this.nodes[node]).flatMap((value, run) => readRun(node, run, value) ?? []);
			this.cache.set(node, runs);
		}
		return runs;
	}

	/** The sub-node runs that one node run called, oldest first. */
	calledBy(caller: NodeRun): NodeRun[] {
		return Object.keys(this.nodes)
			.flatMap((node) => this.runs(node))
			.filter((run) => run !== caller && this.isCaller(caller, run))
			.sort((a, b) => a.startMs - b.startMs || a.order - b.order);
	}

	/**
	 * A sub-node run names its caller and the run of the caller. n8n writes a wrong run number on a
	 * sub-agent that went on after its tools: its caller is then the first run of the named node that
	 * finished after it.
	 */
	private isCaller(caller: NodeRun, run: NodeRun): boolean {
		if (run.source?.node !== caller.node) return false;
		if (!run.resumed) return run.source.run === caller.run;
		return this.runs(caller.node).find((entry) => entry.order > run.order) === caller;
	}

	private mainOutput(node: string, run: number, output: number): unknown[] {
		const value = asRecord(asArray(this.nodes[node])[run]);
		return asArray(asArray(asRecord(value.data).main)[output]);
	}

	/**
	 * Index, among the input items of the agent run, of the item behind the current input item.
	 * Follows `pairedItem` back through the nodes between the agent and the current node.
	 */
	agentItemIndex(from: ISourceData, itemIndex: number, agent: NodeRun): number | undefined {
		let node = from.previousNode;
		let run = from.previousNodeRun ?? 0;
		let output = from.previousNodeOutput ?? 0;
		let index = itemIndex;
		for (let depth = 0; depth < 100; depth++) {
			const item = asRecord(this.mainOutput(node, run, output)[index]);
			const paired = asRecord(asArray(item.pairedItem)[0] ?? item.pairedItem);
			const previous = asNumber(item.pairedItem) ?? asNumber(paired.item);
			if (previous === undefined) return undefined;
			if (node === agent.node) return run === agent.run ? previous : undefined;
			const value = asRecord(asArray(this.nodes[node])[run]);
			const source = asRecord(asArray(value.source)[asNumber(paired.input) ?? 0]);
			const sourceNode = asString(source.previousNode);
			if (sourceNode === undefined) return undefined;
			node = sourceNode;
			run = asNumber(source.previousNodeRun) ?? 0;
			output = asNumber(source.previousNodeOutput) ?? 0;
			index = previous;
		}
		return undefined;
	}
}
