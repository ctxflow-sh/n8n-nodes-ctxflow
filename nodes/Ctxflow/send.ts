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

/**
 * Sends each trace (a list of encoded spans), several in one request when they fit. Returns, for
 * each trace, why it was not sent, or `undefined`.
 */
export async function sendTraces(
	context: IExecuteFunctions,
	traces: IDataObject[][],
): Promise<Array<string | undefined>> {
	if (traces.length === 0) return [];
	let apiKey: string;
	let url: string;
	try {
		const credentials = await context.getCredentials(CREDENTIAL);
		apiKey = asString(credentials.apiKey) ?? '';
		url = `${normalizeBaseUrl(asString(credentials.baseUrl) ?? '')}/v1/traces`;
	} catch {
		return traces.map(() => 'The ctxflow credential could not be read');
	}

	const failures: Array<string | undefined> = traces.map(() => undefined);
	// n8n replaces the abort signal of a request with its own, so the deadline is raced.
	const deadline = AbortSignal.timeout(TIMEOUT_MS);
	const expired = new Promise<never>((_, reject) => {
		deadline.addEventListener('abort', () =>
			reject(new Error(`no answer in ${TIMEOUT_MS / 1000} seconds`)),
		);
	});
	// Handled also when no request gets as far as waiting for it.
	expired.catch(() => undefined);
	let unreachable: Failure | undefined;

	for (const group of groupBySize(traces, MAX_SPAN_BYTES)) {
		let failure = unreachable;
		if (!failure) {
			try {
				const request: Promise<unknown> = context.helpers.httpRequestWithAuthentication.call(
					context,
					CREDENTIAL,
					{
						method: 'POST',
						url,
						headers: { 'user-agent': `${PACKAGE_NAME}/${PACKAGE_VERSION}` },
						body: traceRequest(
							group.flatMap((index) => traces[index]),
							SERVICE_NAME,
							{ name: PACKAGE_NAME, version: PACKAGE_VERSION },
						),
						json: true,
						timeout: TIMEOUT_MS,
						disableFollowRedirect: true,
						returnFullResponse: true,
					},
				);
				failure = answerFailure(await Promise.race([request, expired]));
			} catch (error) {
				failure = requestFailure(error);
			}
			if (failure?.unreachable) unreachable = failure;
		}
		if (!failure) continue;
		const reason = apiKey === '' ? failure.reason : failure.reason.split(apiKey).join('***');
		for (const index of group) failures[index] = reason;
	}
	return failures;
}
