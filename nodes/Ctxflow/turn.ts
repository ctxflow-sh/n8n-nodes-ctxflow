/** Builds the spans of one turn of an AI Agent. */
import { nodeNameToToolName } from 'n8n-workflow';

import { generationText, messagesText, retrievedItems, toolArguments, toolResult } from './content';
import { newSpanId, newTraceId, type Span } from './otlp';
import { toolRunKey, type NodeRun, type RunData, type ToolCall } from './runData';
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
	/** The input item of the node; used when there is no run data. */
	item: Record<string, unknown>;
}

/** The agent run that produced the item, with the item's place in it. */
export interface AgentRun {
	data: RunData;
	run: NodeRun;
	itemCount: number;
	itemIndex?: number;
}

export interface Turn {
	traceId: string;
	spanId: string;
	spans: Span[];
	warnings: string[];
}

interface Range {
	startMs: number;
	endMs: number;
}

const AGENT_TOOL_TYPE = /\.agentTool$/;
const VECTOR_STORE_TYPE = /\.vectorStore[A-Z]/;

function rangeOf(run: NodeRun): Range {
	return { startMs: run.startMs, endMs: run.startMs + run.durationMs };
}

function widen(range: Range, other: Range): void {
	range.startMs = Math.min(range.startMs, other.startMs);
	range.endMs = Math.max(range.endMs, other.endMs);
}

/** The error of an agent run: of the run, or of an item it let go on without an answer. */
function agentError(run: NodeRun, itemIndex: number | undefined): Span['error'] {
	if (run.error) return { type: run.error.name, message: run.error.message };
	const items = run.output.map(asRecord);
	const item =
		items.length === 1
			? items[0]
			: items.find((entry) => asNumber(asRecord(entry.pairedItem).item) === itemIndex);
	const json = asRecord(item?.json);
	if (json.error === undefined || json.output !== undefined) return undefined;
	const message = asString(json.error) ?? asString(asRecord(json.error).message);
	return { type: 'Error', message };
}

class TurnBuilder {
	readonly spans: Span[] = [];
	readonly warnings: string[] = [];
	readonly traceId = newTraceId();

	constructor(private readonly options: TurnOptions) {}

	/** Text of the user's workflow, only when it may leave n8n. */
	private text(value: unknown): string | undefined {
		return this.options.sendText ? asText(value) : undefined;
	}

	private status(error: Span['error']): Span['error'] {
		if (!error || this.options.sendText) return error;
		return { type: error.type };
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

	/** The root span, filled with what the parameters of the node say. */
	root(range: Range, error: Span['error']): Span {
		const { options } = this;
		const span = this.agentSpan(options.agentName, range);
		Object.assign(span.attributes, {
			'ctxflow.conversation.id': options.conversationId,
			'ctxflow.end_user.id': options.endUserId,
			'input.value': this.text(options.question),
			'output.value': error ? undefined : this.text(options.answer),
			...options.execution,
		});
		span.error = this.status(error);
		return span;
	}

	private modelSpan(run: NodeRun, parentSpanId: string): void {
		const { tracing } = run;
		const output = asRecord(asRecord(run.output[0]).json);
		const usage = asRecord(output.tokenUsage);
		const model =
			asString(tracing['gen_ai.response.model']) ?? asString(tracing['gen_ai.request.model']);
		this.add({
			spanId: newSpanId(),
			parentSpanId,
			name: model === undefined ? 'chat' : `chat ${model}`,
			...rangeOf(run),
			attributes: {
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
			error: this.status(run.error && { type: run.error.name, message: run.error.message }),
		});
	}

	private isVectorStore(node: string): boolean {
		return VECTOR_STORE_TYPE.test(this.options.toolTypes.get(node) ?? '');
	}

	/** A tool call: its arguments, its result and, for a vector store, the documents. */
	private toolSpan(
		call: { node?: string; name: string; callId?: string; input: unknown; result: unknown },
		range: Range,
		parentSpanId: string,
		error?: Span['error'],
	): Span {
		const retrieval = call.node !== undefined && this.isVectorStore(call.node);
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
	private toolRun(data: RunData, run: NodeRun, call: ToolCall, parentSpanId: string): Range {
		const name = call.toolName ?? nodeNameToToolName(run.node);
		const subAgent = AGENT_TOOL_TYPE.test(this.options.toolTypes.get(run.node) ?? '');
		const error = subAgent
			? agentError(run, undefined)
			: run.error && { type: run.error.name, message: run.error.message };
		const range = rangeOf(run);
		const result = toolResult(run.output.map((item) => asRecord(item).json));
		const span = this.toolSpan(
			{ node: run.node, name, callId: call.callId, input: run.input[0], result },
			range,
			parentSpanId,
			error,
		);
		if (subAgent) {
			const agent = this.agentSpan(run.node, range, span.spanId);
			const input = asRecord(run.input[0]);
			Object.assign(agent.attributes, {
				'input.value': this.text(asString(input.input) ?? run.input[0]),
				'output.value': error ? undefined : this.text(result),
			});
			agent.error = this.status(error);
			widen(range, this.calls(data, run, agent.spanId));
			Object.assign(agent, range);
		} else {
			widen(range, this.calls(data, run, span.spanId));
		}
		Object.assign(span, range);
		return range;
	}

	/**
	 * The model and tool calls of one node run, and the time range of the run with everything it
	 * called. With `item`, the run served several items: only the tools of that item are its own.
	 */
	calls(data: RunData, caller: NodeRun, parentSpanId: string, item?: { index?: number }): Range {
		const range = rangeOf(caller);
		const called = data.calledBy(caller);
		const tools = called.filter((run) => run.kind === 'tool');
		const toolCalls = matchToolCalls(caller, tools);
		let unassigned = false;
		for (const run of called) {
			widen(range, rangeOf(run));
			if (run.kind === 'model') {
				if (!item) this.modelSpan(run, parentSpanId);
			} else if (run.kind === 'tool') {
				const call = toolCalls.get(run) ?? {};
				if (item && call.itemIndex === undefined) unassigned = true;
				if (item && (call.itemIndex === undefined || call.itemIndex !== item.index)) continue;
				widen(range, this.toolRun(data, run, call, parentSpanId));
			} else {
				// A sub-node that is not a model or a tool (an output parser) can call a model.
				widen(range, this.calls(data, run, parentSpanId, item));
			}
		}
		if (unassigned) {
			this.warnings.push('Some tool calls could not be assigned to an item and are not sent');
		}
		return range;
	}

	/** Without run data: the tools that the item itself carries in `intermediateSteps`. */
	intermediateSteps(range: Range, parentSpanId: string): number {
		const steps = asArray(this.options.item.intermediateSteps).map(asRecord);
		let count = 0;
		for (const step of steps) {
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
				parentSpanId,
			);
			count++;
		}
		return count;
	}
}

/**
 * Which call each tool run served. The agent run names the node run of its last step only; the calls
 * of earlier steps are matched by their arguments, in order.
 */
function matchToolCalls(caller: NodeRun, runs: NodeRun[]): Map<NodeRun, ToolCall> {
	const matched = new Map<NodeRun, ToolCall>();
	const earlier: NodeRun[] = [];
	for (const run of runs) {
		const call = caller.toolCalls.get(toolRunKey(run.node, run.run));
		if (call) matched.set(run, call);
		else earlier.push(run);
	}
	for (const call of caller.earlierToolCalls) {
		const sameInput = earlier.filter((run) => {
			const input = toolArguments(run.input[0], call.toolName ?? '');
			return (
				JSON.stringify(input) === JSON.stringify(toolArguments(call.input, call.toolName ?? ''))
			);
		});
		const run =
			sameInput.find((entry) => nodeNameToToolName(entry.node) === call.toolName) ?? sameInput[0];
		if (!run) continue;
		matched.set(run, call);
		earlier.splice(earlier.indexOf(run), 1);
	}
	return matched;
}

export function buildTurn(options: TurnOptions, agent: AgentRun | undefined): Turn {
	const builder = new TurnBuilder(options);
	let root: Span;
	if (agent) {
		const { data, run, itemCount, itemIndex } = agent;
		const severalItems = itemCount > 1;
		root = builder.root(rangeOf(run), agentError(run, itemIndex));
		const range = builder.calls(
			data,
			run,
			root.spanId,
			severalItems ? { index: itemIndex } : undefined,
		);
		Object.assign(root, range);
		if (severalItems && itemIndex === undefined) {
			builder.warnings.push('The item of the turn is not known: tool calls are not sent');
		}
		if (severalItems) {
			builder.warnings.push(
				`The AI Agent ran once for ${itemCount} items: model calls are not sent because n8n does not say which item they belong to`,
			);
		}
	} else {
		const now = Date.now();
		const range = { startMs: now, endMs: now };
		root = builder.root(range, itemError(options.item));
		const tools = builder.intermediateSteps(range, root.spanId);
		builder.warnings.push(
			tools > 0
				? 'Run data of the AI Agent is not available: model calls and times are missing, tools come from the intermediate steps'
				: 'Run data of the AI Agent is not available: model calls, tools and times are missing',
		);
	}
	return {
		traceId: builder.traceId,
		spanId: root.spanId,
		spans: builder.spans,
		warnings: [...new Set(builder.warnings)],
	};
}

function itemError(item: Record<string, unknown>): Span['error'] {
	if (item.error === undefined || item.output !== undefined) return undefined;
	return { type: 'Error', message: asString(item.error) };
}
