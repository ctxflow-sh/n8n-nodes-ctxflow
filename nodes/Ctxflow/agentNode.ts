/** What the workflow says about the node that the AI Agent Node field names. */
import { NodeConnectionTypes, type IExecuteFunctions } from 'n8n-workflow';

const AGENT_TYPE = '@n8n/n8n-nodes-langchain.agent';

/** Whether the workflow has a node with this name, run or not. */
export function nodeExists(context: IExecuteFunctions, name: string, itemIndex: number): boolean {
	// Braces would end the expression early.
	const quoted = JSON.stringify(name).replace(/\{/g, '\\u007b').replace(/\}/g, '\\u007d');
	try {
		return context.evaluateExpression(`{{ $(${quoted}).isExecuted }}`, itemIndex) !== undefined;
	} catch {
		return false;
	}
}

/**
 * An upstream node has a known type. For a node elsewhere in the workflow, a connected model is the
 * sign of an agent.
 */
export function isAgent(context: IExecuteFunctions, name: string): boolean {
	const upstream = context
		.getParentNodes(context.getNode().name)
		.find((node) => node.name === name);
	if (upstream) return upstream.type === AGENT_TYPE;
	const models = context.getParentNodes(name, {
		connectionType: NodeConnectionTypes.AiLanguageModel,
	});
	return models.length > 0;
}
