import {
	NodeConnectionTypes,
	NodeOperationError,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

import { properties } from './description';
import { encodeSpan } from './otlp';
import { RunData } from './runData';
import { CREDENTIAL, sendTraces } from './send';
import { buildTurn, type AgentRun, type Turn } from './turn';
import { asString, asText } from './values';

/** Whether the redaction policy of the workflow applies to this execution. */
function isRedacted(context: IExecuteFunctions): boolean {
	const policy = context.getWorkflowSettings().redactionPolicy;
	const manual = context.getMode() === 'manual';
	return (
		policy === 'all' ||
		(policy === 'non-manual' && !manual) ||
		(policy === 'manual-only' && manual) ||
		// Also covers a policy that the instance or a sub-workflow imposes.
		context.isConsoleOutputRedacted()
	);
}

/**
 * The agent run that produced the item: the previous node run when the agent is directly before,
 * else the last run of the agent node. `undefined` when the run data cannot tell.
 */
function findAgentRun(
	context: IExecuteFunctions,
	data: RunData,
	agentName: string,
	itemIndex: number,
): AgentRun | undefined {
	const source = context.getInputSourceData();
	const runs = data.runs(agentName);
	const run =
		source.previousNode === agentName
			? runs.find((entry) => entry.run === (source.previousNodeRun ?? 0))
			: runs[runs.length - 1];
	if (!run) return undefined;
	// An agent run gives one item for each item it received.
	const itemCount = Math.max(run.output.length, 1);
	const traced = data.agentItemIndex(source, itemIndex, run);
	const position = itemIndex < itemCount ? itemIndex : undefined;
	return { data, run, itemCount, itemIndex: itemCount === 1 ? 0 : (traced ?? position) };
}

function recordTurn(
	context: IExecuteFunctions,
	data: RunData | undefined,
	item: INodeExecutionData,
	itemIndex: number,
): Turn {
	const parameter = (name: string, fallback: string | boolean = '') =>
		context.getNodeParameter(name, itemIndex, fallback);
	const fail = (message: string) =>
		new NodeOperationError(context.getNode(), message, { itemIndex });

	const agentName = asText(parameter('agentNode'));
	if (agentName === '' || (data && !data.has(agentName))) {
		throw fail(
			`AI Agent Node: the node "${agentName}" does not exist or did not run in this execution`,
		);
	}
	const question = asText(parameter('question'));
	if (question.trim() === '') throw fail('Question is empty');

	const redacted = isRedacted(context);
	const tools = context.getParentNodes(agentName, { connectionType: NodeConnectionTypes.AiTool });
	const workflow = context.getWorkflow();
	const turn = buildTurn(
		{
			agentName,
			question,
			answer: asText(parameter('answer')),
			conversationId: asText(parameter('conversationId')),
			endUserId: asText(parameter('options.endUserId')),
			sendText: parameter('options.sendText', true) !== false && !redacted,
			documentIdField: asString(parameter('options.documentIdField', 'source')) ?? 'source',
			execution: {
				'n8n.workflow.id': workflow.id,
				'n8n.workflow.name': workflow.name,
				'n8n.execution.id': context.getExecutionId(),
			},
			toolTypes: new Map(tools.map((tool) => [tool.name, tool.type])),
			item: item.json,
		},
		data && findAgentRun(context, data, agentName, itemIndex),
	);
	if (redacted) turn.warnings.push('The workflow redacts execution data: no text is sent');
	return turn;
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
		const data = RunData.read(this);
		const output: INodeExecutionData[] = [];
		const recorded: Array<{ turn: Turn; index: number }> = [];

		for (let index = 0; index < items.length; index++) {
			const item = items[index];
			try {
				recorded.push({ turn: recordTurn(this, data, item, index), index });
				output[index] = { ...item, pairedItem: { item: index } };
			} catch (error) {
				if (!this.continueOnFail()) {
					const cause = error instanceof Error ? error : String(error);
					throw new NodeOperationError(this.getNode(), cause, { itemIndex: index });
				}
				const message = error instanceof Error ? error.message : String(error);
				output[index] = { json: { ...item.json, error: message }, pairedItem: { item: index } };
			}
		}

		const failures = await sendTraces(
			this,
			recorded.map(({ turn }) => turn.spans.map(encodeSpan)),
			'n8n',
		);
		recorded.forEach(({ turn, index }, position) => {
			const failure = failures[position];
			const warnings = failure === undefined ? turn.warnings : [failure, ...turn.warnings];
			output[index].json = {
				...output[index].json,
				ctxflow: {
					traceId: turn.traceId,
					spanId: turn.spanId,
					sent: failure === undefined,
					...(warnings.length > 0 && { warning: warnings.join('; ') }),
				},
			};
		});

		const failed = failures.filter((failure) => failure !== undefined);
		if (failed.length > 0) {
			this.addExecutionHints({
				message: `${failed.length} of ${recorded.length} turns were not sent to ctxflow. ${failed[0]}`,
				type: 'warning',
				location: 'outputPane',
			});
		}
		return [output];
	}
}
