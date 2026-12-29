/** What a user may paste after the server address: slashes, `/v1` or `/v1/traces`. */
export const BASE_URL_SUFFIX = /(\/+v1(\/+traces)?)?\/*$/;

export function normalizeBaseUrl(url: string): string {
	return url.trim().replace(BASE_URL_SUFFIX, '');
}
