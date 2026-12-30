import { AwsClient } from "aws4fetch";
import assert from "node:assert/strict";
import test from "node:test";
import {
	deliverAttachment,
	deliverPdfs,
	delivery,
	requireSigningConfig,
} from "../src/transfers.ts";

const file = {
	accountId: "a",
	folder: "INBOX",
	uid: 5,
	attachmentIndex: 0,
	filename: "invoice\r\n/£.txt",
	bytes: Buffer.from([0, 1, 255]),
	size: 3,
	contentType: "text/plain",
};
function fixture() {
	const objects = new Map();
	const env = {
		R2_ACCOUNT_ID: "a".repeat(32),
		R2_ACCESS_KEY_ID: "test",
		R2_SECRET_ACCESS_KEY: "synthetic-secret",
		EMAIL_EXPORTS: {
			async put(key, bytes, options) {
				objects.set(key, { bytes, ...options.httpMetadata });
			},
		},
	};
	return { env, objects };
}
const pdf = {
	accountId: "a",
	folder: "INBOX",
	uid: 1,
	ok: true,
	filename: "receipt.pdf",
	contentType: "application/pdf",
	size: 5,
	contentBase64: "JVBERi0=",
};
const batch = {
	status: "ok",
	count: 2,
	succeeded: 2,
	failed: 0,
	documents: [pdf, { ...pdf, uid: 2 }],
};
test("attachment URL matches an independent SigV4 GET fixture and omits filenames and credentials from the path", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1750000000123 });
	t.mock.method(crypto, "randomUUID", () => "01234567-89ab-4cde-8123-456789abcdef");
	const { env, objects } = fixture();
	const { transfer } = await deliverAttachment(env, file, "transfer");
	const url = new URL(transfer.url);
	assert.equal(url.protocol, "https:");
	assert.equal(url.host, env.R2_ACCOUNT_ID + ".r2.cloudflarestorage.com");
	assert.equal(
		url.pathname,
		"/email-mcp-exports/attachments/01234567-89ab-4cde-8123-456789abcdef",
	);
	assert.equal(url.searchParams.get("X-Amz-Expires"), "300");
	assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
	assert.equal(
		url.searchParams.get("X-Amz-Signature"),
		"bc7e41a4ad1d65249aef8d6f638e143481d2a8cc406db4e48016863c8ab7a4cd",
	);
	assert.equal(transfer.method, "GET");
	assert.equal(transfer.expiresAt, 1750000300000);
	assert.equal("headers" in transfer, false);
	assert.doesNotMatch(transfer.url, /invoice|synthetic-secret/);
	const stored = objects.get("attachments/01234567-89ab-4cde-8123-456789abcdef");
	assert.deepEqual(stored.bytes, file.bytes);
	assert.equal(stored.contentType, "application/octet-stream");
	assert.equal(stored.cacheControl, "private, no-store");
	assert.match(stored.contentDisposition, /invoice___%C2%A3.txt/);
});
test("PDF batch signs each object separately and omits inline data", async () => {
	const { env, objects } = fixture();
	assert.equal(delivery.parse(undefined), "transfer");
	requireSigningConfig(env);
	const result = await deliverPdfs(env, batch);
	assert.equal(objects.size, 2);
	assert.doesNotMatch(JSON.stringify(result), /contentBase64|synthetic-secret/);
	for (const doc of result.documents) {
		const url = new URL(doc.transfer.url);
		assert.match(url.pathname, /^\/email-mcp-exports\/pdf\/[a-f0-9-]{36}$/);
		const stored = objects.get(url.pathname.slice("/email-mcp-exports/".length));
		assert.equal(stored.contentType, "application/pdf");
		assert.equal(stored.bytes.toString(), "%PDF-");
	}
});
test("missing configuration fails early and base64 skips R2", async () => {
	assert.throws(() => requireSigningConfig({}), /delivery=base64/);
	const inline = await deliverAttachment({}, file, "base64");
	assert.equal(inline.contentBase64, file.bytes.toString("base64"));
	assert.equal("bytes" in inline, false);
	assert.equal("transfer" in inline, false);
});
test("partial R2 errors retain order, prior errors and correct counts without exposing bytes", async () => {
	const { env } = fixture();
	let writes = 0;
	env.EMAIL_EXPORTS.put = async () => {
		if (++writes === 1) throw Error("internal failure");
	};
	const result = await deliverPdfs(env, {
		...batch,
		count: 3,
		documents: [...batch.documents, { ok: false, uid: 3, error: "IMAP failure" }],
	});
	assert.deepEqual(
		result.documents.map((d) => d.uid),
		[1, 2, 3],
	);
	assert.equal(result.succeeded, 1);
	assert.equal(result.failed, 2);
	assert.equal(result.documents[2].error, "IMAP failure");
	assert.doesNotMatch(JSON.stringify(result), /contentBase64|internal failure/);
	assert.ok(result.documents[1].transfer.url);
});
test("inline base64 enforces the 4 MiB safety cap while transfer allows larger attachments", async () => {
	const { env, objects } = fixture();
	const oversized = {
		...file,
		bytes: Buffer.alloc(4 * 1024 * 1024 + 1, 0x41),
		size: 4 * 1024 * 1024 + 1,
	};
	await assert.rejects(
		() => deliverAttachment(env, oversized, "base64"),
		/4 MiB inline base64 limit/,
	);
	const transferred = await deliverAttachment(env, oversized, "transfer");
	assert.ok(transferred.transfer.url);
	assert.equal(objects.size, 1);
});
test("signing failure happens before uploading to R2 so no orphaned object is created", async (t) => {
	const { env, objects } = fixture();
	const sign = t.mock.method(AwsClient.prototype, "sign", async () => {
		throw new Error("signing failed");
	});
	await assert.rejects(
		() => deliverAttachment(env, file, "transfer"),
		/Could not prepare attachment transfer/,
	);
	assert.equal(sign.mock.callCount(), 1);
	assert.equal(objects.size, 0);
});
