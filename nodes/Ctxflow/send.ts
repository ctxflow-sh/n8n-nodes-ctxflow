/** Sends traces to ctxflow. A failure is a reason to report, never an error of the workflow. */
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { normalizeBaseUrl } from './baseUrl';
import { groupBySize, traceRequest } from './otlp';
import { PACKAGE_NAME, PACKAGE_VERSION } from './packageInfo';
import { asNumber, asRecord, asString, isRecord } from './values';

export const CREDENTIAL = 'ctxflowApi';
const SERVICE_NAME = 'n8n';
/** For all the requests of one execution of the node together. */
const TIMEOUT_MS = 10_000;
// Below 4 MB with room for the envelope of the request.
const MAX_SPAN_BYTES = 4_000_000 - 1_000;

interface Failure {
	reason: string;
	/** ctxflow did not answer, so the other requests are not tried. */
	unreachable?: boolean;
}

function requestFailure(error: unknown): Failure {
	const details = asRecord(error);
	// `httpCode` also holds codes such as ECONNREFUSED when no answer came.
	const status = Number(details.httpCode ?? asRecord(details.response).status);
	const message = asString(details.message) ?? 'unknown error';
	if (!(status > 0)) {
		return { reason: `ctxflow could not be reached: ${message}`, unreachable: true };
	}
	if (status === 401) return { reason: 'ctxflow refused the Ingest Key (HTTP 401)' };
	return { reason: `ctxflow answered HTTP ${status}: ${message}` };
}

/** ctxflow accepted the spans only with a 2xx answer that is an OTLP/JSON object. */
function answerFailure(response: unknown): Failure | undefined {
	const { statusCode, body } = asRecord(response);
	const status = asNumber(statusCode) ?? 0;
	if (status < 200 || status >= 300) return { reason: `ctxflow answered HTTP ${status}` };
	if (!isRecord(body)) {
		return { reason: 'The answer is not an OTLP response: check the Server URL' };
	}
	const partial = asRecord(body.partialSuccess);
	const rejected = Number(partial.rejectedSpans ?? 0);
	if (!(rejected > 0)) return undefined;
	const reason = asString(partial.errorMessage) ?? 'no reason given';
	return { reason: `ctxflow refused ${rejected} spans: ${reason}` };
}

/** The requests of one execution of the node to the server of the credential. */
export class Server {
	private readonly expired: Promise<never>;
	private unreachable?: Failure;

	private constructor(
		private readonly context: IExecuteFunctions,
		private readonly baseUrl: string,
		private readonly apiKey: string,
	) {
		// n8n replaces the abort signal of a request with its own, so the deadline is raced.
		const deadline = AbortSignal.timeout(TIMEOUT_MS);
		this.expired = new Promise<never>((_, reject) => {
			deadline.addEventListener('abort', () =>
				reject(new Error(`no answer in ${TIMEOUT_MS / 1000} seconds`)),
			);
		});
		// Handled also when no request gets as far as waiting for it.
		this.expired.catch(() => undefined);
	}

	/** `undefined` when the credential cannot be read. */
	static async open(context: IExecuteFunctions): Promise<Server | undefined> {
		try {
			const credentials = await context.getCredentials(CREDENTIAL);
			const baseUrl = normalizeBaseUrl(asString(credentials.baseUrl) ?? '');
			return new Server(context, baseUrl, asString(credentials.apiKey) ?? '');
		} catch {
			return undefined;
		}
	}

	/** n8n writes the headers of its own, such as `traceparent`, into `options.headers`. */
	private async request(
		path: string,
		options: { method: 'GET' | 'POST'; headers: IDataObject; body?: IDataObject },
	): Promise<{ response: unknown } | { failure: Failure }> {
		if (this.unreachable) return { failure: this.unreachable };
		options.headers['user-agent'] = `${PACKAGE_NAME}/${PACKAGE_VERSION}`;
		try {
			const request: Promise<unknown> = this.context.helpers.httpRequestWithAuthentication.call(
				this.context,
				CREDENTIAL,
				{
					...options,
					url: `${this.baseUrl}${path}`,
					json: true,
					timeout: TIMEOUT_MS,
					disableFollowRedirect: true,
					returnFullResponse: true,
				},
			);
			return { response: await Promise.race([request, this.expired]) };
		} catch (error) {
			const failure = requestFailure(error);
			if (failure.unreachable) this.unreachable = failure;
			return { failure };
		}
	}

	private reason(failure: Failure): string {
		return this.apiKey === '' ? failure.reason : failure.reason.split(this.apiKey).join('***');
	}

	/**
	 * Asks who the key is, with `headers` for n8n to write into. Returns why it could not, or
	 * `undefined`.
	 */
	async whoAmI(headers: IDataObject): Promise<string | undefined> {
		const result = await this.request('/v1/whoami', { method: 'GET', headers });
		return 'failure' in result ? this.reason(result.failure) : undefined;
	}

	/**
	 * Sends each trace (a list of encoded spans), several in one request when they fit. Returns,
	 * for each trace, why it was not sent, or `undefined`.
	 */
	async send(traces: IDataObject[][]): Promise<Array<string | undefined>> {
		const failures: Array<string | undefined> = traces.map(() => undefined);
		for (const group of groupBySize(traces, MAX_SPAN_BYTES)) {
			const result = await this.request('/v1/traces', {
				method: 'POST',
				headers: {},
				body: traceRequest(
					group.flatMap((index) => traces[index]),
					SERVICE_NAME,
					{ name: PACKAGE_NAME, version: PACKAGE_VERSION },
				),
			});
			const failure = 'failure' in result ? result.failure : answerFailure(result.response);
			if (!failure) continue;
			for (const index of group) failures[index] = this.reason(failure);
		}
		return failures;
	}
}

export const NO_CREDENTIAL = 'The ctxflow credential could not be read';
