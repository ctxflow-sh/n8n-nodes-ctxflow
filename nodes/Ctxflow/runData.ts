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

/**
 * The node types that never mix items and keep the link of each item true: they set it, or they pass
 * on the item objects of their input. Each with its first type version that does. Checked in the source of n8n 2.50 and 3.7.
 */
const OWN_LINKS = new Map([
	['n8n-nodes-base.set', 1],
	['n8n-nodes-base.if', 2],
	['n8n-nodes-base.switch', 2],
	['n8n-nodes-base.filter', 1],
	['n8n-nodes-base.splitInBatches', 1],
	['n8n-nodes-base.sort', 1],
	['n8n-nodes-base.limit', 1],
	['n8n-nodes-base.noOp', 1],
]);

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
}

/** An item of an output of a node run. */
interface Position {
	node: string;
	run: number;
	output: number;
	index: number;
}

/** The position of an item of the run and output that a source names. */
function position(source: unknown, index: number): Position | undefined {
	const { previousNode, previousNodeRun, previousNodeOutput } = asRecord(source);
	const node = asString(previousNode);
	if (node === undefined) return undefined;
	const run = asNumber(previousNodeRun) ?? 0;
	return { node, run, output: asNumber(previousNodeOutput) ?? 0, index };
}

/** The sub-node runs of each node run, and the node runs for which some of them are not known. */
interface Calls {
	runs: Map<string, NodeRun[]>;
	unreadable: Set<string>;
	unattributed: Set<string>;
}

export class RunData {
	private readonly cache = new Map<string, Array<NodeRun | undefined>>();
	private readonly feedCache = new Map<string, ISourceData[] | undefined>();
	private calls?: Calls;

	private constructor(
		private readonly nodes: Record<string, unknown>,
		/** The connections of the workflow by source node. */
		private readonly connections: Record<string, unknown>,
		/** The nodes of the workflow by name. */
		private readonly workflowNodes: Record<string, unknown>,
	) {}

	/** The run data of the current execution, or `undefined` when it is not available. */
	static read(context: IExecuteFunctions): RunData | undefined {
		const executionData: unknown = Reflect.get(context, 'runExecutionData');
		const nodes = asRecord(asRecord(executionData).resultData).runData;
		const workflow: unknown = Reflect.get(context, 'workflow');
		const { connectionsBySourceNode, nodes: workflowNodes } = asRecord(workflow);
		if (!isRecord(nodes)) return undefined;
		return new RunData(nodes, asRecord(connectionsBySourceNode), asRecord(workflowNodes));
	}

	has(node: string): boolean {
		return Object.prototype.hasOwnProperty.call(this.nodes, node);
	}

	typeOf(node: string): string | undefined {
		return asString(asRecord(this.workflowNodes[node]).type);
	}

	/** Every run of a node of the main flow, or `undefined` when a run cannot be read. */
	mainRuns(): NodeRun[] | undefined {
		const all = Object.keys(this.nodes).flatMap((node) => this.runs(node));
		const readable = all.filter((run) => run !== undefined);
		if (readable.length < all.length) return undefined;
		return readable.filter((run) => run.mainOutputs.length > 0);
	}

	/** The node runs that a run of the main flow received data from. */
	sources(run: NodeRun): Array<{ node: string; run: number }> {
		const record = asRecord(asArray(this.nodes[run.node])[run.run]);
		return asArray(record.source).flatMap((source) => {
			const from = position(source, 0);
			if (!from) return [];
			if (!run.resumed) return [{ node: from.node, run: from.run }];
			// n8n writes a wrong run here: it is the last one before the run or its first call.
			const start = Math.min(run.order, ...this.calledBy(run).map((call) => call.order));
			const before = this.runs(from.node).filter((entry) => entry && entry.order < start);
			const last = before[before.length - 1];
			return last ? [{ node: from.node, run: last.run }] : [];
		});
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

	/** The last run of a node of the main flow that started before the position `order`. */
	mainRunBefore(order: number): NodeRun | undefined {
		let last: NodeRun | undefined;
		for (const node of Object.keys(this.nodes)) {
			for (const run of this.runs(node)) {
				if (!run || run.mainOutputs.length === 0 || run.order >= order) continue;
				if (!last || run.order > last.order) last = run;
			}
		}
		return last;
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
	 * The run of the agent behind the current input item, and the index of the item among the input
	 * items of that run. Walks back from the current node, and only over certain steps: a node that
	 * sets its own item links, or a run that received exactly one item. `undefined` otherwise, and
	 * when the walk does not reach the agent.
	 */
	origin(from: ISourceData, itemIndex: number, agent: string): Origin | undefined {
		let at: Position = {
			node: from.previousNode,
			run: from.previousNodeRun ?? 0,
			output: from.previousNodeOutput ?? 0,
			index: itemIndex,
		};
		// Ends a cycle in run data that is not as expected.
		for (let depth = 0; depth < 100; depth++) {
			if (at.node === agent) return { run: at.run, item: this.link(at).item };
			const before = this.setsOwnLinks(at.node) ? this.linked(at) : this.onlyInput(at);
			if (!before) return undefined;
			at = before;
		}
		return undefined;
	}

	/** Whether the node never mixes items and sets the link of each one itself. */
	private setsOwnLinks(node: string): boolean {
		const { type, typeVersion } = asRecord(this.workflowNodes[node]);
		const since = OWN_LINKS.get(asString(type) ?? '');
		return since !== undefined && (asNumber(typeVersion) ?? 0) >= since;
	}

	/** The one link of an item: the index of the item it comes from, when there is exactly one. */
	private link({ node, run, output, index }: Position): {
		item?: number;
		/** Set by Loop Over Items on "done": where the item of each iteration comes from. */
		source?: Record<string, unknown>;
		input: number;
	} {
		const item = asRecord(this.runs(node)[run]?.mainOutputs[output]?.[index]);
		const links = Array.isArray(item.pairedItem) ? item.pairedItem : [item.pairedItem];
		if (links.length !== 1) return { input: 0 };
		const paired = asRecord(links[0]);
		return {
			item: asNumber(links[0]) ?? asNumber(paired.item),
			source: isRecord(paired.sourceOverwrite) ? paired.sourceOverwrite : undefined,
			input: asNumber(paired.input) ?? 0,
		};
	}

	/** The item that the link of this one names. */
	private linked(at: Position): Position | undefined {
		const { item, source, input } = this.link(at);
		if (item === undefined) return undefined;
		const record = asRecord(asArray(this.nodes[at.node])[at.run]);
		return position(source ?? asArray(record.source)[input], item);
	}

	/** The item that the run received, when it received exactly one, from one source. */
	private onlyInput({ node, run }: Position): Position | undefined {
		const record = asRecord(asArray(this.nodes[node])[run]);
		// n8n writes a wrong source on a run that went on after its tools.
		const sources =
			asRecord(record.metadata).nodeWasResumed === true
				? [this.feeds(node)?.[run]]
				: asArray(record.source).filter(isRecord);
		const before = sources.length === 1 ? position(sources[0], 0) : undefined;
		if (!before) return undefined;
		const received = this.runs(before.node)[before.run]?.mainOutputs[before.output]?.length;
		return received === 1 ? before : undefined;
	}

	/**
	 * The run and output that gave each run of a node its input, from the order of the execution.
	 * Certain only when one output of one node is connected to the node, and the runs of the two
	 * alternate: each run of the node starts after one more run that gave items, and before the next.
	 */
	private feeds(node: string): ISourceData[] | undefined {
		if (!this.feedCache.has(node)) this.feedCache.set(node, this.readFeeds(node));
		return this.feedCache.get(node);
	}

	private readFeeds(node: string): ISourceData[] | undefined {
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
		if (!alternate) return undefined;
		return feeds.flatMap((feed) =>
			feed ? [{ previousNode: from, previousNodeOutput: output, previousNodeRun: feed.run }] : [],
		);
	}
}
