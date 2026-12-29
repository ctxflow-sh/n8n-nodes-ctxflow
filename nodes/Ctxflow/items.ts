/** What both operations do with the items: the agent run behind each, and what they give back. */
import {
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type INodeExecutionData,
} from 'n8n-workflow';

import { isAgent, nodeExists } from './agentNode';
import type { CallGraph } from './callGraph';
import type { Parameters } from './parameters';
import type { AgentRun } from './turn';

export const DID_NOT_RUN = 'The AI Agent did not run in this execution: nothing is sent';

export function notAnAgent(context: IExecuteFunctions, name: string): string | undefined {
	return isAgent(context, name)
		? undefined
		: `"${name}" is not an AI Agent: set AI Agent Node to the name of your AI Agent node`;
}

/**
 * The name in AI Agent Node, or `undefined` when that node did not run in this execution. Throws for
 * a node that the workflow does not have.
 */
export function agentNodeName(
	context: IExecuteFunctions,
	graph: CallGraph | undefined,
	parameters: Parameters,
	itemIndex: number,
): string | undefined {
	const name = parameters.text('agentNode');
	if (name === '' || (!graph?.data.has(name) && !nodeExists(context, name, itemIndex))) {
		throw new NodeOperationError(
			context.getNode(),
			name === ''
				? 'AI Agent Node is empty: set it to the name of your AI Agent node'
				: `AI Agent Node: the node "${name}" does not exist in the workflow`,
			{ itemIndex },
		);
	}
	return graph && !graph.data.has(name) ? undefined : name;
}

const UNCERTAIN_RUN =
	'ctxflow cannot tell which run of the AI Agent this item comes from: model calls, tools and times are not sent. Put the ctxflow node right after the AI Agent (inside the loop, if there is one)';

/**
 * The agent run that the item comes from, or the warning that it cannot be told. `undefined` when
 * the run cannot be read.
 */
export function findAgentRun(
	context: IExecuteFunctions,
	graph: CallGraph,
	agentName: string,
	itemIndex: number,
): AgentRun | string | undefined {
	const origin = graph.data.origin(context.getInputSourceData(), itemIndex, agentName);
	if (!origin) return UNCERTAIN_RUN;
	const run = graph.data.runs(agentName)[origin.run];
	if (!run) return undefined;
	// An agent gives one item, on one of its outputs, for each item it received.
	const itemCount = run.mainOutputs.reduce((count, items) => count + items.length, 0);
	return { graph, run, itemCount, itemIndex: itemCount > 1 ? origin.item : 0 };
}

/** The input item, unchanged, with what happened to it. */
export function withResult(
	item: INodeExecutionData,
	index: number,
	result: IDataObject,
): INodeExecutionData {
	return { ...item, json: { ...item.json, ctxflow: result }, pairedItem: { item: index } };
}

/** The result of an item that failed. Only a wrong configuration stops the workflow. */
export function failedItem(
	context: IExecuteFunctions,
	item: INodeExecutionData,
	itemIndex: number,
	error: unknown,
	what: string,
): INodeExecutionData {
	const wrongConfiguration = error instanceof NodeOperationError;
	if (wrongConfiguration && !context.continueOnFail()) {
		throw new NodeOperationError(context.getNode(), error, { itemIndex });
	}
	const reason = error instanceof Error ? error.message : String(error);
	// No `error` on the item: n8n would replace its data with the message.
	return withResult(item, itemIndex, {
		sent: false,
		warning: wrongConfiguration ? reason : `${what}: ${reason}`,
	});
}

export function hintNotSent(
	context: IExecuteFunctions,
	failures: Array<string | undefined>,
	what: string,
): void {
	const failed = failures.filter((failure) => failure !== undefined);
	if (failed.length === 0 || typeof context.addExecutionHints !== 'function') return;
	context.addExecutionHints({
		message: `${failed.length} of ${failures.length} ${what} were not sent to ctxflow. ${failed[0]}`,
		type: 'warning',
		location: 'outputPane',
	});
}
