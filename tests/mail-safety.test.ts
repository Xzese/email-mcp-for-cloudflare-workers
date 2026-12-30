import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { encrypt } from "../src/crypto.ts";
import { buildDraftMessage } from "../src/mail/mime.ts";
import {
	assertDraft,
	assertImapCommandLine,
	assertImapLiteralSize,
	assertInlineAttachmentSize,
	classifySmtpDataFailure,
	MAX_IMAP_LINE_BYTES,
	MAX_IMAP_LITERAL_BYTES,
	MAX_INLINE_ATTACHMENT_BYTES,
	quoteImap,
	redactSmtpAuthentication,
	requireUidPlus,
	SmtpDeliveryUnknownError,
	SmtpResponseError,
	stripBccHeader,
	usesMicrosoftOAuthRefresh,
} from "../src/mail/safety.ts";
import type { MailAccount } from "../src/mail/types.ts";

const { transformSync } = await import("esbuild");
const sourceRoot = new URL("../src/", import.meta.url);
const compiled = new Map(
	readdirSync(sourceRoot, { recursive: true })
		.filter((name) => name.endsWith(".ts"))
		.map((name) => {
			const url = new URL(name, sourceRoot);
			return [
				url.href,
				transformSync(readFileSync(url, "utf8"), {
					loader: "ts",
					format: "esm",
					target: "es2022",
				}).code,
			];
		}),
);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "cloudflare:sockets")
			return {
				url: 'data:text/javascript,export function connect() { throw new Error("Unexpected network connection in safety test"); }',
				shortCircuit: true,
			};
		if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
			const url = new URL(`${specifier}.ts`, context.parentURL);
			if (existsSync(url)) return nextResolve(url.href, context);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (compiled.has(url))
			return { format: "module", shortCircuit: true, source: compiled.get(url) };
		return nextLoad(url, context);
	},
});

const { AccountStore } = await import("../src/mail/account-store.ts");
const { MailService } = await import("../src/mail/mail-service.ts");
const { NativeImapSession } = await import("../src/mail/native-imap.ts");
const { NativeSmtpSession } = await import("../src/mail/native-smtp.ts");

const encryptionKey = Buffer.alloc(32, 7).toString("base64");

function makeAccount(overrides: Partial<MailAccount> = {}): MailAccount {
	return {
		id: "acc-1",
		name: "Test Account",
		email: "user@example.com",
		imap: { host: "imap.example.com", port: 993, secure: true },
		smtp: { host: "smtp.example.com", port: 465, secure: true },
		auth: { type: "password", password: "super-secret-password" },
		...overrides,
	};
}

function makeStreamSession(chunks: Uint8Array[]) {
	const writes: string[] = [];
	let closed = false;
	let index = 0;
	const reader = {
		async read() {
			if (index >= chunks.length) return { done: true, value: undefined };
			return { done: false, value: chunks[index++] };
		},
		releaseLock() {},
	};
	const writer = {
		async write(chunk: Uint8Array) {
			writes.push(new TextDecoder().decode(chunk));
		},
		releaseLock() {},
	};
	const socket = {
		async close() {
			closed = true;
		},
	};
	return { reader, writer, socket, writes, isClosed: () => closed };
}

test("permanent deletion requires UIDPLUS", () => {
	assert.throws(() => requireUidPlus(["IMAP4rev1"]), /requires IMAP UIDPLUS/);
	assert.doesNotThrow(() => requireUidPlus(["IMAP4rev1", "uidplus"]));
});

test("only drafts can be sent or edited", () => {
	assert.throws(() => assertDraft(["\\Seen"]), /Only messages marked as IMAP drafts/);
	assert.doesNotThrow(() => assertDraft(["\\Draft"]));
	assert.doesNotThrow(() => assertDraft(["\\draft"]));
	assert.throws(() => assertDraft(["\\Draft", "\\DELETED", "\\Seen"]), /Deleted drafts/);
});

test("IMAP quoting and command validation reject control characters", () => {
	for (const char of ["\r", "\n", "\0", "\x7f"]) {
		assert.throws(() => quoteImap("inbox" + char), /Invalid control character/);
	}
	assert.equal(quoteImap('a"b\\c'), '"a\\"b\\\\c"');
	assert.throws(() => assertImapCommandLine("NOOP\r\nLOGOUT"), /unexpected control character/);
	assert.doesNotThrow(() => assertImapCommandLine('SELECT "INBOX"'));
});

test("binary payload size limits are enforced", () => {
	assert.throws(() => assertImapLiteralSize(MAX_IMAP_LITERAL_BYTES + 1), /12 MiB/);
	assert.throws(() => assertImapLiteralSize(Infinity), /12 MiB/);
	assert.throws(() => assertImapLiteralSize(-1), /12 MiB/);
	assert.doesNotThrow(() => assertImapLiteralSize(MAX_IMAP_LITERAL_BYTES));
	assert.throws(() => assertInlineAttachmentSize(MAX_INLINE_ATTACHMENT_BYTES + 1), /4 MiB/);
	assert.doesNotThrow(() => assertInlineAttachmentSize(MAX_INLINE_ATTACHMENT_BYTES));
});

test("BCC removal preserves body text and folded non-BCC headers", () => {
	const source =
		"From: a@example.com\r\nBcc: hidden@example.com\r\n hidden2@example.com\r\nSubject: test\r\n\r\nBcc: body line\r\n";
	assert.equal(
		stripBccHeader(source),
		"From: a@example.com\r\nSubject: test\r\n\r\nBcc: body line\r\n",
	);
	assert.equal(
		stripBccHeader("From: a@example.com\r\nBcc: hidden@example.com\r\n\r\nbody"),
		"From: a@example.com\r\n\r\nbody",
	);
	assert.equal(stripBccHeader("Subject: test\n\nbody"), "Subject: test\n\nbody");
	assert.equal(
		stripBccHeader("Subject: folded\r\n continuation\r\n\r\nbody"),
		"Subject: folded\r\n continuation\r\n\r\nbody",
	);
	assert.throws(() => stripBccHeader("invalid message"), /Invalid MIME/);
});

test("SMTP authentication failure redacts credential text", async () => {
	await assert.rejects(
		redactSmtpAuthentication(async () => {
			throw new Error("SMTP U0VDUkVU failed (535): invalid credentials");
		}),
		(error: unknown) =>
			error instanceof Error && error.message === "SMTP authentication failed",
	);
	assert.equal(await redactSmtpAuthentication(async () => 42), 42);
});

test("Microsoft OAuth refresh is gated to Outlook IMAP host", () => {
	assert.equal(usesMicrosoftOAuthRefresh({ imap: { host: "outlook.office365.com" } }), true);
	assert.equal(usesMicrosoftOAuthRefresh({ imap: { host: " OUTLOOK.OFFICE365.COM " } }), true);
	assert.equal(usesMicrosoftOAuthRefresh({ imap: { host: "imap.gmail.com" } }), false);
	assert.equal(
		usesMicrosoftOAuthRefresh({ imap: { host: "evil.outlook.office365.com.attacker.test" } }),
		false,
	);
});

test("SMTP post-DATA failure classification preserves explicit rejections and flags transport failures", () => {
	const rejected = new SmtpResponseError(550, "SMTP connection failed (550): rejected");
	assert.equal(classifySmtpDataFailure(rejected), rejected);

	const unknown = classifySmtpDataFailure(new Error("SMTP server closed the connection"));
	assert.ok(unknown instanceof SmtpDeliveryUnknownError);
	assert.match(unknown.message, /Do not retry automatically/);
});

test("NativeImapSession.delete fails closed before setting \\Deleted when UIDPLUS is absent", async (t) => {
	const session = new NativeImapSession(makeAccount()) as any;
	const commands: string[] = [];
	t.mock.method(session, "select", async () => {});
	t.mock.method(session, "capabilities", async () => ["IMAP4rev1", "MOVE"]);
	t.mock.method(session, "command", async (cmd: string) => {
		commands.push(cmd);
		return [];
	});

	await assert.rejects(() => session.delete("INBOX", [10, 11]), /requires IMAP UIDPLUS/);
	assert.deepEqual(commands, []);
});

test("NativeImapSession.delete uses UID EXPUNGE when UIDPLUS is advertised", async (t) => {
	const session = new NativeImapSession(makeAccount()) as any;
	const commands: string[] = [];
	t.mock.method(session, "select", async () => {});
	t.mock.method(session, "capabilities", async () => ["IMAP4rev1", "uidplus"]);
	t.mock.method(session, "command", async (cmd: string) => {
		commands.push(cmd);
		return [];
	});

	await session.delete("INBOX", [10, 11]);
	assert.deepEqual(commands, ["UID STORE 10,11 +FLAGS.SILENT (\\Deleted)", "UID EXPUNGE 10,11"]);
});

test("NativeImapSession reads chunked literals without corruption and enforces line/literal limits", async () => {
	const encoder = new TextEncoder();
	const session = new NativeImapSession(makeAccount()) as any;
	const stream = makeStreamSession([
		encoder.encode("* 1 FETCH (UID 5 BODY[] {11}\r\nhello "),
		encoder.encode("world)\r\nA0001 OK Fetch complete\r\n"),
	]);
	session.reader = stream.reader;
	session.writer = stream.writer;
	session.socket = stream.socket;

	const responses = await session.command("UID FETCH 5 (UID BODY[])");
	assert.equal(responses.length, 2);
	assert.equal(new TextDecoder().decode(responses[0].literal), "hello world");

	// Oversized literal marks stream broken so close() skips LOGOUT.
	const oversized = new NativeImapSession(makeAccount()) as any;
	const overStream = makeStreamSession([
		encoder.encode(`* 1 FETCH (BODY[] {${MAX_IMAP_LITERAL_BYTES + 1}}\r\n`),
	]);
	oversized.reader = overStream.reader;
	oversized.writer = overStream.writer;
	oversized.socket = overStream.socket;
	await assert.rejects(() => oversized.command("UID FETCH 5 (BODY[])"), /12 MiB/);
	assert.equal(oversized.broken, true);
	await oversized.close();
	assert.equal(
		overStream.writes.some((write) => write.includes("LOGOUT")),
		false,
	);
	assert.equal(overStream.isClosed(), true);

	// Oversized line fails explicitly.
	const longLine = new NativeImapSession(makeAccount()) as any;
	const longStream = makeStreamSession([new Uint8Array(MAX_IMAP_LINE_BYTES + 16).fill(65)]);
	longLine.reader = longStream.reader;
	longLine.writer = longStream.writer;
	longLine.socket = longStream.socket;
	await assert.rejects(() => longLine.command("NOOP"), /response line exceeds/);
});

test("NativeSmtpSession redacts password on auth failure", async (t) => {
	const password = "very-secret-smtp-password";
	const encodedPassword = btoa(password);
	const session = new NativeSmtpSession(
		makeAccount({ auth: { type: "password", password } }),
	) as any;
	t.mock.method(session, "open", async () => {});
	t.mock.method(session, "quit", async () => {});
	let step = 0;
	t.mock.method(session, "write", async () => {});
	t.mock.method(session, "readLine", async () => {
		const responses = [
			"220 smtp.example.com ESMTP",
			"250-smtp.example.com",
			"250 AUTH LOGIN",
			"334 VXNlcm5hbWU6",
			"334 UGFzc3dvcmQ6",
			"535 5.7.8 Authentication credentials invalid",
		];
		return responses[step++];
	});

	await assert.rejects(
		() => session.testConnection(),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(error.message, "SMTP authentication failed");
			assert.doesNotMatch(error.message, new RegExp(encodedPassword));
			return true;
		},
	);
});

test("NativeSmtpSession distinguishes explicit 5xx DATA rejection from ambiguous transport failure", async (t) => {
	const draft = buildDraftMessage("user@example.com", {
		to: "dest@example.com",
		bcc: "secret@example.com",
		subject: "Delivery test",
		text: "Line 1\nBcc: keep this body line\n.dot-stuffed line",
	});

	// 1) Explicit 550 after DATA -> preserves SmtpResponseError and sends QUIT.
	const rejectedSession = new NativeSmtpSession(makeAccount()) as any;
	let rejectedQuit = false;
	const outgoingPayloads: string[] = [];
	t.mock.method(rejectedSession, "open", async () => {});
	t.mock.method(rejectedSession, "handshakeAndAuthenticate", async () => {});
	t.mock.method(rejectedSession, "command", async () => []);
	t.mock.method(rejectedSession, "write", async (payload: string) => {
		outgoingPayloads.push(payload);
	});
	t.mock.method(rejectedSession, "expect", async () => {
		throw new SmtpResponseError(550, "SMTP connection failed (550): Message rejected");
	});
	t.mock.method(rejectedSession, "quit", async () => {
		rejectedQuit = true;
	});

	await assert.rejects(
		() => rejectedSession.sendRaw(draft.source),
		(error: unknown) => error instanceof SmtpResponseError && error.code === 550,
	);
	assert.equal(rejectedQuit, true);
	// Header Bcc is stripped, body "Bcc:" line is preserved, leading dot is dot-stuffed.
	assert.doesNotMatch(outgoingPayloads[0], /^Bcc: secret@example\.com/m);
	assert.match(outgoingPayloads[0], /\r\n\r\n[\s\S]*Bcc: keep this body line/);
	assert.match(outgoingPayloads[0], /\r\n\.\.dot-stuffed line/);

	// 2) Transport drop after DATA -> SmtpDeliveryUnknownError and closes socket without QUIT.
	const uncertainSession = new NativeSmtpSession(makeAccount()) as any;
	let uncertainQuit = false;
	let socketClosed = false;
	uncertainSession.socket = {
		async close() {
			socketClosed = true;
		},
	};
	t.mock.method(uncertainSession, "open", async () => {});
	t.mock.method(uncertainSession, "handshakeAndAuthenticate", async () => {});
	t.mock.method(uncertainSession, "command", async () => []);
	t.mock.method(uncertainSession, "write", async () => {});
	t.mock.method(uncertainSession, "expect", async () => {
		throw new Error("SMTP server closed the connection");
	});
	t.mock.method(uncertainSession, "quit", async () => {
		uncertainQuit = true;
	});

	await assert.rejects(
		() => uncertainSession.sendRaw(draft.source),
		(error: unknown) =>
			error instanceof SmtpDeliveryUnknownError &&
			/Do not retry automatically/.test(error.message),
	);
	assert.equal(uncertainQuit, false);
	assert.equal(socketClosed, true);
});

test("MailService.sendDraft rejects non-draft messages before SMTP", async (t) => {
	const account = makeAccount();
	let data = await encrypt(new TextEncoder().encode(JSON.stringify([account])), encryptionKey);
	const kv = {
		async get() {
			return data;
		},
		async put(_key: string, value: ArrayBuffer) {
			data = value;
		},
	};
	const store = new AccountStore(kv as unknown as KVNamespace, encryptionKey);
	const mail = new MailService(store);

	t.mock.method(NativeImapSession.prototype, "connect", async () => {});
	t.mock.method(NativeImapSession.prototype, "close", async () => {});
	t.mock.method(NativeImapSession.prototype, "getMessage", async () => ({
		source: buildDraftMessage("user@example.com", {
			to: "dest@example.com",
			subject: "Not a draft",
			text: "Hello",
		}).source,
		flags: ["\\Seen"],
	}));
	const sendRaw = t.mock.method(NativeSmtpSession.prototype, "sendRaw", async () => {
		assert.fail("SMTP must not be called for non-draft messages");
	});

	await assert.rejects(
		() => mail.sendDraft("acc-1", "INBOX", 7),
		/Only messages marked as IMAP drafts/,
	);
	assert.equal(sendRaw.mock.callCount(), 0);
});

test("MailService skips Microsoft OAuth refresh for non-Outlook OAuth accounts", async (t) => {
	const nonOutlookOAuth = makeAccount({
		imap: { host: "imap.gmail.com", port: 993, secure: true },
		auth: {
			type: "oauth2",
			accessToken: "existing-token",
			refreshToken: "google-refresh-token",
			clientId: "google-client-id",
			expiresAt: Date.now() - 60_000,
		},
	});
	let data = await encrypt(
		new TextEncoder().encode(JSON.stringify([nonOutlookOAuth])),
		encryptionKey,
	);
	const kv = {
		async get() {
			return data;
		},
		async put(_key: string, value: ArrayBuffer) {
			data = value;
		},
	};
	const store = new AccountStore(kv as unknown as KVNamespace, encryptionKey);
	const mail = new MailService(store);

	const fetchMock = t.mock.method(globalThis, "fetch", async () => {
		assert.fail("Microsoft OAuth refresh must not run for non-Outlook hosts");
	});
	t.mock.method(NativeImapSession.prototype, "connect", async () => {});
	t.mock.method(NativeImapSession.prototype, "close", async () => {});
	t.mock.method(NativeImapSession.prototype, "listFolders", async () => []);

	await mail.listFolders("acc-1");
	assert.equal(fetchMock.mock.callCount(), 0);
});

function imapTranscript(...lines: string[]) {
	const session = new NativeImapSession(makeAccount()) as any;
	const stream = makeStreamSession(lines.map((line) => new TextEncoder().encode(line)));
	Object.assign(session, stream);
	return { session, stream };
}

test("Gmail reuses the automatic Sent UID and never appends on a delayed or missing match", async () => {
	const account = makeAccount({
		imap: { host: "imap.gmail.com", port: 993, secure: true },
		smtp: { host: "smtp.gmail.com", port: 465, secure: true },
	});
	for (const id of ["<test@example.com>", "<other@example.com>", undefined]) {
		const session = new NativeImapSession(account);
		const header = `Message-ID: ${id}\r\n\r\n`;
		const stream = makeStreamSession([
			new TextEncoder().encode(
				'* LIST (\\Sent) "/" "Sent"\r\nA0001 OK listed\r\nA0002 OK examined\r\n' +
					(id
						? `* SEARCH 102\r\nA0003 OK found\r\n* 1 FETCH (UID 102 FLAGS (\\Seen) BODY[] {${header.length}}\r\n${header})\r\nA0004 OK fetched\r\n`
						: "* SEARCH\r\nA0003 OK empty\r\n"),
			),
		]);
		Object.assign(session, stream);
		const saved = session.saveSent(new Uint8Array(), "<test@example.com>");
		if (id === "<test@example.com>")
			assert.deepEqual(await saved, { folder: "Sent", uid: 102 });
		else await assert.rejects(saved, /not yet confirmed/);
		assert.ok(!stream.writes.some((line) => line.includes("APPEND")));
	}
});

test("custom SMTP still appends to Gmail IMAP Sent", async () => {
	const session = new NativeImapSession(
		makeAccount({
			imap: { host: "imap.gmail.com", port: 993, secure: true },
		}),
	);
	const stream = makeStreamSession([
		new TextEncoder().encode(
			'* LIST (\\Sent) "/" "Sent"\r\nA0001 OK listed\r\n+ ready\r\nA0002 OK [APPENDUID 1 103] saved\r\n',
		),
	]);
	Object.assign(session, stream);
	assert.deepEqual(await session.saveSent(new Uint8Array(), undefined), {
		folder: "Sent",
		uid: 103,
	});
	assert.match(stream.writes[1], /APPEND "Sent"/);
});

test("sent draft cleanup requires an empty UID search even after a successful expunge", async (t) => {
	for (const reply of ["* SEARCH", "* SEARCH 26", "* 1 EXISTS"]) {
		const { session, stream } = imapTranscript(`${reply}\r\nA0001 OK done\r\n`);
		t.mock.method(session, "delete", async () => {});
		const cleanup = session.deleteSentDraft("Drafts", 26);
		if (reply === "* SEARCH") await cleanup;
		else await assert.rejects(cleanup, /confirm removal/);
		assert.deepEqual(stream.writes, ["A0001 UID SEARCH UID 26\r\n"]);
	}
});

test("FETCH associates draft flags only with the requested UID, including fields after the literal", async () => {
	const { session } = imapTranscript(
		"A0001 OK examined\r\n* 1 FETCH (UID 1 FLAGS (\\Draft))\r\n",
		"* 2 FETCH (BODY[] {4}\r\nmail UID 2 FLAGS (\\Seen))\r\nA0002 OK done\r\n",
	);
	const message = await session.getMessage("INBOX", 2);
	assert.deepEqual(message.flags, ["\\Seen"]);
	assert.equal(new TextDecoder().decode(message.source), "mail");
	const wrong = imapTranscript(
		"A0001 OK examined\r\n* 1 FETCH (UID 1 FLAGS (\\Draft) BODY[] {1}\r\nx)\r\nA0002 OK done\r\n",
	);
	await assert.rejects(wrong.session.getMessage("INBOX", 2), /not found/);
});

test("draft replacement checks UIDPLUS before writing a new draft", async () => {
	const { session, stream } = imapTranscript("* CAPABILITY IMAP4rev1\r\nA0001 OK done\r\n");
	await assert.rejects(session.replaceDraft("Drafts", 2, new Uint8Array(), "<id>"), /UIDPLUS/);
	assert.deepEqual(stream.writes, ["A0001 CAPABILITY\r\n"]);
});

test("IMAP cumulative literal, truncated read and interrupted APPEND failures skip LOGOUT", async () => {
	const cumulative = imapTranscript(
		"* 1 FETCH (BODY[] {1}\r\nx)\r\n* 2 FETCH (BODY[] {" + MAX_IMAP_LITERAL_BYTES + "}\r\n",
	);
	await assert.rejects(cumulative.session.command("NOOP"), /12 MiB/);
	const truncated = imapTranscript("* 1 FETCH (BODY[] {10}\r\nabc");
	await assert.rejects(truncated.session.command("NOOP"), /closed/);
	const append = imapTranscript("+ go\r\n");
	await assert.rejects(
		append.session.appendMessage("Drafts", [], new Uint8Array([1]), "<id>", "Draft"),
		/closed/,
	);
	for (const { session, stream } of [cumulative, truncated, append]) {
		await session.close();
		assert.ok(stream.isClosed());
		assert.ok(!stream.writes.join("").includes("LOGOUT"));
	}
});

test("IMAP bounds accumulated metadata and accepts a limit-sized line with fragmented CRLF", async () => {
	const line = "a".repeat(MAX_IMAP_LINE_BYTES);
	const { session } = imapTranscript(line + "\r", "\nA0001 OK done\r\n");
	assert.equal((await session.command("NOOP"))[0].line.length, MAX_IMAP_LINE_BYTES);
	const many = imapTranscript(...Array(4).fill(line + "\r\n"));
	await assert.rejects(many.session.command("NOOP"), /metadata safety limit/);
});

test("IMAP command deadline covers all responses and prevents further writes", async (t) => {
	const { session, stream } = imapTranscript("* OK waiting\r\n");
	let now = 0;
	t.mock.method(Date, "now", () => now);
	const read = session.reader.read;
	session.reader.read = async () => {
		now += 60_001;
		return read();
	};
	await assert.rejects(session.command("NOOP"), /timed out/);
	await assert.rejects(session.command("NOOP"), /no longer usable/);
	await session.close();
	assert.deepEqual(stream.writes, ["A0001 NOOP\r\n"]);
});

test("XOAUTH2 failure redacts a token echoed by the SMTP server", async (t) => {
	const token = "test-token";
	const session = new NativeSmtpSession(
		makeAccount({ auth: { type: "oauth2", accessToken: token } }),
	) as any;
	const stream = makeStreamSession([
		new TextEncoder().encode("220 ready\r\n250 OK\r\n535 " + token + "\r\n221 bye\r\n"),
	]);
	Object.assign(session, stream);
	t.mock.method(session, "open", async () => {});
	await assert.rejects(session.testConnection(), { message: "SMTP authentication failed" });
	assert.match(stream.writes[1], /^AUTH XOAUTH2 /);
	assert.ok(stream.isClosed());
});

test("SMTP wire replies after DATA distinguish explicit failures from uncertain outcomes", async (t) => {
	const draft = buildDraftMessage("user@example.com", {
		to: "dest@example.com",
		subject: "test",
		text: "body",
	});
	for (const reply of ["451", "550 rejected", "354 unexpected", ""]) {
		const session = new NativeSmtpSession(makeAccount()) as any;
		const stream = makeStreamSession([
			new TextEncoder().encode(
				"250 sender\r\n250 recipient\r\n354 send\r\n" +
					(reply ? reply + "\r\n221 bye\r\n" : ""),
			),
		]);
		Object.assign(session, stream);
		t.mock.method(session, "open", async () => {});
		t.mock.method(session, "handshakeAndAuthenticate", async () => {});
		const rejected = /^[45]/.test(reply);
		await assert.rejects(
			session.sendRaw(draft.source),
			rejected ? SmtpResponseError : SmtpDeliveryUnknownError,
		);
		assert.equal(stream.writes.includes("QUIT\r\n"), rejected);
		assert.ok(stream.isClosed());
	}
});

test("accepted SMTP send survives cleanup failure, uncertain send skips all mailbox writes", async (t) => {
	const account = makeAccount();
	const mail = new MailService({ get: async () => account } as AccountStore);
	const draft = buildDraftMessage(account.email, {
		to: "dest@example.com",
		subject: "test",
		text: "test",
	});
	t.mock.method(NativeImapSession.prototype, "connect", async () => {});
	t.mock.method(NativeImapSession.prototype, "close", async () => {});
	t.mock.method(NativeImapSession.prototype, "getMessage", async () => ({
		source: draft.source,
		flags: ["\\Draft"],
	}));
	const save = t.mock.method(NativeImapSession.prototype, "saveSent", async () => ({
		folder: "Sent",
		uid: 12,
	}));
	const cleanup = t.mock.method(NativeImapSession.prototype, "delete", async () => {
		throw new Error("UIDPLUS unavailable");
	});
	t.mock.method(console, "error", () => {});
	const send = t.mock.method(NativeSmtpSession.prototype, "sendRaw", async () => ({
		accepted: ["dest@example.com"],
		rejected: [],
		from: account.email,
		messageId: draft.messageId,
	}));
	const result = await mail.sendDraft(account.id, "Drafts", 5);
	assert.equal(result.sentSaved, true);
	assert.equal(result.draftDeleted, false);
	assert.equal(send.mock.callCount(), 1);
	send.mock.mockImplementation(async () => {
		throw new SmtpDeliveryUnknownError(new Error("disconnect"));
	});
	await assert.rejects(mail.sendDraft(account.id, "Drafts", 6), SmtpDeliveryUnknownError);
	assert.equal(send.mock.callCount(), 2);
	assert.equal(save.mock.callCount(), 1);
	assert.equal(cleanup.mock.callCount(), 1);
});

test("IMAP parses a fragmented response across every byte boundary", async () => {
	const { session } = imapTranscript(
		..."* 1 FETCH (UID 3 BODY[] {3}\r\nabc)\r\nA0001 OK done\r\n",
	);
	const result = await session.command("UID FETCH 3 (UID BODY[])");
	assert.equal(new TextDecoder().decode(result[0].literal), "abc");
	assert.equal(result[1].line, ")");
});

test("a stalled SMTP payload write times out without QUIT or automatic retry", async (t) => {
	const session = new NativeSmtpSession(makeAccount()) as any;
	const draft = buildDraftMessage("user@example.com", {
		to: "dest@example.com",
		subject: "timeout",
		text: "body",
	});
	const stream = makeStreamSession([]);
	Object.assign(session, stream);
	t.mock.method(session, "open", async () => {});
	t.mock.method(session, "handshakeAndAuthenticate", async () => {});
	t.mock.method(session, "command", async () => []);
	const quit = t.mock.method(session, "quit", async () => {});
	const started = Promise.withResolvers<void>();
	const write = t.mock.method(stream.writer, "write", () => {
		started.resolve();
		return new Promise<void>(() => {});
	});
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const rejected = assert.rejects(session.sendRaw(draft.source), SmtpDeliveryUnknownError);
	await started.promise;
	t.mock.timers.tick(60_001);
	await rejected;
	assert.equal(write.mock.callCount(), 1);
	assert.equal(quit.mock.callCount(), 0);
	assert.ok(stream.isClosed());
});
