/** Sends traces to ctxflow. A failure is a reason to report, never an error of the workflow. */
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { normalizeBaseUrl } from './baseUrl';
import { groupBySize, traceRequest } from './otlp';
import { PACKAGE_NAME, PACKAGE_VERSION } from './packageInfo';
import { asRecord, asString } from './values';

export const CREDENTIAL = 'ctxflowApi';
const TIMEOUT_MS = 10_000;
// Below 4 MB with room for the envelope of the request.
const MAX_SPAN_BYTES = 4_000_000 - 1_000;

function failureReason(error: unknown, apiKey: string): string {
	const details = asRecord(error);
	// `httpCode` also holds codes such as ECONNREFUSED when no answer came.
	const status = Number(details.httpCode ?? asRecord(details.response).status);
	const message = !(status > 0)
		? `ctxflow could not be reached: ${asString(details.message) ?? 'unknown error'}`
		: status === 401
			? 'ctxflow refused the Ingest Key (HTTP 401)'
			: `ctxflow answered HTTP ${status}: ${asString(details.message) ?? ''}`;
	return apiKey === '' ? message : message.split(apiKey).join('***');
}

function rejection(response: unknown): string | undefined {
	const partial = asRecord(asRecord(response).partialSuccess);
	const rejected = Number(partial.rejectedSpans ?? 0);
	if (!(rejected > 0)) return undefined;
	return `ctxflow refused ${rejected} spans: ${asString(partial.errorMessage) ?? 'no reason given'}`;
}

/**
 * Sends each trace (a list of encoded spans), several in one request when they fit. Returns, for
 * each trace, why it was not sent, or `undefined`.
 */
export async function sendTraces(
	context: IExecuteFunctions,
	traces: IDataObject[][],
	serviceName: string,
): Promise<Array<string | undefined>> {
	const failures: Array<string | undefined> = traces.map(() => undefined);
	if (traces.length === 0) return failures;
	const credentials = await context.getCredentials(CREDENTIAL);
	const apiKey = asString(credentials.apiKey) ?? '';
	const url = `${normalizeBaseUrl(asString(credentials.baseUrl) ?? '')}/v1/traces`;

	for (const group of groupBySize(traces, MAX_SPAN_BYTES)) {
		let failure: string | undefined;
		try {
			const response: unknown = await context.helpers.httpRequestWithAuthentication.call(
				context,
				CREDENTIAL,
				{
					method: 'POST',
					url,
					headers: { 'user-agent': `${PACKAGE_NAME}/${PACKAGE_VERSION}` },
					body: traceRequest(
						group.flatMap((index) => traces[index]),
						serviceName,
						{ name: PACKAGE_NAME, version: PACKAGE_VERSION },
					),
					json: true,
					timeout: TIMEOUT_MS,
				},
			);
			failure = rejection(response);
		} catch (error) {
			failure = failureReason(error, apiKey);
		}
		for (const index of group) failures[index] = failure;
	}
	return failures;
}
