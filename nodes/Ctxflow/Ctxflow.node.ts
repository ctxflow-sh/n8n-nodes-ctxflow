import {
	NodeConnectionTypes,
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

import { isAgent, nodeExists } from './agentNode';
import { CallGraph } from './callGraph';
import { properties } from './description';
import { encodeSpan } from './otlp';
import { Parameters } from './parameters';
import { RunData } from './runData';
import { CREDENTIAL, sendTraces } from './send';
import { buildTurn, type AgentRun, type Turn } from './turn';
import { asString } from './values';

/** Whether the redaction policy of the workflow applies to this execution. */
function isRedacted(context: IExecuteFunctions): boolean {
	const policy = context.getWorkflowSettings().redactionPolicy;
	const manual = context.getMode() === 'manual';
	return (
		policy === 'all' ||
		(policy === 'non-manual' && !manual) ||
		(policy === 'manual-only' && manual) ||
		// Also covers a policy that the instance or a sub-workflow imposes. Older n8n has no method.
		(typeof context.isConsoleOutputRedacted === 'function' && context.isConsoleOutputRedacted())
	);
}

const UNCERTAIN_RUN =
	'ctxflow cannot tell which run of the AI Agent this item comes from: model calls, tools and times are not sent. Put the ctxflow node right after the AI Agent, inside the loop';

/**
 * The agent run that the item comes from, or why it cannot be told. An agent run is used only when
 * it is certain: the item links lead to it, or they are lost and there is only one run of one item
 * for one item. `undefined` when the run cannot be read.
 */
function findAgentRun(
	context: IExecuteFunctions,
	graph: CallGraph,
	agentName: string,
	itemIndex: number,
): AgentRun | string | undefined {
	const origin = graph.data.origin(context.getInputSourceData(), itemIndex, agentName);
	if (origin === 'elsewhere') return UNCERTAIN_RUN;
	const runs = graph.data.runs(agentName);
	if (origin === 'lost' && (runs.length !== 1 || context.getInputData().length !== 1)) {
		return UNCERTAIN_RUN;
	}
	// The one item may stand for items of several runs of the agent.
	if (origin !== 'lost' && origin.joined && runs.length > 1) return UNCERTAIN_RUN;
	const run = runs[origin === 'lost' ? 0 : origin.run];
	if (!run) return undefined;
	// An agent gives one item, on one of its outputs, for each item it received.
	const itemCount = run.mainOutputs.reduce((count, items) => count + items.length, 0);
	if (origin === 'lost' && itemCount !== 1) return UNCERTAIN_RUN;
	const index = itemCount > 1 && origin !== 'lost' ? origin.item : /* the only item */ 0;
	return { graph, run, itemCount, itemIndex: index };
}

/** The turn of one item, or `undefined` when the agent did not run in this execution. */
function recordTurn(
	context: IExecuteFunctions,
	graph: CallGraph | undefined,
	item: INodeExecutionData,
	itemIndex: number,
): Turn | undefined {
	const parameters = new Parameters(context, itemIndex);
	const agentName = parameters.text('agentNode');
	if (
		agentName === '' ||
		(!graph?.data.has(agentName) && !nodeExists(context, agentName, itemIndex))
	) {
		throw new NodeOperationError(
			context.getNode(),
			agentName === ''
				? 'AI Agent Node is empty: set it to the name of your AI Agent node'
				: `AI Agent Node: the node "${agentName}" does not exist in the workflow`,
			{ itemIndex },
		);
	}
	if (graph && !graph.data.has(agentName)) return undefined;

	const sendText = parameters.read('options.sendText', true);
	const documentIdField = parameters.read('options.documentIdField', 'source');
	// Fails closed: texts are sent only for exactly `true`.
	if (sendText !== true && sendText !== false) {
		parameters.warnings.push('Send Text is not true or false: no text is sent');
	}
	if (documentIdField === undefined) {
		parameters.warnings.push('Document ID Field: its expression failed, "source" is used');
	}
	const question = parameters.text('question');
	if (question.trim() === '') parameters.warnings.push('Question is empty');
	const answer = parameters.text('answer');
	const redacted = isRedacted(context);
	if (redacted) parameters.warnings.push('The workflow redacts execution data: no text is sent');

	const workflow = context.getWorkflow();
	const tools = context.getParentNodes(agentName, { connectionType: NodeConnectionTypes.AiTool });
	const turn = buildTurn(
		{
			agentName,
			question,
			answer,
			conversationId: parameters.optionalText('conversationId', 'Conversation ID'),
			endUserId: parameters.optionalText('options.endUserId', 'End User ID'),
			sendText: sendText === true && !redacted,
			documentIdField: asString(documentIdField) ?? 'source',
			execution: {
				'n8n.workflow.id': workflow.id,
				'n8n.workflow.name': workflow.name,
				'n8n.execution.id': context.getExecutionId(),
			},
			toolTypes: new Map(tools.map((tool) => [tool.name, tool.type])),
			item: item.json,
		},
		() => graph && findAgentRun(context, graph, agentName, itemIndex),
		isAgent(context, agentName)
			? undefined
			: `"${agentName}" is not an AI Agent: set AI Agent Node to the name of your AI Agent node`,
	);
	if (!turn.failed && answer.trim() === '') parameters.warnings.push('Answer is empty');
	turn.warnings.push(...parameters.warnings);
	return turn;
}

function readRunData(context: IExecuteFunctions): CallGraph | undefined {
	try {
		const data = RunData.read(context);
		return data && new CallGraph(data);
	} catch {
		return undefined;
	}
}

/** The input item, unchanged, with what happened to its turn. */
function withResult(
	item: INodeExecutionData,
	index: number,
	result: IDataObject,
): INodeExecutionData {
	return { ...item, json: { ...item.json, ctxflow: result }, pairedItem: { item: index } };
}

export class Ctxflow implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'ctxflow',
		name: 'ctxflow',
		icon: { light: 'file:../../icons/ctxflow.svg', dark: 'file:../../icons/ctxflow.dark.svg' },
		group: ['output'],
		version: [1],
		subtitle: '={{ $parameter["operation"] + ": " + $parameter["resource"] }}',
		description: 'Send what an AI Agent did to ctxflow',
		defaults: {
			name: 'ctxflow',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [{ name: CREDENTIAL, required: true }],
		properties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const graph = readRunData(this);
		const output: INodeExecutionData[] = [];
		const recorded: Array<{ turn: Turn; index: number }> = [];

		for (let index = 0; index < items.length; index++) {
			const item = items[index];
			try {
				const turn = recordTurn(this, graph, item, index);
				if (turn) recorded.push({ turn, index });
				else {
					output[index] = withResult(item, index, {
						sent: false,
						warning: 'The AI Agent did not run in this execution: nothing is sent',
					});
				}
			} catch (error) {
				// Only a wrong configuration stops the workflow.
				const wrongConfiguration = error instanceof NodeOperationError;
				if (wrongConfiguration && !this.continueOnFail()) {
					throw new NodeOperationError(this.getNode(), error, { itemIndex: index });
				}
				const reason = error instanceof Error ? error.message : String(error);
				// No `error` on the item: n8n would replace its data with the message.
				output[index] = withResult(item, index, {
					sent: false,
					warning: wrongConfiguration ? reason : `The turn could not be recorded: ${reason}`,
				});
			}
		}

		const failures = await sendTraces(
			this,
			recorded.map(({ turn }) => turn.spans.map(encodeSpan)),
		);
		recorded.forEach(({ turn, index }, position) => {
			const failure = failures[position];
			const warnings = failure === undefined ? turn.warnings : [failure, ...turn.warnings];
			output[index] = withResult(items[index], index, {
				traceId: turn.traceId,
				spanId: turn.spanId,
				sent: failure === undefined,
				...(warnings.length > 0 && { warning: warnings.join('; ') }),
			});
		});

		const failed = failures.filter((failure) => failure !== undefined);
		if (failed.length > 0 && typeof this.addExecutionHints === 'function') {
			this.addExecutionHints({
				message: `${failed.length} of ${recorded.length} turns were not sent to ctxflow. ${failed[0]}`,
				type: 'warning',
				location: 'outputPane',
			});
		}
		return [output];
	}
}
