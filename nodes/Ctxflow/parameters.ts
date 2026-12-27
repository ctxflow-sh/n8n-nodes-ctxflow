/** The parameters of the node for one item. An expression that fails never stops the node. */
import type { IExecuteFunctions } from 'n8n-workflow';

import { asRecord, asText } from './values';

export class Parameters {
	/** Why a field is not what the user meant; each warning names its field. */
	readonly warnings: string[] = [];

	constructor(
		private readonly context: IExecuteFunctions,
		private readonly itemIndex: number,
	) {}

	/** A boolean or a text, or `undefined` when the expression throws. */
	read(name: string, fallback: string | boolean = ''): string | boolean | undefined {
		try {
			const value: unknown = this.context.getNodeParameter(name, this.itemIndex, fallback);
			return typeof value === 'boolean' ? value : asText(value);
		} catch {
			return undefined;
		}
	}

	text(name: string): string {
		return String(this.read(name) ?? '');
	}

	private holdsExpression(name: string): boolean {
		const value = name
			.split('.')
			.reduce<unknown>((parent, key) => asRecord(parent)[key], this.context.getNode().parameters);
		return typeof value === 'string' && value.startsWith('=');
	}

	/** A field that may be left empty, but not by an expression that gives nothing. */
	optionalText(name: string, label: string): string {
		const text = this.text(name);
		if (text === '' && this.holdsExpression(name)) {
			this.warnings.push(`${label} is empty: its expression gave nothing`);
		}
		return text;
	}
}
