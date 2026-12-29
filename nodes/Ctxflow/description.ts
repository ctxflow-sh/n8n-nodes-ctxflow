import type { INodeProperties } from 'n8n-workflow';

const forTurn = { show: { resource: ['turn'] } };
const forWorkflow = { show: { resource: ['workflow'] } };
const forRecordTurn = { show: { resource: ['turn'], operation: ['record'] } };
const forLinkTurn = { show: { resource: ['turn'], operation: ['link'] } };

const endUserId: INodeProperties = {
	displayName: 'End User ID',
	name: 'endUserId',
	type: 'string',
	default: '',
	description: 'ID of the person who asked',
};

export const properties: INodeProperties[] = [
	{
		displayName: 'Resource',
		name: 'resource',
		type: 'options',
		noDataExpression: true,
		options: [
			{ name: 'Turn', value: 'turn' },
			{ name: 'Workflow', value: 'workflow' },
		],
		default: 'turn',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['turn'] } },
		options: [
			{
				name: 'Link to Trace',
				value: 'link',
				action: 'Link a turn to the n8n trace',
				description: 'Add the conversation and the user to the trace that n8n exports',
			},
			{
				name: 'Record',
				value: 'record',
				action: 'Record a turn',
				description: 'Send what an AI Agent did for one question',
			},
		],
		default: 'record',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: forWorkflow,
		options: [
			{
				name: 'Record',
				value: 'record',
				action: 'Record a workflow run',
				description: 'Send the nodes that ran as the steps of a pipeline run',
			},
		],
		default: 'record',
	},
	{
		displayName:
			'Put this node at the end of the workflow. Nodes that run after it are not recorded.',
		name: 'workflowNotice',
		type: 'notice',
		default: '',
		displayOptions: forWorkflow,
	},
	{
		displayName: 'AI Agent Node',
		name: 'agentNode',
		type: 'string',
		default: '={{ $prevNode.name }}',
		displayOptions: forTurn,
		description: 'Name of the AI Agent node of the turn',
	},
	{
		displayName:
			'By default the AI Agent Node is the node before this one. Its name shows after a run.',
		name: 'agentNodeNotice',
		type: 'notice',
		default: '',
		displayOptions: forTurn,
	},
	{
		displayName: 'Question',
		name: 'question',
		type: 'string',
		default: '',
		displayOptions: forRecordTurn,
		placeholder: "e.g. {{ $('Webhook').item.json.body.question }}",
		description:
			"Text of the user. With a chat trigger, the chatInput field of 'When chat message received'. With a webhook, a field of its body, such as body.question of 'Webhook'.",
	},
	{
		displayName: 'Answer',
		name: 'answer',
		type: 'string',
		default: '={{ $json.output }}',
		displayOptions: forRecordTurn,
		description: 'Text of the agent',
	},
	{
		displayName: 'Conversation ID',
		name: 'conversationId',
		type: 'string',
		default: '',
		displayOptions: forTurn,
		description: 'Turns with the same ID are one conversation',
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: forRecordTurn,
		options: [
			{
				displayName: 'Document ID Field',
				name: 'documentIdField',
				type: 'string',
				default: 'source',
				description:
					'Metadata field of the retrieved documents that holds the ID of the source document',
			},
			endUserId,
			{
				displayName: 'Include Workflow Steps',
				name: 'includeWorkflowSteps',
				type: 'boolean',
				default: false,
				description:
					'Whether to also send the nodes that ran, as the steps of a pipeline run that holds the turns. If one execution handles several customers, set End User ID for all of them or for none.',
			},
			{
				displayName: 'Send Text',
				name: 'sendText',
				type: 'boolean',
				default: true,
				description:
					'Whether to send text. When off, no question, answer, prompts, tool arguments, tool results or error messages leave n8n.',
			},
		],
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: forLinkTurn,
		options: [endUserId],
	},
];
