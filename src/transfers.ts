import { Buffer } from "node:buffer";
import { AwsClient } from "aws4fetch";
import { z } from "zod";
import type { MailService } from "./mail/mail-service.ts";
import { assertInlineAttachmentSize } from "./mail/safety.ts";
import type { MailEnv } from "./mail/types.ts";

type Env = Pick<
	MailEnv,
	"EMAIL_EXPORTS" | "R2_ACCOUNT_ID" | "R2_ACCESS_KEY_ID" | "R2_SECRET_ACCESS_KEY"
>;
type Attachment = Awaited<ReturnType<MailService["getAttachment"]>>;
type Export = Awaited<ReturnType<MailService["exportMessagePdf"]>>;
const lifetimeSeconds = 300;
export const delivery = z
	.enum(["transfer", "base64"])
	.default("transfer")
	.describe(
		"Defaults to transfer. GET transfer.url directly within five minutes without credentials or redirects. Anyone with the URL can download the file. Keep URLs private. Choose base64 for inline bytes without R2 storage.",
	);
export const transferSchema = z.object({
	url: z.string().url().describe("Private presigned GET URL. No headers or sign-in needed."),
	method: z.literal("GET"),
	expiresAt: z
		.number()
		.int()
		.describe("Expiry in Unix milliseconds. Retries allowed before expiry."),
	size: z.number().int().nonnegative(),
});

export function requireSigningConfig(env: Env) {
	if (
		!env.EMAIL_EXPORTS ||
		!/^[a-f0-9]{32}$/i.test(env.R2_ACCOUNT_ID) ||
		!env.R2_ACCESS_KEY_ID ||
		!env.R2_SECRET_ACCESS_KEY
	)
		throw new Error(
			"R2 file transfers are not configured. Use delivery=base64 or configure the export bucket and signing credentials.",
		);
}

async function upload(env: Env, kind: "pdf" | "attachments", bytes: Buffer, filename: string) {
	const key = kind + "/" + crypto.randomUUID();
	// Keep mailbox data out of object paths and signed query strings.
	const name = filename.replace(/[\p{Cc}/\\]/gu, "_") || "download";
	const encoded = encodeURIComponent(name).replace(
		/['()*]/g,
		(c) => "%" + c.charCodeAt(0).toString(16),
	);
	const client = new AwsClient({
		service: "s3",
		region: "auto",
		accessKeyId: env.R2_ACCESS_KEY_ID,
		secretAccessKey: env.R2_SECRET_ACCESS_KEY,
	});
	const url = new URL(
		"https://" + env.R2_ACCOUNT_ID + ".r2.cloudflarestorage.com/email-mcp-exports/" + key,
	);
	url.searchParams.set("X-Amz-Expires", String(lifetimeSeconds));
	const issuedAt = Math.floor(Date.now() / 1000) * 1000;
	const datetime = new Date(issuedAt).toISOString().replace(/[:-]|\.000/g, "");
	const signed = await client.sign(url, { method: "GET", aws: { signQuery: true, datetime } });
	await env.EMAIL_EXPORTS.put(key, bytes, {
		httpMetadata: {
			contentType: kind === "pdf" ? "application/pdf" : "application/octet-stream",
			contentDisposition: "attachment; filename*=UTF-8''" + encoded,
			cacheControl: "private, no-store",
		},
	});
	return transferSchema.parse({
		url: signed.url,
		method: "GET",
		expiresAt: issuedAt + lifetimeSeconds * 1000,
		size: bytes.length,
	});
}

export async function deliverAttachment(env: Env, file: Attachment, mode: "transfer" | "base64") {
	const { bytes, ...metadata } = file;
	if (mode === "base64") {
		assertInlineAttachmentSize(bytes.byteLength);
		return { ...metadata, contentBase64: bytes.toString("base64") };
	}
	try {
		return {
			...metadata,
			transfer: await upload(env, "attachments", bytes, file.filename ?? "attachment"),
		};
	} catch {
		throw new Error("Could not prepare attachment transfer. Retry or use delivery=base64.");
	}
}
export async function deliverPdfs(env: Env, result: Export) {
	const documents = [];
	for (const document of result.documents) {
		if (!document.ok) {
			documents.push(document);
			continue;
		}
		const { contentBase64, ...metadata } = document;
		try {
			const bytes = Buffer.from(contentBase64, "base64");
			if (bytes.length !== document.size) throw new Error("Invalid PDF size");
			const transfer = await upload(env, "pdf", bytes, document.filename);
			documents.push({ ...metadata, transfer });
		} catch {
			const { accountId, folder, uid, subject } = metadata;
			documents.push({
				accountId,
				folder,
				uid,
				subject,
				ok: false,
				error: "Could not prepare PDF transfer. Retry or use delivery=base64.",
			});
		}
	}
	const succeeded = documents.filter((doc) => doc.ok).length;
	return { ...result, documents, succeeded, failed: documents.length - succeeded };
}
