import type { INodeProperties } from 'n8n-workflow';

const forTurn = { show: { resource: ['turn'] } };
const forWorkflow = { show: { resource: ['workflow'] } };
const forRecordTurn = { show: { resource: ['turn'], operation: ['record'] } };
const forLinkTurn = { show: { resource: ['turn'], operation: ['link'] } };
const forPrompt = { show: { resource: ['prompt'] } };
const forScore = { show: { resource: ['score'] } };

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
			{ name: 'Prompt', value: 'prompt' },
			{ name: 'Score', value: 'score' },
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
		displayOptions: forPrompt,
		options: [
			{
				name: 'Get',
				value: 'get',
				action: 'Get a prompt',
				description: 'Get the live version of a prompt that is managed in ctxflow',
			},
		],
		default: 'get',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: forScore,
		options: [
			{
				name: 'Create',
				value: 'create',
				action: 'Create a score',
				description: 'Send a score of a turn or of a trace',
			},
		],
		default: 'create',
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
				displayName: 'Prompt Name',
				name: 'promptName',
				type: 'string',
				default: '',
				description: 'Name of the ctxflow prompt that the AI Agent used',
			},
			{
				displayName: 'Prompt Version',
				name: 'promptVersion',
				type: 'string',
				default: '',
				description: 'Version of that prompt, as Prompt > Get gives it',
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
	{
		displayName: 'Prompt Name',
		name: 'promptName',
		type: 'string',
		default: '',
		required: true,
		displayOptions: forPrompt,
		description: 'Name of the prompt in ctxflow',
	},
	{
		displayName: 'Conversation ID',
		name: 'promptKey',
		type: 'string',
		default: '',
		displayOptions: forPrompt,
		description: 'The same ID always gets the same version. Empty: a random version for each item.',
	},
	{
		displayName: 'Variables',
		name: 'variables',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add variable',
		default: {},
		displayOptions: forPrompt,
		description: 'Values for the {{name}} variables of the text',
		options: [
			{
				displayName: 'Variable',
				name: 'values',
				values: [
					{ displayName: 'Name', name: 'name', type: 'string', default: '' },
					{ displayName: 'Value', name: 'value', type: 'string', default: '' },
				],
			},
		],
	},
	{
		displayName: 'Options',
		name: 'promptOptions',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: forPrompt,
		options: [
			{
				displayName: 'Fallback Text',
				name: 'fallbackText',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				description: 'Text to use when ctxflow does not answer or has no such prompt',
			},
		],
	},
	{
		displayName: 'Trace ID',
		name: 'traceId',
		type: 'string',
		default: '={{ $json.ctxflow.traceId }}',
		displayOptions: forScore,
		description: 'From the output of Turn > Record',
	},
	{
		displayName: 'Span ID',
		name: 'spanId',
		type: 'string',
		default: '={{ $json.ctxflow.spanId }}',
		displayOptions: forScore,
		description: 'From the output of Turn > Record. Empty: the score is of the whole trace.',
	},
	{
		displayName: 'Score Field',
		name: 'scoreField',
		type: 'string',
		default: '',
		required: true,
		displayOptions: forScore,
		description: 'Name of the score field. ctxflow creates it when your project does not have it.',
	},
	{
		displayName: 'Value Type',
		name: 'valueType',
		type: 'options',
		options: [
			{ name: 'Like', value: 'like' },
			{ name: 'Number', value: 'number' },
			{ name: 'Text', value: 'text' },
		],
		default: 'number',
		displayOptions: forScore,
		description: 'The value type of the score field',
	},
	{
		displayName: 'Value',
		name: 'numberValue',
		type: 'number',
		default: 0,
		displayOptions: { show: { resource: ['score'], valueType: ['number'] } },
		description: 'From 0 to 1, where 1 is the best',
	},
	{
		displayName: 'Value',
		name: 'likeValue',
		type: 'boolean',
		default: true,
		displayOptions: { show: { resource: ['score'], valueType: ['like'] } },
		description: 'Whether the answer is liked',
	},
	{
		displayName: 'Value',
		name: 'textValue',
		type: 'string',
		default: '',
		displayOptions: { show: { resource: ['score'], valueType: ['text'] } },
	},
	{
		displayName: 'Options',
		name: 'scoreOptions',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: forScore,
		options: [
			{
				displayName: 'Author',
				name: 'author',
				type: 'string',
				default: '',
				description: 'Who gave the score',
			},
			{ displayName: 'Comment', name: 'comment', type: 'string', default: '' },
			{
				displayName: 'Source',
				name: 'source',
				type: 'options',
				options: [
					{ name: 'API', value: 'api' },
					{ name: 'End User', value: 'end_user' },
				],
				default: 'end_user',
				description: 'Where the score comes from',
			},
		],
	},
];
