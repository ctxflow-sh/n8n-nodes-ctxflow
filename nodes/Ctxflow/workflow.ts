/** A workflow execution as a pipeline run: one span for it and one for each run of a node. */
import { createHash } from 'node:crypto';
import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import type { CallGraph } from './callGraph';
import { hintNotSent, withResult } from './items';
import { encodeSpan, type Span } from './otlp';
import type { NodeRun, RunData } from './runData';
import { NO_CREDENTIAL, Server } from './send';
import { errorType } from './turn';
import { asRecord } from './values';

export const STEPS_UNREADABLE =
	'The run data of the execution cannot be read: the workflow steps are not sent';

export interface WorkflowRun {
	traceId: string;
	spanId: string;
	/** The step of the agent run, or the run itself when the agent run is not known. */
	parentOf(agentRun?: NodeRun): string;
	/** Each span on its own, so that a long run can be split between requests. */
	spans: IDataObject[][];
}

/** The same id for the same values, so that a span sent twice is the same span. */
function hashId(values: Array<string | number>, bytes: number): string {
	const hash = createHash('sha256').update(JSON.stringify(values)).digest('hex');
	return hash.slice(0, bytes * 2);
}

function stepKey(node: string, run: number): string {
	return `${node}#${run}`;
}

/**
 * The position of the last run of this node that ctxflow accepted: in a loop, the steps before it
 * are already there.
 */
function lastSent(data: RunData, node: string): number {
	const sent = data
		.runs(node)
		.filter((run) =>
			run?.mainOutputs.some((items) =>
				items.some((item) => asRecord(asRecord(asRecord(item).json).ctxflow).sent === true),
			),
		);
	return Math.max(-1, ...sent.map((run) => run?.order ?? -1));
}

function build(context: IExecuteFunctions, graph: CallGraph): WorkflowRun | undefined {
	const { data } = graph;
	const node = context.getNode();
	const isCtxflow = (name: string) => data.typeOf(name) === node.type;
	const runs = data.mainRuns()?.filter((run) => !isCtxflow(run.node));
	if (!runs || runs.length === 0) return undefined;

	const workflow = context.getWorkflow();
	const execution = [workflow.id ?? '', context.getExecutionId()];
	const traceId = hashId(['trace', ...execution], 16);
	const spanId = hashId(execution, 8);
	const stepId = (run: NodeRun) => hashId([...execution, run.node, run.run], 8);
	const pipeline = {
		'ctxflow.pipeline.id': execution.join(':'),
		'ctxflow.pipeline.name': workflow.name,
	};

	/** A ctxflow node is not a step: what comes after it gets the data of what is before it. */
	const inputs = (run: NodeRun): string[] =>
		data.sources(run).flatMap((source) => {
			if (!isCtxflow(source.node)) return [stepKey(source.node, source.run)];
			const through = data.runs(source.node)[source.run];
			return through ? inputs(through) : [];
		});
	const edges = (direction: 'input' | 'output', ids: string[]): Span['attributes'] => ({
		[`ctxflow.step.${direction}_ids`]: ids,
		[`ctxflow.step.${direction}_kinds`]: ids.map(() => 'item'),
		[`ctxflow.step.${direction}_basis`]: ids.map(() => 'declared'),
	});

	const step = (run: NodeRun): Span => ({
		traceId,
		spanId: stepId(run),
		parentSpanId: spanId,
		name: run.node,
		// For an AI Agent, the same range as its turn.
		...graph.analyze(run).range,
		attributes: {
			...pipeline,
			'ctxflow.step.name': run.node,
			...edges('output', [stepKey(run.node, run.run)]),
			...edges('input', [...new Set(inputs(run))]),
		},
		// Never the message: it can hold data of the items.
		error: run.error && { type: errorType(run.error.name) },
	});

	const ranges = runs.map((run) => graph.analyze(run).range);
	const root: Span = {
		traceId,
		spanId,
		name: workflow.name ?? '',
		startMs: ranges.reduce((start, range) => Math.min(start, range.startMs), Infinity),
		endMs: ranges.reduce((end, range) => Math.max(end, range.endMs), 0),
		attributes: {
			...pipeline,
			'n8n.workflow.id': workflow.id,
			'n8n.workflow.name': workflow.name,
			'n8n.execution.id': context.getExecutionId(),
		},
	};
	const after = lastSent(data, node.name);
	const steps = runs.filter((run) => run.order > after);
	return {
		traceId,
		spanId,
		parentOf: (agentRun) => (agentRun ? stepId(agentRun) : spanId),
		spans: [root, ...steps.map(step)].map((span) => [encodeSpan(span)]),
	};
}

/** The run of the workflow so far, or `undefined` when the run data cannot be read. */
export function readWorkflowRun(
	context: IExecuteFunctions,
	graph: CallGraph | undefined,
): WorkflowRun | undefined {
	try {
		return graph && build(context, graph);
	} catch {
		return undefined;
	}
}

/** Workflow → Record: one run for this execution of the node, whatever the number of items. */
export async function recordWorkflow(
	context: IExecuteFunctions,
	graph: CallGraph | undefined,
): Promise<INodeExecutionData[]> {
	const items = context.getInputData();
	const run = readWorkflowRun(context, graph);
	if (!run) {
		const warning = 'The run data of the execution cannot be read: nothing is sent';
		return items.map((item, index) => withResult(item, index, { sent: false, warning }));
	}
	const server = await Server.open(context);
	const failures = server ? await server.send(run.spans) : [NO_CREDENTIAL];
	const failure = failures.find((each) => each !== undefined);
	hintNotSent(context, [failure], 'workflow runs');
	const result = {
		traceId: run.traceId,
		spanId: run.spanId,
		sent: failure === undefined,
		...(failure !== undefined && { warning: failure }),
	};
	return items.map((item, index) => withResult(item, index, result));
}
