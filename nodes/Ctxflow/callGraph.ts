/**
 * What each node run of the run data called. Every node run is looked at once, so the cost grows
 * with the size of the run data and not with the number of turns.
 */
import { nodeNameToToolName } from 'n8n-workflow';

import { runKey, type NodeRun, type RunData, type ToolCall } from './runData';
import { asRecord, asString, isRecord } from './values';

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

/** The name of the tool that a run served; a toolkit node gets it in its input. */
export function toolNameOf(run: NodeRun): string {
	return asString(asRecord(run.input[0]).tool) ?? nodeNameToToolName(run.node);
}

/** Tool name and arguments; n8n adds the name to the arguments of toolkit tools. */
function callKey(toolName: string | undefined, input: unknown): string {
	return JSON.stringify([toolName, isRecord(input) ? { ...input, tool: undefined } : input]);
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

/**
 * The agent run names the node run of each call of its last step only. A call of an earlier step
 * is matched when one call and one run have its tool name and arguments; else it is left unknown.
 */
function matchToolCalls(caller: NodeRun, runs: NodeRun[]): Map<NodeRun, ToolCall> {
	const matched = new Map<NodeRun, ToolCall>();
	const earlierRuns: NodeRun[] = [];
	for (const run of runs) {
		const call = caller.toolCalls.get(runKey(run.node, run.run));
		if (call) matched.set(run, call);
		else earlierRuns.push(run);
	}
	const calls = group(caller.earlierToolCalls, (call) => callKey(call.toolName, call.input));
	for (const [key, sameRuns] of group(earlierRuns, (run) =>
		callKey(toolNameOf(run), run.input[0]),
	)) {
		const sameCalls = calls.get(key);
		if (sameRuns.length === 1 && sameCalls?.length === 1) matched.set(sameRuns[0], sameCalls[0]);
	}
	return matched;
}
