export const MAX_IMAP_LITERAL_BYTES = 12 * 1024 * 1024;
export const MAX_IMAP_LINE_BYTES = 1024 * 1024;
export const MAX_INLINE_ATTACHMENT_BYTES = 4 * 1024 * 1024;

export class SmtpResponseError extends Error {
	readonly code: number;

	constructor(code: number, message: string) {
		super(message);
		this.name = "SmtpResponseError";
		this.code = code;
	}
}

export class SmtpDeliveryUnknownError extends Error {
	readonly originalError: unknown;

	constructor(originalError: unknown) {
		super(
			"SMTP delivery status is unknown after message data was transmitted. Do not retry automatically; verify Sent Items and recipient delivery first.",
		);
		this.name = "SmtpDeliveryUnknownError";
		this.originalError = originalError;
	}
}

export function classifySmtpDataFailure(error: unknown): Error {
	return error instanceof SmtpResponseError && error.code >= 400 && error.code < 600
		? error
		: new SmtpDeliveryUnknownError(error);
}

export function assertImapLiteralSize(length: number): void {
	if (!Number.isSafeInteger(length) || length < 0 || length > MAX_IMAP_LITERAL_BYTES)
		throw new Error("IMAP response exceeds the 12 MiB safety limit");
}

export function assertInlineAttachmentSize(length: number): void {
	if (!Number.isSafeInteger(length) || length < 0 || length > MAX_INLINE_ATTACHMENT_BYTES)
		throw new Error(
			"Attachment exceeds the 4 MiB inline base64 limit; use delivery=transfer instead",
		);
}

export function requireUidPlus(capabilities: string[]): void {
	if (!capabilities.some((capability) => capability.toUpperCase() === "UIDPLUS"))
		throw new Error("Targeted permanent deletion requires IMAP UIDPLUS");
}

export function assertDraft(flags: string[]): void {
	if (flags.some((flag) => flag.toLowerCase() === "\\deleted"))
		throw new Error("Deleted drafts cannot be sent or edited");
	if (!flags.some((flag) => flag.toLowerCase() === "\\draft"))
		throw new Error("Only messages marked as IMAP drafts can be sent or edited");
}

export function quoteImap(value: string): string {
	for (const char of value) {
		const code = char.charCodeAt(0);
		if (code < 32 || code === 127)
			throw new Error("Invalid control character in IMAP argument");
	}
	return `"${value.replace(/(["\\])/g, "\\$1")}"`;
}

export function assertImapCommandLine(value: string): void {
	if (/[\r\n\0]/.test(value))
		throw new Error("Invalid IMAP command: unexpected control character");
}

export function usesMicrosoftOAuthRefresh(account: { imap: { host: string } }): boolean {
	return account.imap.host.trim().toLowerCase() === "outlook.office365.com";
}

export async function redactSmtpAuthentication<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch {
		// SMTP command text and server responses can contain encoded credentials.
		throw new Error("SMTP authentication failed");
	}
}

export function stripBccHeader(source: string): string {
	const boundary = /\r?\n\r?\n/.exec(source);
	if (!boundary) throw new Error("Invalid MIME header/body separator");
	const newline = boundary[0].startsWith("\r\n") ? "\r\n" : "\n";
	const kept: string[] = [];
	let skip = false;
	for (const line of source.slice(0, boundary.index).split(/\r?\n/)) {
		if (!/^[ \t]/.test(line)) skip = /^bcc:/i.test(line);
		if (!skip) kept.push(line);
	}
	return kept.join(newline) + source.slice(boundary.index);
}
