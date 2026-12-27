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

	/** The value, or `failed` when its expression throws. */
	read(name: string, fallback: string | boolean = ''): { value: unknown; failed: boolean } {
		try {
			return {
				value: this.context.getNodeParameter(name, this.itemIndex, fallback),
				failed: false,
			};
		} catch {
			return { value: undefined, failed: true };
		}
	}

	text(name: string): string {
		try {
			return asText(this.read(name).value);
		} catch {
			return '';
		}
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
