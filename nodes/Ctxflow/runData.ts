/**
 * Reader of the run data of the execution. n8n does not document it and does not type it on the
 * node context, so everything here starts as `unknown`. No other module knows its shape.
 */
import type { IExecuteFunctions, ISourceData } from 'n8n-workflow';

import { Timeline } from './timeline';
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
	error?: RunError;
	/** JSON of the items a sub-node was called with. */
	input: unknown[];
	/** Items of all the outputs of a sub-node, each `{ json, pairedItem }`. */
	output: unknown[];
	/** Items of each main output of a node of the main flow. */
	mainOutputs: unknown[][];
	tracing: Record<string, unknown>;
	/** Tool calls of the last step of an agent, by `runKey` of the tool run. */
	toolCalls: Map<string, ToolCall>;
	earlierToolCalls: EarlierToolCall[];
}

export function runKey(node: string, run: number): string {
	return `${run}:${node}`;
}

const MODEL = 'ai_languageModel';
const TOOL = 'ai_tool';

function itemsOf(connections: unknown): unknown[] {
	return Object.values(asRecord(connections)).flatMap((outputs) =>
		asArray(outputs).flatMap(asArray),
	);
}

/** The connection types of a run: `main` for a node of the main flow, `ai_*` for a sub-node. */
function connectionTypes(record: Record<string, unknown>): string[] {
	return [...Object.keys(asRecord(record.data)), ...Object.keys(asRecord(record.inputOverride))];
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

	const types = connectionTypes(value);
	const error = asRecord(value.error);
	const metadata = asRecord(value.metadata);
	const subNodes = asRecord(metadata.subNodeExecutionData);

	const toolCalls = new Map<string, ToolCall>();
	for (const entry of asArray(subNodes.actions).map(asRecord)) {
		const name = asString(entry.nodeName);
		const index = asNumber(entry.runIndex);
		if (name === undefined || index === undefined) continue;
		const action = asRecord(entry.action);
		toolCalls.set(runKey(name, index), readToolCall(action, action.metadata));
	}
	const earlierToolCalls = asArray(asRecord(subNodes.metadata).previousRequests)
		.map(asRecord)
		.map((step) => {
			const action = asRecord(step.action);
			return { ...readToolCall(action, step), input: action.toolInput };
		});

	const mainOutputs = asArray(asRecord(value.data).main).map(asArray);
	return {
		node,
		run,
		kind: types.includes(MODEL) ? 'model' : types.includes(TOOL) ? 'tool' : 'other',
		startMs,
		durationMs,
		order: asNumber(value.executionIndex) ?? 0,
		resumed: metadata.nodeWasResumed === true,
		error: isRecord(value.error)
			? { name: asString(error.name) ?? 'Error', message: asString(error.message) ?? '' }
			: undefined,
		input: itemsOf(value.inputOverride).map((item) => asRecord(item).json),
		output: itemsOf(value.data),
		mainOutputs,
		tracing: asRecord(metadata.tracing),
		toolCalls,
		earlierToolCalls,
	};
}

export interface Origin {
	run: number;
	item?: number;
	/** A node on the way gave one item from several: n8n then links it to the first one. */
	joined: boolean;
}

/** The sub-node runs of each node run, and the node runs for which some of them are not known. */
interface Calls {
	runs: Map<string, NodeRun[]>;
	unreadable: Set<string>;
	unattributed: Set<string>;
}

export class RunData {
	private readonly cache = new Map<string, Array<NodeRun | undefined>>();
	private calls?: Calls;

	private constructor(
		private readonly nodes: Record<string, unknown>,
		/** The connections of the workflow by source node. */
		private readonly connections: Record<string, unknown>,
	) {}

	/** The run data of the current execution, or `undefined` when it is not available. */
	static read(context: IExecuteFunctions): RunData | undefined {
		const executionData: unknown = Reflect.get(context, 'runExecutionData');
		const nodes = asRecord(asRecord(executionData).resultData).runData;
		const workflow: unknown = Reflect.get(context, 'workflow');
		const connections = asRecord(asRecord(workflow).connectionsBySourceNode);
		return isRecord(nodes) ? new RunData(nodes, connections) : undefined;
	}

	has(node: string): boolean {
		return Object.prototype.hasOwnProperty.call(this.nodes, node);
	}

	/** The runs of a node by run index; `undefined` where a run cannot be read. */
	runs(node: string): Array<NodeRun | undefined> {
		let runs = this.cache.get(node);
		if (runs === undefined) {
			runs = asArray(this.nodes[node]).map((value, run) => readRun(node, run, value));
			this.cache.set(node, runs);
		}
		return runs;
	}

	/** The sub-node runs that one node run called, oldest first. Never a node of the main flow. */
	calledBy(caller: NodeRun): NodeRun[] {
		this.calls ??= this.indexCalls();
		return this.calls.runs.get(runKey(caller.node, caller.run)) ?? [];
	}

	hasUnreadableCall(caller: NodeRun): boolean {
		this.calls ??= this.indexCalls();
		return this.calls.unreadable.has(runKey(caller.node, caller.run));
	}

	hasUnattributedCall(caller: NodeRun): boolean {
		this.calls ??= this.indexCalls();
		return this.calls.unattributed.has(runKey(caller.node, caller.run));
	}

	private indexCalls(): Calls {
		const calls: Calls = { runs: new Map(), unreadable: new Set(), unattributed: new Set() };
		// Each sub-node without runs is resolved once, however many runs name it.
		const behind = new Map<string, string | undefined>();
		const timelines = new Map<string, Timeline | 'engine' | 'unreadable'>();
		const unknownCallers = new Set<string>();
		for (const node of Object.keys(this.nodes)) {
			asArray(this.nodes[node]).forEach((value, index) => {
				const record = asRecord(value);
				const types = connectionTypes(record);
				if (types.includes('main')) return;
				const source = asRecord(asArray(record.source)[0]);
				const named = asString(source.previousNode);
				if (named === undefined) return;
				const run = this.runs(node)[index];
				let caller = named;
				let callerRun: number | undefined = asNumber(source.previousNodeRun) ?? 0;
				if (this.has(named)) {
					let timeline = timelines.get(named);
					if (!timeline) timelines.set(named, (timeline = this.timeline(named)));
					if (run?.resumed) callerRun = this.firstRunAfter(named, run.order);
					else if (types.includes(TOOL) && timeline !== 'engine') {
						// The index of the caller is not to be trusted here: the time of the run tells it.
						const holding = run && timeline !== 'unreadable' ? timeline.holding(run) : [];
						callerRun = holding.length === 1 ? holding[0].run : undefined;
						for (const each of holding.length > 1 ? holding : []) {
							calls.unreadable.add(runKey(named, each.run));
						}
						if (holding.length === 0) unknownCallers.add(named);
					}
				} else {
					if (!behind.has(named)) behind.set(named, this.onlyCaller(named, calls.unattributed));
					const only = behind.get(named);
					if (only === undefined) return;
					caller = only;
					callerRun = 0;
				}
				if (callerRun === undefined) return;
				const key = runKey(caller, callerRun);
				if (!run || !types.some((type) => type.startsWith('ai_'))) {
					calls.unreadable.add(key);
					return;
				}
				const list = calls.runs.get(key);
				if (list) list.push(run);
				else calls.runs.set(key, [run]);
			});
		}
		// A call that no run holds may belong to any of them.
		for (const caller of unknownCallers) {
			asArray(this.nodes[caller]).forEach((_, at) => calls.unreadable.add(runKey(caller, at)));
		}
		for (const list of calls.runs.values()) {
			list.sort((a, b) => a.startMs - b.startMs || a.order - b.order);
		}
		return calls;
	}

	/**
	 * How to tell which run of a node called a tool. When the engine of n8n runs the tools, as for an
	 * agent that describes its calls, their index of the caller run is right. Else the node calls them
	 * while it runs, and n8n often writes the index of the tool run in its place.
	 */
	private timeline(node: string): Timeline | 'engine' | 'unreadable' {
		const runs = this.runs(node);
		const engine = runs.some(
			(run) => run && (run.resumed || run.toolCalls.size > 0 || run.earlierToolCalls.length > 0),
		);
		if (engine) return 'engine';
		const readable = runs.filter((run) => run !== undefined);
		return readable.length === runs.length ? new Timeline(readable) : 'unreadable';
	}

	/**
	 * The one node behind a sub-node without runs, when it ran once: its calls are then certain.
	 * Else every run of the nodes behind it is added to `unattributed`.
	 */
	private onlyCaller(node: string, unattributed: Set<string>): string | undefined {
		const callers = [...this.callersBehind(node)];
		const runCounts = callers.map((caller) => asArray(this.nodes[caller]).length);
		if (callers.length === 1 && runCounts[0] === 1) return callers[0];
		callers.forEach((caller, index) => {
			for (let at = 0; at < runCounts[index]; at++) unattributed.add(runKey(caller, at));
		});
		return undefined;
	}

	/**
	 * The nodes that use, directly or through other sub-nodes without runs, a sub-node that has none,
	 * such as a Model Selector between an agent and its models. An agent that did not run counts.
	 */
	private callersBehind(node: string, seen = new Set<string>()): Set<string> {
		seen.add(node);
		const callers = new Set<string>();
		const targets = Object.entries(asRecord(this.connections[node]))
			.filter(([type]) => type.startsWith('ai_'))
			.flatMap(([, outputs]) => asArray(outputs).flatMap(asArray))
			.map((target) => asString(asRecord(target).node));
		for (const name of targets) {
			if (name === undefined || seen.has(name)) continue;
			const further = this.has(name) ? new Set<string>() : this.callersBehind(name, seen);
			for (const caller of further.size > 0 ? further : [name]) callers.add(caller);
		}
		return callers;
	}

	/**
	 * n8n writes a wrong caller run on a sub-agent that went on after its tools: its caller is then
	 * the first run of the named node that finished after it.
	 */
	private firstRunAfter(node: string, order: number): number | undefined {
		return this.runs(node).find((entry) => entry !== undefined && entry.order > order)?.run;
	}

	/**
	 * The run and output that gave a node run its input, from the order of the execution. Certain only
	 * when one output of one node is connected to the node, and the runs of the two alternate: each
	 * run of the node starts after one more run that gave items, and before the next one.
	 */
	private feedOf(node: string, run: number): ISourceData | undefined {
		const inputs = Object.entries(this.connections).flatMap(([from, types]) =>
			asArray(asRecord(types).main).flatMap((targets, output) =>
				asArray(targets)
					.filter((target) => asRecord(target).node === node)
					.map(() => ({ from, output })),
			),
		);
		if (inputs.length !== 1) return undefined;
		const [{ from, output }] = inputs;
		const feeds = this.runs(from).filter((entry) => entry?.mainOutputs[output]?.length);
		// A run that went on after its tools keeps the position of its end: its calls tell its start.
		const starts = this.runs(node).map(
			(entry) => entry && Math.min(entry.order, ...this.calledBy(entry).map((call) => call.order)),
		);
		const alternate =
			feeds.length === starts.length &&
			starts.every((start, at) => {
				const feed = feeds[at];
				const next = feeds[at + 1];
				return start !== undefined && feed && feed.order < start && !(next && next.order < start);
			});
		const feed = alternate ? feeds[run] : undefined;
		return feed && { previousNode: from, previousNodeOutput: output, previousNodeRun: feed.run };
	}

	/**
	 * The run of the agent behind the current input item, and the index of the item among the input
	 * items of that run. Follows `pairedItem` back through the nodes between the agent and the current
	 * node, as n8n does for `$('Node').item`. `lost`: a link is missing or not certain. `elsewhere`:
	 * the trail reaches the start of the workflow without the agent.
	 */
	origin(from: ISourceData, itemIndex: number, agent: string): Origin | 'lost' | 'elsewhere' {
		let node = from.previousNode;
		let run = from.previousNodeRun ?? 0;
		let output = from.previousNodeOutput ?? 0;
		let index = itemIndex;
		let joined = false;
		// Whether the node just left gave a single item, linked to the first one of its input.
		let single = false;
		for (let depth = 0; depth < 100; depth++) {
			const outputs = this.runs(node)[run]?.mainOutputs ?? [];
			joined ||= single && (outputs[output]?.length ?? 0) > 1;
			single = outputs.flat().length === 1;
			const item = asRecord(outputs[output]?.[index]);
			const links = Array.isArray(item.pairedItem) ? item.pairedItem : [item.pairedItem];
			const paired = links.length === 1 ? asRecord(links[0]) : {};
			const previous =
				links.length === 1 ? (asNumber(links[0]) ?? asNumber(paired.item)) : undefined;
			if (node === agent) return { run, item: previous, joined };
			single &&= previous === 0;
			const record = asRecord(asArray(this.nodes[node])[run]);
			// A node that gathers items of several runs, as Loop Over Items, names the source of each.
			const own = isRecord(paired.sourceOverwrite) ? paired.sourceOverwrite : undefined;
			const sources = asArray(record.source);
			if (!own && Array.isArray(record.source) && !sources.some(isRecord)) return 'elsewhere';
			if (previous === undefined) return 'lost';
			// The source of a node that went on after its tools has a wrong run and output.
			const resumed = asRecord(record.metadata).nodeWasResumed === true;
			const source =
				own ?? asRecord(resumed ? this.feedOf(node, run) : sources[asNumber(paired.input) ?? 0]);
			const sourceNode = asString(source.previousNode);
			if (sourceNode === undefined) return 'lost';
			node = sourceNode;
			run = asNumber(source.previousNodeRun) ?? 0;
			output = asNumber(source.previousNodeOutput) ?? 0;
			index = previous;
		}
		return 'lost';
	}
}
