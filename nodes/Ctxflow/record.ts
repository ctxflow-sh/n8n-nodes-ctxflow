/** Turn → Record: one trace for each item, with what its agent run did. */
import { NodeConnectionTypes, type IExecuteFunctions, type INodeExecutionData } from 'n8n-workflow';

import type { CallGraph } from './callGraph';
import {
	agentNodeName,
	DID_NOT_RUN,
	failedItem,
	findAgentRun,
	hintNotSent,
	notAnAgent,
	withResult,
} from './items';
import { encodeSpan } from './otlp';
import { Parameters } from './parameters';
import { NO_CREDENTIAL, Server } from './send';
import { buildTurn, type Turn } from './turn';
import { asString } from './values';
import { readWorkflowRun, STEPS_UNREADABLE, type WorkflowRun } from './workflow';

/** The managed prompt of the options Prompt Name and Prompt Version. */
function readPrompt(parameters: Parameters): { name: string; version?: number } | undefined {
	const name = parameters.optionalText('options.promptName', 'Prompt Name');
	if (name === '') return undefined;
	const text = parameters.read('options.promptVersion');
	const version = typeof text === 'string' && /^[1-9]\d*$/.test(text) ? Number(text) : undefined;
	if (version === undefined && text !== '') {
		parameters.warnings.push('Prompt Version is not a positive whole number: it is not sent');
	}
	return { name, version };
}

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

/** The turn of one item, or `undefined` when the agent did not run in this execution. */
function recordTurn(
	context: IExecuteFunctions,
	graph: CallGraph | undefined,
	item: INodeExecutionData,
	itemIndex: number,
	workflowRun: WorkflowRun | undefined,
): Turn | undefined {
	const parameters = new Parameters(context, itemIndex);
	const agentName = agentNodeName(context, graph, parameters, itemIndex);
	if (agentName === undefined) return undefined;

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
			workflowRun,
			prompt: readPrompt(parameters),
		},
		() => graph && findAgentRun(context, graph, agentName, itemIndex),
		notAnAgent(context, agentName),
	);
	if (!turn.failed && answer.trim() === '') parameters.warnings.push('Answer is empty');
	turn.warnings.push(...parameters.warnings);
	return turn;
}

export async function record(
	context: IExecuteFunctions,
	graph: CallGraph | undefined,
): Promise<INodeExecutionData[]> {
	const items = context.getInputData();
	const output: INodeExecutionData[] = [];
	const recorded: Array<{ turn: Turn; index: number }> = [];
	const includeSteps =
		new Parameters(context, 0).read('options.includeWorkflowSteps', false) === true;
	const workflowRun = includeSteps ? readWorkflowRun(context, graph) : undefined;

	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		try {
			const turn = recordTurn(context, graph, item, index, workflowRun);
			if (turn && includeSteps && !workflowRun) turn.warnings.push(STEPS_UNREADABLE);
			if (turn) recorded.push({ turn, index });
			else output[index] = withResult(item, index, { sent: false, warning: DID_NOT_RUN });
		} catch (error) {
			output[index] = failedItem(context, item, index, error, 'The turn could not be recorded');
		}
	}

	// The steps go once, with the turns of all the items.
	const steps = recorded.length > 0 ? (workflowRun?.spans ?? []) : [];
	const traces = [...steps, ...recorded.map(({ turn }) => turn.spans.map(encodeSpan))];
	const server = traces.length > 0 ? await Server.open(context) : undefined;
	const sent = server ? await server.send(traces) : traces.map(() => NO_CREDENTIAL);
	const stepFailure = sent.slice(0, steps.length).find((failure) => failure !== undefined);
	const failures = sent
		.slice(steps.length)
		.map(
			(failure) => failure ?? (stepFailure && `The workflow steps were not sent: ${stepFailure}`),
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
	hintNotSent(context, failures, 'turns');
	return output;
}
