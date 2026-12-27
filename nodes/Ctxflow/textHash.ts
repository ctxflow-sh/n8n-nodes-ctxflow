import { createHash } from 'node:crypto';

// Unicode White_Space as an explicit class: `\s` also matches U+FEFF and misses U+0085.
const WHITE_SPACE_RUN =
	/[\t\n\v\f\r\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/gu;

/**
 * sha256 (hex) of the text in NFC, with each run of white space as one space, trimmed.
 * Empty string when nothing is left. The same rule as the ctxflow SDKs.
 */
export function textHash(text: string): string {
	const normalized = text.normalize('NFC').replace(WHITE_SPACE_RUN, ' ').replace(/^ | $/g, '');
	return normalized === '' ? '' : createHash('sha256').update(normalized).digest('hex');
}
