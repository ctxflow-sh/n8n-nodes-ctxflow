import {
	NodeConnectionTypes,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

import { CallGraph } from './callGraph';
import { properties } from './description';
import { link } from './link';
import { record } from './record';
import { RunData } from './runData';
import { CREDENTIAL } from './send';

function readRunData(context: IExecuteFunctions): CallGraph | undefined {
	try {
		const data = RunData.read(context);
		return data && new CallGraph(data);
	} catch {
		return undefined;
	}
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
		const graph = readRunData(this);
		const operation = this.getNodeParameter('operation', 0, 'record');
		return [await (operation === 'link' ? link(this, graph) : record(this, graph))];
	}
}
