import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import type { ParsedMail } from "mailparser";
import {
	buildBrowserRunBatchPdfScript,
	buildBrowserRunPdfRequest,
	buildPdfFilename,
	isBlockedNetworkUrl,
	isTrackingImageTag,
	isTrackingUrl,
	prepareEmailHtml,
	renderEmailPdf,
	renderEmailPdfBatch,
	type BrowserPdfRenderer,
} from "../src/mail/pdf.ts";

function makeParsedMail(overrides: Partial<ParsedMail> = {}): ParsedMail {
	return {
		attachments: [],
		headers: new Map(),
		headerLines: [],
		subject: "Invoice #42 — Café & Co",
		from: {
			value: [{ address: "billing@acme.example", name: "Acme Billing" }],
			html: "",
			text: "Acme Billing <billing@acme.example>",
		},
		to: {
			value: [{ address: "sam@example.com", name: "Sam" }],
			html: "",
			text: "Sam <sam@example.com>",
		},
		date: new Date("2026-12-28T10:30:00Z"),
		text: "Thank you for your order.",
		html: false,
		...overrides,
	} as ParsedMail;
}

test("isTrackingUrl identifies known email trackers and preserves legitimate image URLs", () => {
	const trackers = [
		"https://u12345.ct.sendgrid.net/wf/open?upn=abc123",
		"https://acme.us1.list-manage.com/track/open.php?u=1&id=2",
		"https://mailtrack.io/trace/mail/abcdef123456.png",
		"https://r.superhuman.com/px/12345",
		"https://example.cmail20.com/t/d-o-abcdef-l/",
		"https://track.hubspot.com/e2t/o/12345",
		"https://abc.awstrack.me/I0/0100018a/1",
		"https://www.facebook.com/tr?id=123&ev=PageView",
		"https://www.google-analytics.com/collect?v=1&t=event",
		"https://cdn.example.com/email/pixel.gif?id=99",
		"https://mail.example.com/o/open.png",
		"https://substack.com/o/abcdef",
		"https://intercom-mail.com/via/o?h=123",
	];
	for (const url of trackers) {
		assert.equal(isTrackingUrl(url), true, `Expected tracker URL to be flagged: ${url}`);
	}

	const legitimate = [
		"https://cdn.example.com/assets/company-logo.png",
		"https://images.stripeassets.com/fzn2n1nzq965/invoice-header.jpg",
		"https://substackcdn.com/image/fetch/hero-banner.webp",
		"https://files.example.org/receipts/2026-summary.png?token=xyz",
	];
	for (const url of legitimate) {
		assert.equal(isTrackingUrl(url), false, `Expected legitimate URL to be allowed: ${url}`);
	}
});

test("isTrackingImageTag catches hidden and 1x1 pixels without catching wide dividers or logos", () => {
	assert.equal(
		isTrackingImageTag(
			'<img src="https://cdn.example.com/a.png" width="1" height="1">',
			"https://cdn.example.com/a.png",
		),
		true,
	);
	assert.equal(
		isTrackingImageTag(
			'<img src="https://cdn.example.com/a.png" style="width:1px!important;height:1px!important">',
			"https://cdn.example.com/a.png",
		),
		true,
	);
	assert.equal(
		isTrackingImageTag(
			'<img src="https://cdn.example.com/a.png" style="display: none">',
			"https://cdn.example.com/a.png",
		),
		true,
	);
	assert.equal(
		isTrackingImageTag(
			'<img src="https://cdn.example.com/a.png" style="opacity: 0 !important">',
			"https://cdn.example.com/a.png",
		),
		true,
	);
	assert.equal(
		isTrackingImageTag(
			'<img src="https://cdn.example.com/a.png" width="0" height="0">',
			"https://cdn.example.com/a.png",
		),
		true,
	);

	// Legitimate logo and 600x1 horizontal divider bar should NOT be stripped
	assert.equal(
		isTrackingImageTag(
			'<img src="https://cdn.example.com/logo.png" width="240" height="60">',
			"https://cdn.example.com/logo.png",
		),
		false,
	);
	assert.equal(
		isTrackingImageTag(
			'<img src="https://cdn.example.com/divider.png" width="600" height="1">',
			"https://cdn.example.com/divider.png",
		),
		false,
	);
});

test("isBlockedNetworkUrl rejects private, loopback, and metadata SSRF targets", () => {
	for (const url of [
		"http://localhost/secret",
		"http://127.0.0.1:8787/admin",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.5/internal.png",
		"http://192.168.1.10/img.png",
		"http://172.16.0.1/img.png",
		"http://[::1]/img.png",
		"http://[::ffff:127.0.0.1]/img.png",
		"http://service.internal/logo.png",
		"file:///etc/passwd",
	]) {
		assert.equal(isBlockedNetworkUrl(url), true, `Expected SSRF URL to be blocked: ${url}`);
	}
	assert.equal(isBlockedNetworkUrl("https://cdn.example.com/logo.png"), false);
});

test("prepareEmailHtml strips trackers, scripts, fonts, and SSRF while keeping remote images by default", () => {
	const inlineLogo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const parsed = makeParsedMail({
		html: `<!DOCTYPE html>
<html>
<head>
	<style>
		@import url("https://cdn.example.com/slow.css");
		@font-face { font-family: "TrackFont"; src: url("https://track.example.com/font.woff2"); }
		.banner { background-image: url("https://track.hubspot.com/e2t/o/abc"); }
		.hero { background-image: url("cid:logo@acme"); }
	</style>
</head>
<body bgcolor="#ffffff" style="background-image: url('https://cdn.example.com/open.gif')">
	<script>alert("xss")</script>
	<iframe src="https://evil.example.com"></iframe>
	<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">
	<p onclick="steal()">Invoice total: $42.00</p>
	<img src="cid:logo@acme" alt="Inline Logo">
	<img src="//cdn.example.com/receipt-logo.png" loading="lazy" width="200" height="50">
	<img src="https://u1.ct.sendgrid.net/wf/open?upn=123" width="1" height="1">
	<img src="https://cdn.example.com/sneaky.png" style="display:none">
	<img src="http://169.254.169.254/latest/meta-data/">
	<div style="background: url(&quot;https://mailtrack.io/trace/mail/xyz.png&quot;)">Row</div>
	<table><tr><td background="https://cdn.example.com/pixel.png">Cell</td></tr></table>
</body>
</html>`,
		attachments: [
			{
				type: "attachment",
				content: inlineLogo,
				contentType: "image/png",
				partId: "2",
				release: null,
				contentDisposition: "inline",
				filename: "logo.png",
				contentId: "<logo@acme>",
				cid: "logo@acme",
				headers: new Map(),
				headerLines: [],
				checksum: "",
				size: inlineLogo.length,
				related: true,
			},
			{
				type: "attachment",
				content: Buffer.from("PDF"),
				contentType: "application/pdf",
				partId: "3",
				release: null,
				contentDisposition: "attachment",
				filename: "receipt.pdf",
				headers: new Map(),
				headerLines: [],
				checksum: "",
				size: 2048,
				related: false,
			},
		],
	});

	const prepared = prepareEmailHtml(parsed);
	assert.equal(prepared.hasExternalResources, true);
	assert.equal(prepared.remoteImagesBlocked, 0);
	assert.equal(prepared.trackersRemoved, 6);

	// Legitimate content preserved and normalized
	assert.doesNotMatch(prepared.html, /http-equiv="Content-Security-Policy"/);
	assert.match(prepared.html, /https:\/\/cdn\.example\.com\/receipt-logo\.png/);
	assert.doesNotMatch(prepared.html, /loading="lazy"/);
	assert.match(prepared.html, /data:image\/png;base64,iVBORw0KGgo=/);
	assert.match(prepared.html, /Invoice total: \$42\.00/);
	// Header card shows non-inline attachment only (not inline cid logo)
	assert.match(prepared.html, /receipt\.pdf \(2\.0 KB\)/);
	assert.doesNotMatch(prepared.html, /logo\.png \(/);

	// Dangerous / slow / tracker content removed
	assert.doesNotMatch(prepared.html, /<script/i);
	assert.doesNotMatch(prepared.html, /<iframe/i);
	assert.doesNotMatch(prepared.html, /onclick=/i);
	assert.doesNotMatch(prepared.html, /@import/i);
	assert.doesNotMatch(prepared.html, /@font-face/i);
	assert.doesNotMatch(prepared.html, /fonts\.googleapis\.com/i);
	assert.doesNotMatch(prepared.html, /sendgrid\.net/i);
	assert.doesNotMatch(prepared.html, /sneaky\.png/i);
	assert.doesNotMatch(prepared.html, /169\.254\.169\.254/);
	assert.doesNotMatch(prepared.html, /mailtrack\.io/i);
	assert.doesNotMatch(prepared.html, /track\.hubspot\.com/i);
	assert.doesNotMatch(prepared.html, /open\.gif/i);
	assert.doesNotMatch(prepared.html, /pixel\.png/i);
});

test("prepareEmailHtml with loadRemoteImages: false blocks external images and enables zero-network path", () => {
	const parsed = makeParsedMail({
		html: `<p>Receipt</p>
			<img src="https://cdn.example.com/logo.png" width="200" height="50">
			<img src="https://mailtrack.io/trace/mail/123.png" width="1" height="1">`,
	});

	const prepared = prepareEmailHtml(parsed, {
		loadRemoteImages: false,
		includeHeaders: false,
	});
	assert.equal(prepared.hasExternalResources, false);
	assert.equal(prepared.remoteImagesBlocked, 1);
	assert.equal(prepared.trackersRemoved, 1);
	assert.match(
		prepared.html,
		/<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">/,
	);
	assert.doesNotMatch(prepared.html, /cdn\.example\.com\/logo\.png/);
	assert.doesNotMatch(prepared.html, /<header class="email-header-card">/);

	const request = buildBrowserRunPdfRequest(prepared, {
		loadRemoteImages: false,
		format: "letter",
		landscape: true,
	});
	assert.equal(request.setJavaScriptEnabled, false);
	assert.equal(request.cacheTTL, 0);
	assert.equal(request.bestAttempt, true);
	assert.equal(request.gotoOptions?.waitUntil, "domcontentloaded");
	assert.equal(request.gotoOptions?.timeout, 5000);
	assert.equal(request.setExtraHTTPHeaders, undefined);
	assert.deepEqual(request.rejectRequestPattern, ["^https?://"]);
	assert.ok(request.rejectResourceTypes?.includes("image"));
	assert.ok(request.rejectResourceTypes?.includes("stylesheet"));
	assert.equal(request.pdfOptions?.format, "letter");
	assert.equal(request.pdfOptions?.landscape, true);
	assert.equal(request.pdfOptions?.tagged, false);
});

test("plain-text emails automatically take the fast zero-network Browser Run path even when loadRemoteImages is true", () => {
	const parsed = makeParsedMail({
		html: false,
		text: "Hello <world> & friends\nVisit https://example.com for details.",
	});

	const prepared = prepareEmailHtml(parsed, { loadRemoteImages: true });
	assert.equal(prepared.hasExternalResources, false);
	assert.match(prepared.html, /Hello &lt;world&gt; &amp; friends/);

	const request = buildBrowserRunPdfRequest(prepared, { loadRemoteImages: true });
	assert.equal(request.gotoOptions?.waitUntil, "domcontentloaded");
	assert.deepEqual(request.rejectRequestPattern, ["^https?://"]);
});

test("buildBrowserRunPdfRequest uses fast bounded load options when external images are present", () => {
	const parsed = makeParsedMail({
		html: '<p>Hello</p><img src="https://cdn.example.com/logo.png" width="200" height="40">',
	});
	const prepared = prepareEmailHtml(parsed, { loadRemoteImages: true });
	assert.equal(prepared.hasExternalResources, true);

	const request = buildBrowserRunPdfRequest(prepared, { loadRemoteImages: true });
	assert.equal(request.gotoOptions?.waitUntil, "load");
	assert.equal(request.gotoOptions?.timeout, 6000);
	assert.equal(request.actionTimeout, 10000);
	assert.equal(request.setJavaScriptEnabled, false);
	assert.equal(request.cacheTTL, 0);
	assert.equal(request.bestAttempt, true);
	assert.deepEqual(request.setExtraHTTPHeaders, {
		Accept: "image/jpeg,image/png,image/gif,*/*;q=0.8",
	});
	assert.ok(request.rejectResourceTypes?.includes("script"));
	assert.ok(request.rejectResourceTypes?.includes("font"));
	assert.equal(request.rejectResourceTypes?.includes("image"), false);
	assert.ok((request.rejectRequestPattern?.length ?? 0) > 1);
});

test("renderEmailPdf calls Browser Run quickAction and returns base64 PDF metadata", async () => {
	const fakePdfBytes = new TextEncoder().encode("%PDF-1.4\n%fake\n");
	let capturedAction = "";
	let capturedOptions: BrowserRunPDFOptions | undefined;

	const fakeBrowser: BrowserPdfRenderer = {
		async quickAction(action, options) {
			capturedAction = action;
			capturedOptions = options;
			return new Response(fakePdfBytes, {
				status: 200,
				headers: { "Content-Type": "application/pdf" },
			});
		},
	};

	const parsed = makeParsedMail({
		html: '<p>Hi</p><img src="https://mailtrack.io/trace/mail/x.png" width="1" height="1">',
	});

	const result = await renderEmailPdf(fakeBrowser, parsed, 42, {
		loadRemoteImages: true,
		format: "a4",
	});

	assert.equal(capturedAction, "pdf");
	assert.ok(capturedOptions && "html" in capturedOptions);
	// Tracker was stripped and no other remote images existed, so it still used zero-network fast path!
	assert.equal(capturedOptions.gotoOptions?.waitUntil, "domcontentloaded");
	assert.equal(result.filename, "2026-12-28-invoice-42-cafe-co.pdf");
	assert.equal(result.contentType, "application/pdf");
	assert.equal(result.size, fakePdfBytes.byteLength);
	assert.equal(result.contentBase64, Buffer.from(fakePdfBytes).toString("base64"));
	assert.equal(result.trackersRemoved, 1);
	assert.equal(result.remoteImagesLoaded, true);
});

test("renderEmailPdf handles missing binding, HTTP errors, and empty responses clearly", async () => {
	const parsed = makeParsedMail();

	await assert.rejects(
		() => renderEmailPdf(undefined, parsed, 1),
		/Cloudflare Browser Run binding \(BROWSER\) is not configured/,
	);

	const failingBrowser: BrowserPdfRenderer = {
		async quickAction() {
			return new Response("Browser time limit exceeded", { status: 429 });
		},
	};
	await assert.rejects(
		() => renderEmailPdf(failingBrowser, parsed, 1),
		/Browser Run PDF export failed \(HTTP 429\): Browser time limit exceeded/,
	);

	const emptyBrowser: BrowserPdfRenderer = {
		async quickAction() {
			return new Response(new Uint8Array(), { status: 200 });
		},
	};
	await assert.rejects(
		() => renderEmailPdf(emptyBrowser, parsed, 1),
		/returned an empty PDF response/,
	);
});

test("buildPdfFilename sanitizes subjects and falls back to UID when subject is blank", () => {
	assert.equal(
		buildPdfFilename("Invoice #42 — Café & Co", new Date("2026-12-28T00:00:00Z"), 7),
		"2026-12-28-invoice-42-cafe-co.pdf",
	);
	assert.equal(buildPdfFilename("   ", undefined, 99), "email-uid-99.pdf");
});

test("buildBrowserRunBatchPdfScript generates valid JS with network filtering and JPEG Accept header", () => {
	const item1 = prepareEmailHtml(
		makeParsedMail({
			html: '<p>One</p><img src="https://cdn.example.com/logo.png" width="200" height="40">',
		}),
	);
	const item2 = prepareEmailHtml(makeParsedMail({ html: false, text: "Plain two\u2028line" }));
	const code = buildBrowserRunBatchPdfScript(
		[
			{ id: "0", prepared: item1 },
			{ id: "1", prepared: item2 },
		],
		{ format: "letter", landscape: true },
	);

	// Ensure the generated async function expression parses as valid JS.
	const parsedFn = new Function(`return (${code});`);
	assert.equal(typeof parsedFn(), "function");
	assert.match(code, /image\/jpeg,image\/png,image\/gif/);
	assert.match(code, /"format":"letter"/);
	assert.match(code, /"landscape":true/);
	assert.match(code, /browser\?\.close\(\)/);
});

test("renderEmailPdfBatch uses quickAction for single messages and script() with closeSession for batches", async () => {
	const fakePdfBytes = new TextEncoder().encode("%PDF-1.4\n%batch\n");
	const fakePdfBase64 = Buffer.from(fakePdfBytes).toString("base64");
	let quickActionCalls = 0;
	let scriptCalls = 0;
	let closedSessionId: string | undefined;

	const fakeBrowser: BrowserPdfRenderer = {
		async quickAction() {
			quickActionCalls += 1;
			return new Response(fakePdfBytes, { status: 200 });
		},
		async script(_code, options) {
			scriptCalls += 1;
			assert.equal(options?.library, "puppeteer");
			assert.equal(options?.timeout, 30000);
			return new Response(
				JSON.stringify({
					success: true,
					result: [
						{
							id: "0",
							ok: true,
							size: fakePdfBytes.byteLength,
							contentBase64: fakePdfBase64,
						},
						{ id: "1", ok: false, error: "Page failed" },
					],
				}),
				{
					status: 200,
					headers: {
						"Content-Type": "application/json",
						"cf-browser-session-id": "sess-123",
					},
				},
			);
		},
		async closeSession(sessionId) {
			closedSessionId = sessionId;
			return { status: "closed" };
		},
	};

	// Single item uses quickAction, not script()
	const single = await renderEmailPdfBatch(fakeBrowser, [
		{ id: "0", parsed: makeParsedMail({ subject: "Single" }), uid: 10 },
	]);
	assert.equal(quickActionCalls, 1);
	assert.equal(scriptCalls, 0);
	assert.equal(single.length, 1);
	assert.equal(single[0].ok, true);

	// Multi-item batch uses script() in a single session and closes it
	const batch = await renderEmailPdfBatch(fakeBrowser, [
		{ id: "0", parsed: makeParsedMail({ subject: "First" }), uid: 11 },
		{ id: "1", parsed: makeParsedMail({ subject: "Second" }), uid: 12 },
	]);
	assert.equal(quickActionCalls, 1);
	assert.equal(scriptCalls, 1);
	assert.equal(closedSessionId, "sess-123");
	assert.equal(batch.length, 2);
	assert.equal(batch[0].ok, true);
	if (batch[0].ok) {
		assert.equal(batch[0].filename, "2026-12-28-first.pdf");
		assert.equal(batch[0].contentBase64, fakePdfBase64);
	}
	assert.equal(batch[1].ok, false);
	if (!batch[1].ok) {
		assert.equal(batch[1].error, "Page failed");
	}
});
