/** Builds the spans of one turn of an AI Agent. */
import { nodeNameToToolName } from 'n8n-workflow';

import { rangeOf, type CallGraph, type Range } from './callGraph';
import { generationText, messagesText, retrievedItems, toolArguments, toolResult } from './content';
import { newSpanId, newTraceId, type Span } from './otlp';
import type { NodeRun, RunError } from './runData';
import { asArray, asNumber, asRecord, asString, asText, parseJson } from './values';

export interface TurnOptions {
	agentName: string;
	question: string;
	answer: string;
	conversationId: string;
	endUserId: string;
	sendText: boolean;
	documentIdField: string;
	/** Attributes of the turn that describe the execution. */
	execution: Record<string, string | undefined>;
	/** Node type of each tool connected to the agent, sub-agents included. */
	toolTypes: Map<string, string>;
	/** The managed prompt that the agent used. */
	prompt?: { name: string; version?: number };
	/** The input item of the node; used when there is no run data. */
	item: Record<string, unknown>;
	/** Where the turn goes in the run of the workflow; without it, the turn has its own trace. */
	workflowRun?: {
		traceId: string;
		/** The step of the agent run, or the run itself when the agent run is not known. */
		parentOf(agentRun?: NodeRun): string;
	};
}

/** The agent run that produced the item, with the item's place in it. */
export interface AgentRun {
	graph: CallGraph;
	run: NodeRun;
	itemCount: number;
	itemIndex?: number;
}

export interface Turn {
	traceId: string;
	spanId: string;
	spans: Span[];
	warnings: string[];
	/** The turn is an error. */
	failed: boolean;
}

const AGENT_TOOL_TYPE = /\.agentTool$/;
const VECTOR_STORE_TYPE = /\.vectorStore[A-Z]/;
/** The error names that may leave n8n without text: any other name is free text. */
const KNOWN_ERRORS = new Set([
	'AbortError',
	'ApplicationError',
	'AxiosError',
	'Error',
	'ExpressionError',
	'NodeApiError',
	'NodeOperationError',
	'OperationalError',
	'RangeError',
	'ReferenceError',
	'SyntaxError',
	'TimeoutError',
	'TypeError',
	'UnexpectedError',
	'UserError',
	'WorkflowOperationError',
]);

/** The name of an error as it may leave n8n without its message. */
export function errorType(name: string | undefined): string {
	return name && KNOWN_ERRORS.has(name) ? name : 'Error';
}

function runError(error: RunError | undefined): Span['error'] {
	return error && { type: error.name, message: error.message };
}

/** The error of an item that an agent let go on: through its error output, or without an answer. */
function errorOfItem(json: Record<string, unknown>, fromErrorOutput = false): Span['error'] {
	const error = json.error ?? undefined;
	if (!fromErrorOutput && (error === undefined || json.output !== undefined)) return undefined;
	return { type: 'Error', message: asString(error) ?? asString(asRecord(error).message) };
}

/**
 * The error of the turn: of the agent run, or of the item that it gave for this one. `input` is the
 * item of the node, which tells it when the place of the item in the agent run is not known.
 */
function agentError(
	{ run, itemCount, itemIndex }: AgentRun,
	input: Record<string, unknown>,
): Span['error'] {
	if (run.error) return runError(run.error);
	if (itemCount > 1 && itemIndex === undefined) return errorOfItem(input);
	for (const [output, items] of run.mainOutputs.entries()) {
		const item = items
			.map(asRecord)
			.find((entry) => itemCount === 1 || asNumber(asRecord(entry.pairedItem).item) === itemIndex);
		// The first output of an agent is its answer; another one is its error output.
		if (item) return errorOfItem(asRecord(item.json), output > 0);
	}
	return undefined;
}

class TurnBuilder {
	readonly spans: Span[] = [];
	readonly warnings = new Set<string>();
	readonly traceId: string;
	private readonly visited = new Set<NodeRun>();
	/** The span of the turn: the model calls directly in it are the agent's own. */
	private turnSpanId?: string;

	constructor(private readonly options: TurnOptions) {
		this.traceId = options.workflowRun?.traceId ?? newTraceId();
	}

	/** Text of the user's workflow, only when it may leave n8n. */
	private text(value: unknown): string | undefined {
		return this.options.sendText ? asText(value) : undefined;
	}

	private status(error: Span['error']): Span['error'] {
		if (!error || this.options.sendText) return error;
		return { type: errorType(error.type) };
	}

	private add(span: Omit<Span, 'traceId'>): Span {
		const added = { traceId: this.traceId, ...span };
		this.spans.push(added);
		return added;
	}

	private agentSpan(name: string, range: Range, parentSpanId?: string): Span {
		return this.add({
			spanId: newSpanId(),
			parentSpanId,
			name: `invoke_agent ${name}`,
			...range,
			attributes: { 'ctxflow.agent.operation': 'invoke', 'ctxflow.agent.name': name },
		});
	}

	private finish(root: Span): Turn {
		return {
			traceId: this.traceId,
			spanId: root.spanId,
			spans: this.spans,
			warnings: [...this.warnings],
			failed: root.error !== undefined,
		};
	}

	/** The root span, filled with what the parameters of the node say. */
	private root(range: Range, error: Span['error'], agentRun?: NodeRun): Span {
		const { options } = this;
		const parentSpanId = options.workflowRun?.parentOf(agentRun);
		const span = this.agentSpan(options.agentName, range, parentSpanId);
		Object.assign(span.attributes, {
			'ctxflow.conversation.id': options.conversationId,
			'ctxflow.end_user.id': options.endUserId,
			'input.value': this.text(options.question),
			'output.value': error ? undefined : this.text(options.answer),
			...options.execution,
		});
		Object.assign(span.attributes, this.promptMarks());
		span.error = this.status(error);
		this.turnSpanId = span.spanId;
		return span;
	}

	private promptMarks(): Span['attributes'] {
		const { prompt } = this.options;
		return { 'ctxflow.prompt.name': prompt?.name, 'ctxflow.prompt.version': prompt?.version };
	}

	private modelSpan(run: NodeRun, parentSpanId: string): void {
		const { tracing } = run;
		const output = asRecord(asRecord(run.output[0]).json);
		const usage = asRecord(output.tokenUsage);
		// Of the options of the call, only the name of the requested model is read.
		const requested = asRecord(asRecord(run.input[0]).options);
		const model =
			asString(tracing['gen_ai.response.model']) ??
			asString(tracing['gen_ai.request.model']) ??
			asString(requested.model) ??
			asString(requested.model_name) ??
			asString(requested.modelName);
		this.add({
			spanId: newSpanId(),
			parentSpanId,
			name: model === undefined ? 'chat' : `chat ${model}`,
			...rangeOf(run),
			attributes: {
				...(parentSpanId === this.turnSpanId && this.promptMarks()),
				'ctxflow.llm.operation': 'chat',
				'ctxflow.llm.model': model,
				'ctxflow.llm.provider': asString(tracing['gen_ai.provider.name']),
				'ctxflow.llm.tokens.input':
					asNumber(tracing['gen_ai.usage.input_tokens']) ?? asNumber(usage.promptTokens),
				'ctxflow.llm.tokens.output':
					asNumber(tracing['gen_ai.usage.output_tokens']) ?? asNumber(usage.completionTokens),
				'input.value': this.text(messagesText(run.input[0])),
				'output.value': run.error ? undefined : this.text(generationText(output)),
			},
			error: this.status(runError(run.error)),
		});
	}

	/** A tool call: its arguments, its result and, for a vector store, the documents. */
	private toolSpan(
		call: { node?: string; name: string; callId?: string; input: unknown; result: unknown },
		range: Range,
		parentSpanId: string,
		error?: Span['error'],
	): Span {
		const retrieval = VECTOR_STORE_TYPE.test(this.options.toolTypes.get(call.node ?? '') ?? '');
		const items = retrieval ? retrievedItems(call.result, this.options.documentIdField) : undefined;
		return this.add({
			spanId: newSpanId(),
			parentSpanId,
			name: `execute_tool ${call.name}`,
			...range,
			attributes: {
				'ctxflow.tool.kind': retrieval ? 'retrieval' : 'tool',
				'ctxflow.tool.name': call.name,
				'ctxflow.tool.call_id': call.callId,
				'input.value': this.text(toolArguments(call.input, call.name)),
				'output.value': error ? undefined : this.text(call.result),
				'ctxflow.retrieval.item_ids': items?.ids,
				'ctxflow.retrieval.item_hashes': items?.hashes,
				'ctxflow.retrieval.item_metadata': items?.metadata,
			},
			error: this.status(error),
		});
	}

	/** A tool run of the run data, with what it called: a sub-agent or models of its own. */
	private toolRun(
		graph: CallGraph,
		run: NodeRun,
		{ name, callId }: { name: string; callId?: string },
		parentSpanId: string,
	): void {
		const subAgent = AGENT_TOOL_TYPE.test(this.options.toolTypes.get(run.node) ?? '');
		const outputs = run.output.map((item) => asRecord(item).json);
		const error = runError(run.error) ?? (subAgent ? errorOfItem(asRecord(outputs[0])) : undefined);
		const result = toolResult(outputs);
		const { range } = graph.analyze(run);
		const span = this.toolSpan(
			{ node: run.node, name, callId, input: run.input[0], result },
			range,
			parentSpanId,
			error,
		);
		if (!subAgent) {
			this.calls(graph, run, span.spanId);
			return;
		}
		const agent = this.agentSpan(run.node, range, span.spanId);
		Object.assign(agent.attributes, {
			'input.value': this.text(asString(asRecord(run.input[0]).input) ?? run.input[0]),
			'output.value': error ? undefined : this.text(result),
		});
		agent.error = this.status(error);
		this.checkModelCalls(graph, run);
		this.calls(graph, run, agent.spanId);
	}

	private checkModelCalls(graph: CallGraph, run: NodeRun): void {
		// A turn that failed may well have no model call.
		const failed = this.spans[0]?.error !== undefined;
		const { hasModelCall, unattributed } = graph.analyze(run);
		if (!failed && !hasModelCall && !unattributed) {
			this.warnings.add('No model call of the AI Agent could be read');
		}
	}

	/**
	 * The model and tool calls of one node run. With `item`, the run served several items: only the
	 * tools of that item are its own.
	 */
	private calls(
		graph: CallGraph,
		caller: NodeRun,
		parentSpanId: string,
		item?: { index?: number },
	): void {
		if (this.visited.has(caller)) return;
		this.visited.add(caller);
		const analysis = graph.analyze(caller);
		let called = analysis.called;
		if (item) {
			called = item.index === undefined ? [] : (analysis.toolsByItem.get(item.index) ?? []);
			if (analysis.unassignedTools) {
				this.warnings.add('Some tool calls could not be assigned to an item and are not sent');
			}
		}
		for (const run of called) {
			if (run.kind === 'model') this.modelSpan(run, parentSpanId);
			else if (run.kind === 'tool') {
				const call = analysis.toolCalls.get(run);
				// Not every agent version describes its calls.
				if (!call && caller.toolCalls.size + caller.earlierToolCalls.length > 0) {
					this.warnings.add(
						'Some tool calls could not be identified with certainty: their call ID is not sent',
					);
				}
				const name = analysis.toolNames.get(run) ?? nodeNameToToolName(run.node);
				this.toolRun(graph, run, { name, callId: call?.callId }, parentSpanId);
			} else this.calls(graph, run, parentSpanId);
		}
	}

	/** The turn of an agent run of the run data. */
	fromRunData(agent: AgentRun): Turn {
		const { graph, run, itemCount, itemIndex } = agent;
		const analysis = graph.analyze(run);
		const root = this.root(analysis.range, agentError(agent, this.options.item), run);
		// Says by itself why model calls are missing.
		if (analysis.unattributed) {
			this.warnings.add(
				'Model calls made through a sub-node such as a Model Selector cannot be attributed and are not sent',
			);
		}
		this.checkModelCalls(graph, run);
		if (analysis.unreadable) {
			this.warnings.add(
				'Some calls of the AI Agent could not be read or attributed to it and are not sent',
			);
		}
		if (itemCount > 1) {
			if (itemIndex === undefined) {
				this.warnings.add('The item of the turn is not known: tool calls are not sent');
			}
			this.warnings.add(
				`The AI Agent ran once for ${itemCount} items: model calls are not sent because n8n does not say which item they belong to`,
			);
		}
		this.calls(graph, run, root.spanId, itemCount > 1 ? { index: itemIndex } : undefined);
		return this.finish(root);
	}

	/** The turn without run data, with the tools that the item carries in `intermediateSteps`. */
	fromItem(warning?: string): Turn {
		const now = Date.now();
		const range = { startMs: now, endMs: now };
		const root = this.root(range, errorOfItem(this.options.item));
		if (warning !== undefined) {
			this.warnings.add(warning);
			return this.finish(root);
		}
		let tools = 0;
		for (const step of asArray(this.options.item.intermediateSteps).map(asRecord)) {
			const action = asRecord(step.action);
			const name = asString(action.tool);
			if (name === undefined) continue;
			const observation = parseJson(asString(step.observation) ?? '');
			this.toolSpan(
				{
					node: [...this.options.toolTypes.keys()].find(
						(node) => nodeNameToToolName(node) === name,
					),
					name,
					callId: asString(action.toolCallId),
					input: action.toolInput,
					result: Array.isArray(observation) ? toolResult(observation) : step.observation,
				},
				range,
				root.spanId,
			);
			tools++;
		}
		this.warnings.add(
			tools > 0
				? 'Run data of the AI Agent is not available: model calls and times are missing, tools come from the intermediate steps'
				: 'Run data of the AI Agent is not available: model calls, tools and times are missing',
		);
		return this.finish(root);
	}
}

/**
 * The turn from the agent run that `findAgentRun` gives. When there is none, or reading the run data
 * fails, the turn has what the node itself knows; a text instead of a run is the warning that says
 * why. With `notAnAgent`, nothing is looked for.
 */
export function buildTurn(
	options: TurnOptions,
	findAgentRun: () => AgentRun | string | undefined,
	notAnAgent?: string,
): Turn {
	if (notAnAgent !== undefined) return new TurnBuilder(options).fromItem(notAnAgent);
	try {
		const agent = findAgentRun();
		if (typeof agent === 'string') return new TurnBuilder(options).fromItem(agent);
		if (agent) return new TurnBuilder(options).fromRunData(agent);
	} catch {
		// The run data has a shape or content that cannot be read; the turn is sent without it.
	}
	return new TurnBuilder(options).fromItem();
}
