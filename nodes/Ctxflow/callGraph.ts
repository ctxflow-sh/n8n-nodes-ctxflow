/**
 * What each node run of the run data called. Every node run is looked at once, so the cost grows
 * with the size of the run data and not with the number of turns.
 */
import { nodeNameToToolName } from 'n8n-workflow';

import { runKey, type NodeRun, type RunData, type ToolCall } from './runData';
import { isRecord } from './values';

export interface Range {
	startMs: number;
	endMs: number;
}

export interface Analysis {
	/** The sub-node runs that the run called, oldest first. */
	called: NodeRun[];
	/** What is known with certainty about the call that each tool run served. */
	toolCalls: Map<NodeRun, ToolCall>;
	toolsByItem: Map<number, NodeRun[]>;
	/** A tool run that cannot be told to belong to one item. */
	unassignedTools: boolean;
	hasModelCall: boolean;
	/** A sub-node run, at any depth, that cannot be read. */
	unreadable: boolean;
	/** From the earliest start to the latest end of the run and everything it called. */
	range: Range;
}

export function rangeOf(run: NodeRun): Range {
	return { startMs: run.startMs, endMs: run.startMs + run.durationMs };
}

export class CallGraph {
	private readonly analyses = new Map<NodeRun, Analysis>();

	constructor(readonly data: RunData) {}

	analyze(run: NodeRun): Analysis {
		let analysis = this.analyses.get(run);
		if (analysis) return analysis;
		analysis = {
			called: [],
			toolCalls: new Map(),
			toolsByItem: new Map(),
			unassignedTools: false,
			hasModelCall: false,
			unreadable: this.data.hasUnreadableCall(run),
			range: rangeOf(run),
		};
		// Stored before the recursion, so that a cycle in the run data ends here.
		this.analyses.set(run, analysis);
		analysis.called = this.data.calledBy(run);
		for (const child of analysis.called) {
			const inner = this.analyze(child);
			analysis.range.startMs = Math.min(analysis.range.startMs, inner.range.startMs);
			analysis.range.endMs = Math.max(analysis.range.endMs, inner.range.endMs);
			analysis.unreadable ||= inner.unreadable;
			// A sub-node that is not a model or a tool (an output parser) can call the model.
			analysis.hasModelCall ||=
				child.kind === 'model' || (child.kind === 'other' && inner.hasModelCall);
		}
		const tools = analysis.called.filter((child) => child.kind === 'tool');
		analysis.toolCalls = matchToolCalls(run, tools);
		for (const tool of tools) {
			const item = analysis.toolCalls.get(tool)?.itemIndex;
			if (item === undefined) analysis.unassignedTools = true;
			else {
				const list = analysis.toolsByItem.get(item);
				if (list) list.push(tool);
				else analysis.toolsByItem.set(item, [tool]);
			}
		}
		return analysis;
	}
}

/** The arguments of a call as a key; n8n adds the tool name to those of toolkit tools. */
function argumentsKey(input: unknown): string {
	if (!isRecord(input)) return JSON.stringify(input) ?? '';
	return JSON.stringify(
		Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'tool')),
	);
}

function group<T>(entries: T[], keyOf: (entry: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const entry of entries) {
		const key = keyOf(entry);
		const list = groups.get(key);
		if (list) list.push(entry);
		else groups.set(key, [entry]);
	}
	return groups;
}

/** What all the calls that a run could have served agree on. */
function common(calls: ToolCall[], runs: number): ToolCall {
	const [first] = calls;
	if (!first) return {};
	return {
		callId: calls.length === 1 && runs === 1 ? first.callId : undefined,
		toolName: calls.every((call) => call.toolName === first.toolName) ? first.toolName : undefined,
		itemIndex: calls.every((call) => call.itemIndex === first.itemIndex)
			? first.itemIndex
			: undefined,
	};
}

/**
 * The agent run names the node run of each call of its last step only. The calls of earlier steps
 * are matched by their arguments and tool name; what several calls could explain is left unknown.
 */
function matchToolCalls(caller: NodeRun, runs: NodeRun[]): Map<NodeRun, ToolCall> {
	const matched = new Map<NodeRun, ToolCall>();
	const earlierRuns: NodeRun[] = [];
	for (const run of runs) {
		const call = caller.toolCalls.get(runKey(run.node, run.run));
		if (call) matched.set(run, call);
		else earlierRuns.push(run);
	}
	if (earlierRuns.length === 0) return matched;

	const callsByArguments = group(caller.earlierToolCalls, (call) => argumentsKey(call.input));
	for (const [key, sameArguments] of group(earlierRuns, (run) => argumentsKey(run.input[0]))) {
		const calls = callsByArguments.get(key) ?? [];
		const byName = group(calls, (call) => call.toolName ?? '');
		const runsByName = group(sameArguments, (run) => nodeNameToToolName(run.node));
		// Calls of tools whose name is not the name of any of these nodes.
		const others = calls.filter((call) => !runsByName.has(call.toolName ?? ''));
		for (const [name, named] of runsByName) {
			const own = byName.get(name);
			const candidates = own ?? others;
			const claimants = own ? named.length : sameArguments.length;
			const known = common(candidates, claimants);
			for (const run of named) matched.set(run, known);
		}
	}
	return matched;
}
