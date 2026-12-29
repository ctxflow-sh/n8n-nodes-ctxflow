/** The runs of a node in time, to tell which of them was running when a tool of it ran. */
import type { NodeRun } from './runData';

const endOf = (run: NodeRun) => run.startMs + run.durationMs;

export class Timeline {
	private readonly runs: NodeRun[];
	/** The latest end among each run and those before it. */
	private readonly latestEnds: number[] = [];

	constructor(runs: NodeRun[]) {
		this.runs = [...runs].sort((a, b) => a.order - b.order);
		for (const run of this.runs) {
			this.latestEnds.push(Math.max(endOf(run), this.latestEnds.at(-1) ?? 0));
		}
	}

	/** The runs that started before `tool` and ended after it. */
	holding(tool: NodeRun): NodeRun[] {
		// How many runs started before the tool; n8n numbers the node runs as they start.
		let low = 0;
		let high = this.runs.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (this.runs[middle].order < tool.order) low = middle + 1;
			else high = middle;
		}
		const holding: NodeRun[] = [];
		for (let at = low - 1; at >= 0 && this.latestEnds[at] >= endOf(tool); at--) {
			const run = this.runs[at];
			if (run.startMs <= tool.startMs && endOf(run) >= endOf(tool)) holding.push(run);
		}
		return holding;
	}
}
