import type { AddressObject, Attachment, ParsedMail } from "mailparser";
import { Buffer } from "node:buffer";

export type PdfPageFormat = "a4" | "letter" | "legal";

export interface BrowserPdfRenderer {
	quickAction(action: "pdf", options: BrowserRunPDFOptions): Promise<Response>;
	script?(code: string, options?: BrowserRunScriptOptions): Promise<Response>;
	closeSession?(sessionId: string): Promise<BrowserRunCloseSessionResult>;
}

export interface BatchEmailPdfInput {
	id: string;
	parsed: ParsedMail;
	uid: number;
}

export type BatchEmailPdfResult =
	| ({ id: string; ok: true } & RenderedEmailPdf)
	| { id: string; ok: false; error: string };

export interface RenderEmailPdfOptions {
	loadRemoteImages?: boolean;
	includeHeaders?: boolean;
	format?: PdfPageFormat;
	landscape?: boolean;
}

export interface PreparedEmailHtml {
	html: string;
	trackersRemoved: number;
	remoteImagesBlocked: number;
	hasExternalResources: boolean;
}

export interface RenderedEmailPdf {
	filename: string;
	contentType: "application/pdf";
	size: number;
	contentBase64: string;
	trackersRemoved: number;
	remoteImagesLoaded: boolean;
}

const INLINE_IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/jpg",
	"image/gif",
	"image/webp",
	"image/bmp",
	"image/avif",
	"image/x-icon",
	"image/vnd.microsoft.icon",
]);

/**
 * Domains dedicated solely to email open-tracking, analytics beacons, or ad pixels.
 * Used both for HTML stripping and Browser Run network-level request blocking.
 */
const ALWAYS_TRACKER_HOSTS = [
	"mailtrack.io",
	"mltrk.io",
	"yesware.com",
	"mailfoogae.appspot.com",
	"r.superhuman.com",
	"boomeranggmail.com",
	"bananatag.com",
	"getnotify.com",
	"emltrk.com",
	"returnpath.net",
	"250ok.com",
	"doubleclick.net",
	"google-analytics.com",
	"googletagmanager.com",
	"bat.bing.com",
	"px.ads.linkedin.com",
	"analytics.twitter.com",
	"demdex.net",
	"omtrdc.net",
	"2o7.net",
	"liadm.com",
	"liveintent.com",
	"mktotracking.com",
	"hs-analytics.net",
	"track.hubspot.com",
	"hubspotemail.net",
	"sendibtd.com",
	"sendibt2.com",
	"sendibt3.com",
	"awstrack.me",
	"spmailtechno.com",
	"sparkpostmail.com",
	"pstmrk.it",
	"trk.klclick.com",
	"trk.klclick1.com",
	"trk.klclick2.com",
	"trk.klclick3.com",
	"klaviyomail.com",
	"customeriomail.com",
	"mixpanel.com",
	"r20.rs6.net",
	"cl.exct.net",
	"pixel.inbox.exacttarget.com",
	"go.pardot.com",
	"email.mixmax.com",
	"mandrillapp.com",
];

/**
 * Host + path combinations used for open-tracking pixels on domains that may
 * also serve legitimate content images on other paths.
 */
const HOST_PATH_TRACKER_PATTERNS: Array<{ host: RegExp; path: RegExp }> = [
	{ host: /(?:^|\.)sendgrid\.net$/i, path: /^\/(?:wf|ls)\/open\b|^\/mpss\//i },
	{ host: /(?:^|\.)list-manage\.com$/i, path: /^\/track\/open\b/i },
	{ host: /(?:^|\.)mailchi\.mp$/i, path: /^\/track\/open\b/i },
	{ host: /(?:^|\.)mailgun\.org$/i, path: /^\/o\//i },
	{ host: /(?:^|\.)facebook\.com$/i, path: /^\/tr\b/i },
	{ host: /(?:^|\.)t\.co$/i, path: /^\/i\/adsct\b/i },
	{ host: /(?:^|\.)segment\.io$/i, path: /\/pixel\b/i },
	{ host: /(?:^|\.)substack\.com$/i, path: /^\/o\//i },
	{ host: /(?:^|\.)beehiiv\.com$/i, path: /^\/o\//i },
	{ host: /(?:^|\.)intercom-mail\.com$/i, path: /^\/via\/o\b/i },
	{ host: /(?:^|\.)exacttarget\.com$/i, path: /\/open\.aspx\b/i },
	{ host: /(?:^|\.)rs6\.net$/i, path: /\/on\.jsp\b/i },
	{ host: /(?:^|\.)cmail\d+\.com$/i, path: /^\/t\//i },
	{ host: /(?:^|\.)activehosted\.com$/i, path: /\/lt\.php\b|\/track\/open\b/i },
	{ host: /(?:^|\.)salesloft\.com$/i, path: /\/email_trackers\b/i },
	{ host: /(?:^|\.)outreach\.io$/i, path: /\/api\/mailings\/opened\b/i },
	{ host: /(?:^|\.)postmarkapp\.com$/i, path: /\/open\b/i },
	{ host: /(?:^|\.)convertkit-mail\d*\.com$/i, path: /^\/o\//i },
];

const GENERIC_TRACKING_PATH_PATTERN =
	/\/(?:track\/open|wf\/open|ls\/open|tr\/op|e2t\/o|e3t\/o|cto\/o|ss\/o|via\/o|e\/o|t\/o|trace\/mail|open\.aspx|on\.jsp|email_trackers|api\/mailings\/opened|api\/track|v1\/pixel)(?:\/|$|\?)/i;

const GENERIC_TRACKING_FILENAME_PATTERN =
	/\/(?:open|track|tracker|tracking|pixel|beacon|spy|imp|o|t)\.(?:gif|png|jpe?g|webp|bmp|svg)$/i;

const GENERIC_TRACKING_QUERY_PATTERN = /(?:^|[?&])(?:type=open|open_tracking|track_open)(?:=|&|$)/i;

const WEBFONT_HOST_PATTERN =
	/(?:^|\.)(?:fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|use\.fontawesome\.com|fast\.fonts\.net)$/i;

/**
 * Resource types that are never needed to print an email and waste Browser Run
 * time or risk side effects (scripts, XHR/fetch, fonts, media, beacons, etc.).
 */
const ALWAYS_REJECT_RESOURCE_TYPES: BrowserRunResourceType[] = [
	"script",
	"xhr",
	"fetch",
	"websocket",
	"eventsource",
	"media",
	"font",
	"manifest",
	"ping",
	"prefetch",
	"cspviolationreport",
	"preflight",
	"texttrack",
	"signedexchange",
	"other",
];

const OFFLINE_REJECT_RESOURCE_TYPES: BrowserRunResourceType[] = [
	...ALWAYS_REJECT_RESOURCE_TYPES,
	"image",
	"stylesheet",
];

/**
 * Network-layer defense-in-depth regex patterns passed to Browser Run when
 * remote images are enabled, blocking SSRF targets and known tracker URLs even
 * if reached via redirects or CSS.
 */
const BROWSER_RUN_REJECT_PATTERNS: string[] = [
	// Block private, loopback, link-local, and local/internal SSRF targets
	"^https?://(?:localhost|0\\.0\\.0\\.0|127\\.|10\\.|169\\.254\\.|192\\.168\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.|\\[(?:::1|fe80:|fc|fd)|[^/]+\\.(?:local|internal|localhost)(?:[:/]|$))",
	// Block always-tracker domains
	`^https?://(?:[^/]+\\.)?(?:${ALWAYS_TRACKER_HOSTS.map(escapeRegex).join("|")})(?:[:/]|$)`,
	// Block common open-tracking paths and pixel filenames
	"/(?:track/open|wf/open|ls/open|tr/op|e2t/o|e3t/o|cto/o|ss/o|via/o|e/o|t/o|trace/mail|open\\.aspx|on\\.jsp|email_trackers|api/mailings/opened|api/track|v1/pixel)(?:/|$|\\?)",
	"/(?:open|track|tracker|tracking|pixel|beacon|spy|imp|o|t)\\.(?:gif|png|jpe?g|webp|bmp|svg)(?:\\?|$)",
	// Block Campaign Monitor tracking domains
	"^https?://(?:[^/]+\\.)?cmail\\d+\\.com/t/",
];

const OFFLINE_GOTO_TIMEOUT_MS = 5000;
const REMOTE_GOTO_TIMEOUT_MS = 6000;
const PDF_ACTION_TIMEOUT_MS = 10000;
const PREFERRED_IMAGE_ACCEPT_HEADER = "image/jpeg,image/png,image/gif,*/*;q=0.8";
const PDF_MARGIN = {
	top: "12mm",
	right: "12mm",
	bottom: "12mm",
	left: "12mm",
} as const;

export function isBlockedNetworkUrl(rawUrl: string): boolean {
	const parsed = parseHttpUrl(rawUrl);
	if (!parsed) return true;
	const host = parsed.hostname.toLowerCase();
	if (!host) return true;
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	)
		return true;
	if (isPrivateIpHost(host)) return true;
	return false;
}

export function isTrackingUrl(rawUrl: string): boolean {
	const parsed = parseHttpUrl(rawUrl);
	if (!parsed) return false;
	const host = parsed.hostname.toLowerCase();
	const path = parsed.pathname;
	const search = parsed.search;

	if (ALWAYS_TRACKER_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`)))
		return true;
	if (HOST_PATH_TRACKER_PATTERNS.some((rule) => rule.host.test(host) && rule.path.test(path)))
		return true;
	if (GENERIC_TRACKING_PATH_PATTERN.test(path)) return true;
	if (GENERIC_TRACKING_FILENAME_PATTERN.test(path)) return true;
	if (GENERIC_TRACKING_QUERY_PATTERN.test(search)) return true;
	return false;
}

export function isTrackingImageTag(tag: string, src: string): boolean {
	if (!isRemoteHttpUrl(src)) return false;
	if (isTrackingUrl(src)) return true;

	const style = getAttribute(tag, "style") ?? "";
	if (isHiddenByStyle(style)) return true;

	const width = parseCssOrAttrPixels(
		getAttribute(tag, "width"),
		extractStyleProp(style, "width"),
	);
	const height = parseCssOrAttrPixels(
		getAttribute(tag, "height"),
		extractStyleProp(style, "height"),
	);

	// Zero-sized images are never visible content.
	if (width === 0 || height === 0) return true;
	// Classic 1x1 or 2x2 tracking pixels.
	if (width !== undefined && height !== undefined && width <= 2 && height <= 2) return true;
	// Single-axis 1px images with the other axis unspecified (avoid matching wide 600x1 dividers).
	if ((width === 1 && height === undefined) || (height === 1 && width === undefined)) return true;

	return false;
}

export function buildPdfFilename(subject: string | undefined, date: Date | undefined, uid: number) {
	const datePrefix =
		date && !Number.isNaN(date.getTime()) ? `${date.toISOString().slice(0, 10)}-` : "";
	const slug = (subject ?? "")
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	return slug ? `${datePrefix}${slug}.pdf` : `${datePrefix}email-uid-${uid}.pdf`;
}

export function prepareEmailHtml(
	parsed: ParsedMail,
	options: Pick<RenderEmailPdfOptions, "loadRemoteImages" | "includeHeaders"> = {},
): PreparedEmailHtml {
	const loadRemoteImages = options.loadRemoteImages ?? true;
	const includeHeaders = options.includeHeaders ?? true;

	const inlineImages = buildInlineImageMap(parsed.attachments ?? []);
	const referencedCids = new Set<string>();
	let trackersRemoved = 0;
	let remoteImagesBlocked = 0;
	let hasExternalResources = false;

	const resolveCid = (raw: string): string | undefined => {
		const trimmed = raw.trim();
		if (!/^cid:/i.test(trimmed)) return undefined;
		const key = normalizeCid(trimmed.slice(4));
		const dataUri = inlineImages.get(key);
		if (dataUri) referencedCids.add(key);
		return dataUri;
	};

	let extractedStyles = "";
	let bodyMarkup = "";
	let bodyWrapperStyle = "";

	const rawHtml = typeof parsed.html === "string" && parsed.html.trim() ? parsed.html : undefined;

	if (rawHtml) {
		const { styles, body, bodyStyle } = extractEmailDocumentParts(rawHtml);
		if (bodyStyle) {
			const sanitizedBodyStyle = sanitizeCss(decodeBasicEntities(bodyStyle), {
				loadRemoteImages,
				resolveCid,
			});
			trackersRemoved += sanitizedBodyStyle.trackersRemoved;
			remoteImagesBlocked += sanitizedBodyStyle.remoteImagesBlocked;
			if (sanitizedBodyStyle.hasExternalResources) hasExternalResources = true;
			bodyWrapperStyle = sanitizedBodyStyle.css;
		}

		const sanitizedStyles = styles
			.map((css) => {
				const result = sanitizeCss(css, { loadRemoteImages, resolveCid });
				trackersRemoved += result.trackersRemoved;
				remoteImagesBlocked += result.remoteImagesBlocked;
				if (result.hasExternalResources) hasExternalResources = true;
				return result.css;
			})
			.filter(Boolean);
		extractedStyles = sanitizedStyles.join("\n");

		const sanitizedBody = sanitizeEmailBodyHtml(body, { loadRemoteImages, resolveCid });
		trackersRemoved += sanitizedBody.trackersRemoved;
		remoteImagesBlocked += sanitizedBody.remoteImagesBlocked;
		if (sanitizedBody.hasExternalResources) hasExternalResources = true;
		bodyMarkup = sanitizedBody.html;
	} else {
		const plain = parsed.text ?? "";
		bodyMarkup = `<div class="email-plain-text">${escapeHtml(plain)}</div>`;
	}

	const headerHtml = includeHeaders ? buildHeaderCardHtml(parsed, referencedCids) : "";
	const safeBodyStyle = bodyWrapperStyle ? ` style="${escapeAttribute(bodyWrapperStyle)}"` : "";

	const html = [
		"<!DOCTYPE html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8">',
		...(loadRemoteImages
			? []
			: [
					`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
				]),
		`<title>${escapeHtml(parsed.subject || "Email")}</title>`,
		"<style>",
		BASE_PRINT_CSS,
		extractedStyles,
		"</style>",
		"</head>",
		"<body>",
		headerHtml,
		`<main class="email-body"${safeBodyStyle}>${bodyMarkup}</main>`,
		"</body>",
		"</html>",
	].join("\n");

	return {
		html,
		trackersRemoved,
		remoteImagesBlocked,
		hasExternalResources: loadRemoteImages && hasExternalResources,
	};
}

export function buildBrowserRunPdfRequest(
	prepared: PreparedEmailHtml,
	options: RenderEmailPdfOptions = {},
): BrowserRunPDFOptions {
	const format: PdfPageFormat = options.format ?? "a4";
	const landscape = options.landscape ?? false;
	const needsNetwork = prepared.hasExternalResources;

	return {
		html: prepared.html,
		setJavaScriptEnabled: false,
		bestAttempt: true,
		cacheTTL: 0,
		actionTimeout: PDF_ACTION_TIMEOUT_MS,
		...(needsNetwork
			? {
					// Prefer JPEG/PNG over WebP/AVIF so Chrome embeds JPEG streams directly
					// instead of re-encoding WebP/AVIF photos as large lossless RGB in PDFs.
					setExtraHTTPHeaders: {
						Accept: PREFERRED_IMAGE_ACCEPT_HEADER,
					},
				}
			: {}),
		viewport: {
			width: landscape ? 1056 : 800,
			height: landscape ? 800 : 1056,
		},
		gotoOptions: {
			waitUntil: needsNetwork ? "load" : "domcontentloaded",
			timeout: needsNetwork ? REMOTE_GOTO_TIMEOUT_MS : OFFLINE_GOTO_TIMEOUT_MS,
		},
		rejectResourceTypes: needsNetwork
			? ALWAYS_REJECT_RESOURCE_TYPES
			: OFFLINE_REJECT_RESOURCE_TYPES,
		rejectRequestPattern: needsNetwork ? BROWSER_RUN_REJECT_PATTERNS : ["^https?://"],
		pdfOptions: {
			format,
			landscape,
			printBackground: true,
			preferCSSPageSize: false,
			tagged: false,
			margin: { ...PDF_MARGIN },
			timeout: PDF_ACTION_TIMEOUT_MS,
		},
	};
}

export function buildBrowserRunBatchPdfScript(
	items: Array<{ id: string; prepared: PreparedEmailHtml }>,
	options: RenderEmailPdfOptions = {},
): string {
	const format: PdfPageFormat = options.format ?? "a4";
	const landscape = options.landscape ?? false;
	const viewport = {
		width: landscape ? 1056 : 800,
		height: landscape ? 800 : 1056,
	};
	const pdfOptions = {
		format,
		landscape,
		printBackground: true,
		preferCSSPageSize: false,
		tagged: false,
		margin: { ...PDF_MARGIN },
		timeout: PDF_ACTION_TIMEOUT_MS,
	};
	const serializedItems = serializeJsValue(
		items.map((item) => ({
			id: item.id,
			html: item.prepared.html,
			needsNetwork: item.prepared.hasExternalResources,
		})),
	);
	const serializedRejectPatterns = serializeJsValue(BROWSER_RUN_REJECT_PATTERNS);
	const serializedRejectTypes = serializeJsValue(ALWAYS_REJECT_RESOURCE_TYPES);
	const serializedPdfOptions = serializeJsValue(pdfOptions);
	const serializedViewport = serializeJsValue(viewport);
	const serializedAccept = serializeJsValue(PREFERRED_IMAGE_ACCEPT_HEADER);

	return `async ({ browser }) => {
	const items = ${serializedItems};
	const rejectPatterns = ${serializedRejectPatterns}.map((p) => new RegExp(p, "i"));
	const rejectTypes = new Set(${serializedRejectTypes});
	const pdfOptions = ${serializedPdfOptions};
	const viewport = ${serializedViewport};
	const acceptHeader = ${serializedAccept};

	const toBase64 = (raw) => {
		const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
		const chunkSize = 0x8000;
		let binary = "";
		for (let i = 0; i < bytes.length; i += chunkSize) {
			const end = Math.min(i + chunkSize, bytes.length);
			binary += String.fromCharCode(...bytes.subarray(i, end));
		}
		return btoa(binary);
	};

	const results = [];
	try {
		for (const item of items) {
			let itemPage;
			try {
				itemPage = await browser.newPage();
				await itemPage.setJavaScriptEnabled(false);
				await itemPage.setViewport(viewport);
				if (item.needsNetwork) {
					await itemPage.setExtraHTTPHeaders({ Accept: acceptHeader });
				}
				await itemPage.setRequestInterception(true);
				itemPage.on("request", (req) => {
					const url = req.url();
					if (!/^https?:\\/\\//i.test(url)) {
						req.continue().catch(() => {});
						return;
					}
					if (!item.needsNetwork) {
						req.abort().catch(() => {});
						return;
					}
					if (rejectTypes.has(req.resourceType()) || rejectPatterns.some((re) => re.test(url))) {
						req.abort().catch(() => {});
						return;
					}
					req.continue().catch(() => {});
				});
				try {
					await itemPage.setContent(item.html, {
						waitUntil: item.needsNetwork ? "load" : "domcontentloaded",
						timeout: item.needsNetwork ? ${REMOTE_GOTO_TIMEOUT_MS} : ${OFFLINE_GOTO_TIMEOUT_MS},
					});
				} catch (_timeoutError) {
					// Best-effort: proceed to print if a slow external image timed out.
				}
				const bytes = await itemPage.pdf(pdfOptions);
				if (!bytes || bytes.length === 0) {
					results.push({ id: item.id, ok: false, error: "Browser Run returned an empty PDF response" });
				} else {
					results.push({
						id: item.id,
						ok: true,
						size: bytes.length,
						contentBase64: toBase64(bytes),
					});
				}
			} catch (err) {
				results.push({
					id: item.id,
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				});
			} finally {
				if (itemPage) {
					try {
						await itemPage.close();
					} catch {}
				}
			}
		}
		return results;
	} finally {
		try {
			await browser?.close();
		} catch {}
	}
}`;
}

export async function renderEmailPdfBatch(
	browser: BrowserPdfRenderer | undefined,
	items: BatchEmailPdfInput[],
	options: RenderEmailPdfOptions = {},
): Promise<BatchEmailPdfResult[]> {
	if (items.length === 0) return [];
	if (items.length === 1) {
		const single = items[0];
		const rendered = await renderEmailPdf(browser, single.parsed, single.uid, options);
		return [{ id: single.id, ok: true, ...rendered }];
	}
	if (!browser || typeof browser.script !== "function") {
		throw new Error(
			"Cloudflare Browser Run binding (BROWSER) with script() support is not configured for batch PDF export",
		);
	}

	const loadRemoteImages = options.loadRemoteImages ?? true;
	const preparedItems = items.map((item) => ({
		item,
		prepared: prepareEmailHtml(item.parsed, options),
		filename: buildPdfFilename(item.parsed.subject, item.parsed.date, item.uid),
	}));
	const code = buildBrowserRunBatchPdfScript(
		preparedItems.map(({ item, prepared }) => ({ id: item.id, prepared })),
		options,
	);
	const timeout = Math.min(120000, Math.max(30000, items.length * 10000));
	const response = await browser.script(code, {
		library: "puppeteer",
		timeout,
	});
	const sessionId = response.headers.get("cf-browser-session-id");

	try {
		if (!response.ok) {
			const details = await response.text().catch(() => "");
			const snippet = details.trim().slice(0, 300);
			throw new Error(
				snippet
					? `Browser Run batch PDF export failed (HTTP ${response.status}): ${snippet}`
					: `Browser Run batch PDF export failed (HTTP ${response.status})`,
			);
		}

		const payload = (await response.json()) as {
			success?: boolean;
			result?: Array<{
				id: string;
				ok: boolean;
				size?: number;
				contentBase64?: string;
				error?: string;
			}>;
		};
		if (!payload?.success || !Array.isArray(payload.result)) {
			throw new Error("Browser Run batch PDF export returned an unexpected response");
		}

		const byId = new Map(payload.result.map((entry) => [entry.id, entry]));
		return preparedItems.map(({ item, prepared, filename }) => {
			const entry = byId.get(item.id);
			if (!entry) {
				return {
					id: item.id,
					ok: false as const,
					error: "Browser Run did not return a result for this message",
				};
			}
			if (!entry.ok || !entry.contentBase64 || typeof entry.size !== "number") {
				return {
					id: item.id,
					ok: false as const,
					error: entry.error || "Browser Run PDF rendering failed for this message",
				};
			}
			return {
				id: item.id,
				ok: true as const,
				filename,
				contentType: "application/pdf" as const,
				size: entry.size,
				contentBase64: entry.contentBase64,
				trackersRemoved: prepared.trackersRemoved,
				remoteImagesLoaded: loadRemoteImages,
			};
		});
	} finally {
		if (sessionId && typeof browser.closeSession === "function") {
			await browser.closeSession(sessionId).catch(() => {});
		}
	}
}

function serializeJsValue(value: unknown): string {
	return JSON.stringify(value)
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

export async function renderEmailPdf(
	browser: BrowserPdfRenderer | undefined,
	parsed: ParsedMail,
	uid: number,
	options: RenderEmailPdfOptions = {},
): Promise<RenderedEmailPdf> {
	if (!browser || typeof browser.quickAction !== "function") {
		throw new Error(
			"Cloudflare Browser Run binding (BROWSER) is not configured for this Worker",
		);
	}

	const prepared = prepareEmailHtml(parsed, options);
	const requestOptions = buildBrowserRunPdfRequest(prepared, options);
	const response = await browser.quickAction("pdf", requestOptions);

	if (!response.ok) {
		const details = await response.text().catch(() => "");
		const snippet = details.trim().slice(0, 300);
		throw new Error(
			snippet
				? `Browser Run PDF export failed (HTTP ${response.status}): ${snippet}`
				: `Browser Run PDF export failed (HTTP ${response.status})`,
		);
	}

	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.byteLength === 0) {
		throw new Error("Browser Run returned an empty PDF response");
	}

	return {
		filename: buildPdfFilename(parsed.subject, parsed.date, uid),
		contentType: "application/pdf",
		size: bytes.byteLength,
		contentBase64: Buffer.from(bytes).toString("base64"),
		trackersRemoved: prepared.trackersRemoved,
		remoteImagesLoaded: options.loadRemoteImages ?? true,
	};
}

const BASE_PRINT_CSS = `
@page {
	margin: 12mm;
}
*, *::before, *::after {
	box-sizing: border-box;
}
html, body {
	margin: 0;
	padding: 0;
	background: #ffffff;
	color: #111827;
	font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
	font-size: 13px;
	line-height: 1.5;
	-webkit-print-color-adjust: exact;
	print-color-adjust: exact;
}
.email-header-card {
	border: 1px solid #d1d5db;
	border-radius: 6px;
	background: #f9fafb;
	padding: 12px 14px;
	margin-bottom: 16px;
	page-break-inside: avoid;
}
.email-header-subject {
	margin: 0 0 8px 0;
	font-size: 16px;
	font-weight: 600;
	color: #111827;
	word-break: break-word;
}
.email-header-meta {
	width: 100%;
	border-collapse: collapse;
	font-size: 12px;
}
.email-header-meta th {
	text-align: left;
	vertical-align: top;
	color: #4b5563;
	font-weight: 600;
	white-space: nowrap;
	padding: 2px 10px 2px 0;
	width: 1%;
}
.email-header-meta td {
	vertical-align: top;
	color: #111827;
	padding: 2px 0;
	word-break: break-word;
	overflow-wrap: anywhere;
}
.email-body {
	width: 100%;
	overflow-wrap: break-word;
}
.email-body img {
	max-width: 100%;
	height: auto;
}
.email-body table {
	max-width: 100%;
}
.email-plain-text {
	white-space: pre-wrap;
	word-break: break-word;
	overflow-wrap: anywhere;
	font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
	font-size: 13px;
	line-height: 1.55;
}
`;

function buildHeaderCardHtml(parsed: ParsedMail, referencedCids: Set<string>): string {
	const subject = parsed.subject?.trim() || "(No subject)";
	const rows: Array<[string, string]> = [];

	const fromText = formatAddressObject(parsed.from);
	if (fromText) rows.push(["From", fromText]);
	const toText = formatAddressObject(parsed.to);
	if (toText) rows.push(["To", toText]);
	const ccText = formatAddressObject(parsed.cc);
	if (ccText) rows.push(["Cc", ccText]);
	if (parsed.date && !Number.isNaN(parsed.date.getTime())) {
		rows.push(["Date", parsed.date.toUTCString()]);
	}

	const visibleAttachments = (parsed.attachments ?? []).filter((attachment) => {
		const cid = attachment.cid ? normalizeCid(attachment.cid) : undefined;
		if (cid && referencedCids.has(cid)) return false;
		if (attachment.contentDisposition === "inline" && cid) return false;
		return true;
	});

	if (visibleAttachments.length > 0) {
		const summary = visibleAttachments
			.map((attachment) => {
				const name = attachment.filename || attachment.contentType || "attachment";
				return `${name} (${formatBytes(attachment.size)})`;
			})
			.join(", ");
		rows.push(["Attachments", summary]);
	}

	const rowsHtml = rows
		.map(
			([label, value]) =>
				`<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`,
		)
		.join("");

	return [
		'<header class="email-header-card">',
		`<h1 class="email-header-subject">${escapeHtml(subject)}</h1>`,
		rowsHtml ? `<table class="email-header-meta"><tbody>${rowsHtml}</tbody></table>` : "",
		"</header>",
	].join("");
}

function formatAddressObject(value: AddressObject | AddressObject[] | undefined): string {
	if (!value) return "";
	const list = Array.isArray(value) ? value : [value];
	return list
		.map((entry) => entry.text?.trim())
		.filter((text): text is string => Boolean(text))
		.join(", ");
}

function formatBytes(size: number): string {
	if (!Number.isFinite(size) || size < 1024) return `${Math.max(0, Math.round(size || 0))} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function buildInlineImageMap(attachments: Attachment[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const attachment of attachments) {
		const rawCid = attachment.cid ?? attachment.contentId;
		if (!rawCid) continue;
		const mime = attachment.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
		if (!INLINE_IMAGE_TYPES.has(mime)) continue;
		const key = normalizeCid(rawCid);
		if (!key) continue;
		const base64 = Buffer.from(attachment.content).toString("base64");
		map.set(key, `data:${mime};base64,${base64}`);
	}
	return map;
}

function normalizeCid(raw: string): string {
	const stripped = raw.trim().replace(/^<|>$/g, "");
	try {
		return decodeURIComponent(stripped).toLowerCase();
	} catch {
		return stripped.toLowerCase();
	}
}

function extractEmailDocumentParts(rawHtml: string): {
	styles: string[];
	body: string;
	bodyStyle: string;
} {
	const styles: string[] = [];
	const withoutScripts = rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");

	const styleMatches = withoutScripts.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi);
	for (const match of styleMatches) {
		if (match[1]?.trim()) styles.push(match[1]);
	}

	let body = withoutScripts;
	let bodyStyle = "";
	const bodyMatch = withoutScripts.match(/<body\b([^>]*)>([\s\S]*?)<\/body>/i);
	if (bodyMatch) {
		const bodyAttrs = bodyMatch[1] ?? "";
		body = bodyMatch[2] ?? "";
		const inlineStyle = getAttribute(`<body${bodyAttrs}>`, "style") ?? "";
		const bgcolor = getAttribute(`<body${bodyAttrs}>`, "bgcolor");
		const styleParts: string[] = [];
		if (bgcolor && /^[#a-zA-Z0-9(),.\s%]+$/.test(bgcolor.trim())) {
			styleParts.push(`background-color: ${bgcolor.trim()}`);
		}
		if (inlineStyle.trim()) styleParts.push(inlineStyle.trim());
		bodyStyle = styleParts.join("; ");
	} else {
		body = body
			.replace(/<!DOCTYPE[^>]*>/gi, "")
			.replace(/<\/?(?:html|head)\b[^>]*>/gi, "")
			.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, "");
	}

	body = body.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
	return { styles, body, bodyStyle };
}

function sanitizeCss(
	css: string,
	context: { loadRemoteImages: boolean; resolveCid: (raw: string) => string | undefined },
): {
	css: string;
	trackersRemoved: number;
	remoteImagesBlocked: number;
	hasExternalResources: boolean;
} {
	let trackersRemoved = 0;
	let remoteImagesBlocked = 0;
	let hasExternalResources = false;

	let cleaned = css
		// Remove @import rules (slow network requests, tracking/SSRF vector)
		.replace(/@import\b[^;]+;?/gi, "")
		// Remove @font-face rules with remote URLs (font beacons & slow downloads)
		.replace(/@font-face\s*\{[^}]*\}/gi, (block) =>
			/url\s*\(\s*['"]?(?:https?:|\/\/)/i.test(block) ? "" : block,
		);

	cleaned = cleaned.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (_match, _quote, rawUrl) => {
		const trimmed = String(rawUrl).trim();
		const cidResolved = context.resolveCid(trimmed);
		if (cidResolved) return `url("${cidResolved}")`;
		if (/^data:image\//i.test(trimmed)) return `url("${trimmed}")`;
		if (!isRemoteHttpUrl(trimmed)) return "none";
		if (isTrackingUrl(trimmed)) {
			trackersRemoved += 1;
			return "none";
		}
		if (isBlockedNetworkUrl(trimmed)) return "none";
		if (!context.loadRemoteImages) {
			remoteImagesBlocked += 1;
			return "none";
		}
		hasExternalResources = true;
		return `url("${normalizeRemoteUrl(trimmed)}")`;
	});

	return {
		css: cleaned.trim(),
		trackersRemoved,
		remoteImagesBlocked,
		hasExternalResources,
	};
}

function sanitizeEmailBodyHtml(
	body: string,
	context: { loadRemoteImages: boolean; resolveCid: (raw: string) => string | undefined },
): {
	html: string;
	trackersRemoved: number;
	remoteImagesBlocked: number;
	hasExternalResources: boolean;
} {
	let trackersRemoved = 0;
	let remoteImagesBlocked = 0;
	let hasExternalResources = false;

	let html = body
		// Remove active / embedded / media elements
		.replace(
			/<(script|iframe|frame|frameset|object|embed|applet|video|audio)\b[^>]*>[\s\S]*?<\/\1>/gi,
			"",
		)
		.replace(
			/<(?:script|iframe|frame|frameset|object|embed|applet|video|audio|source|base)\b[^>]*\/?>/gi,
			"",
		)
		// Strip meta tags (especially refresh / CSP overrides)
		.replace(/<meta\b[^>]*\/?>/gi, "");

	// Filter <link> tags: drop preconnect/prefetch/preload/fonts/trackers; drop all if offline
	html = html.replace(/<link\b[^>]*\/?>/gi, (tag) => {
		if (!context.loadRemoteImages) return "";
		const rel = (getAttribute(tag, "rel") ?? "").toLowerCase();
		if (!/\bstylesheet\b/.test(rel)) return "";
		const href = getAttribute(tag, "href") ?? "";
		if (!isRemoteHttpUrl(href)) return "";
		const parsed = parseHttpUrl(href);
		if (!parsed || isBlockedNetworkUrl(href) || WEBFONT_HOST_PATTERN.test(parsed.hostname))
			return "";
		if (isTrackingUrl(href)) {
			trackersRemoved += 1;
			return "";
		}
		hasExternalResources = true;
		return stripDangerousAttributes(tag);
	});

	// Process <img> tags: resolve cid:, strip trackers, respect loadRemoteImages, eager load
	html = html.replace(/<img\b[^>]*\/?>/gi, (tag) => {
		const rawSrc = getAttribute(tag, "src")?.trim() ?? "";

		const cidResolved = rawSrc ? context.resolveCid(rawSrc) : undefined;
		if (cidResolved) {
			return stripImageLoadingAttributes(
				stripDangerousAttributes(replaceAttribute(tag, "src", cidResolved)),
			);
		}

		if (rawSrc && /^data:image\//i.test(rawSrc)) {
			return stripImageLoadingAttributes(stripDangerousAttributes(tag));
		}

		if (rawSrc && isTrackingImageTag(tag, rawSrc)) {
			trackersRemoved += 1;
			return "";
		}

		if (!rawSrc || !isRemoteHttpUrl(rawSrc) || isBlockedNetworkUrl(rawSrc)) {
			return "";
		}

		if (!context.loadRemoteImages) {
			remoteImagesBlocked += 1;
			return "";
		}

		hasExternalResources = true;
		let updated = replaceAttribute(tag, "src", normalizeRemoteUrl(rawSrc));
		updated = sanitizeSrcsetAttribute(updated, () => {
			trackersRemoved += 1;
		});
		return stripImageLoadingAttributes(stripDangerousAttributes(updated));
	});

	// Sanitize legacy HTML background="..." attributes (common on <table>/<td>)
	html = html.replace(
		/\bbackground\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
		(_match, dq, sq, bare) => {
			const value = String(dq ?? sq ?? bare ?? "").trim();
			const cidResolved = context.resolveCid(value);
			if (cidResolved) return `background="${cidResolved}"`;
			if (/^data:image\//i.test(value)) return `background="${escapeAttribute(value)}"`;
			if (!isRemoteHttpUrl(value)) return "";
			if (isTrackingUrl(value)) {
				trackersRemoved += 1;
				return "";
			}
			if (isBlockedNetworkUrl(value)) return "";
			if (!context.loadRemoteImages) {
				remoteImagesBlocked += 1;
				return "";
			}
			hasExternalResources = true;
			return `background="${escapeAttribute(normalizeRemoteUrl(value))}"`;
		},
	);

	// Sanitize inline style="..." attributes for url(...) trackers / remote URLs
	html = html.replace(
		/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
		(match, dq: string | undefined, sq: string | undefined) => {
			const quote = dq !== undefined ? '"' : "'";
			const rawStyle = decodeBasicEntities(dq ?? sq ?? "");
			if (!/url\s*\(/i.test(rawStyle)) return match;
			const result = sanitizeCss(rawStyle, context);
			trackersRemoved += result.trackersRemoved;
			remoteImagesBlocked += result.remoteImagesBlocked;
			if (result.hasExternalResources) hasExternalResources = true;
			const escaped = result.css.replace(
				new RegExp(quote, "g"),
				quote === '"' ? "&quot;" : "&#39;",
			);
			return `style=${quote}${escaped}${quote}`;
		},
	);

	// Remove inline event handlers and dangerous javascript:/vbscript: href/src/action attributes
	html = stripDangerousAttributes(html);

	return {
		html,
		trackersRemoved,
		remoteImagesBlocked,
		hasExternalResources,
	};
}

function sanitizeSrcsetAttribute(tag: string, onTracker: () => void): string {
	const srcset = getAttribute(tag, "srcset");
	if (!srcset) return tag;
	const entries = srcset
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean)
		.filter((part) => {
			const url = part.split(/\s+/)[0] ?? "";
			if (isTrackingUrl(url)) {
				onTracker();
				return false;
			}
			return isRemoteHttpUrl(url) && !isBlockedNetworkUrl(url);
		})
		.map((part) => {
			const [url, ...rest] = part.split(/\s+/);
			return [normalizeRemoteUrl(url), ...rest].join(" ");
		});
	if (entries.length === 0) {
		return tag.replace(/\s+\bsrcset\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
	}
	return replaceAttribute(tag, "srcset", entries.join(", "));
}

function stripImageLoadingAttributes(tag: string): string {
	return tag
		.replace(/\s+\bloading\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
		.replace(/\s+\bdecoding\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
}

function stripDangerousAttributes(html: string): string {
	return html
		.replace(/\s+\bon[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
		.replace(/\s+\bsrcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
		.replace(
			/\s+\b(href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript):[^"]*"|'\s*(?:javascript|vbscript):[^']*'|(?:javascript|vbscript):[^\s>]+)/gi,
			"",
		);
}

function getAttribute(tag: string, name: string): string | undefined {
	const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>"']+))`, "i");
	const match = tag.match(pattern);
	if (!match) return undefined;
	return decodeBasicEntities(match[1] ?? match[2] ?? match[3] ?? "");
}

function replaceAttribute(tag: string, name: string, value: string): string {
	const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>"']+)`, "i");
	const escaped = escapeAttribute(value);
	return pattern.test(tag) ? tag.replace(pattern, `${name}="${escaped}"`) : tag;
}

function isHiddenByStyle(style: string): boolean {
	if (!style) return false;
	return (
		/\bdisplay\s*:\s*none\b/i.test(style) ||
		/\bvisibility\s*:\s*hidden\b/i.test(style) ||
		/\bopacity\s*:\s*0(?:\.0+)?(?:\s|!|;|$)/i.test(style) ||
		/\bmax-(?:width|height)\s*:\s*0(?:px|em|rem|%)?(?:\s|!|;|$)/i.test(style)
	);
}

function extractStyleProp(style: string, prop: string): string | undefined {
	const pattern = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i");
	return style.match(pattern)?.[1]?.trim();
}

function parseCssOrAttrPixels(
	attrValue: string | undefined,
	styleValue: string | undefined,
): number | undefined {
	const stylePx = parsePixelValue(styleValue);
	if (stylePx !== undefined) return stylePx;
	return parsePixelValue(attrValue);
}

function parsePixelValue(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim().replace(/\s*!important$/i, "");
	const match = trimmed.match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
	if (!match) return undefined;
	return Number.parseFloat(match[1]);
}

function isRemoteHttpUrl(raw: string): boolean {
	return /^(?:https?:\/\/|\/\/)/i.test(raw.trim());
}

function normalizeRemoteUrl(raw: string): string {
	const trimmed = raw.trim();
	return trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
}

function parseHttpUrl(raw: string): URL | undefined {
	const trimmed = raw.trim();
	if (!isRemoteHttpUrl(trimmed)) return undefined;
	try {
		const url = new URL(normalizeRemoteUrl(trimmed));
		return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
	} catch {
		return undefined;
	}
}

function isPrivateIpHost(host: string): boolean {
	if (host.startsWith("[") && host.endsWith("]")) {
		const ipv6 = host.slice(1, -1).toLowerCase();
		return (
			ipv6 === "::1" ||
			ipv6 === "::" ||
			ipv6.startsWith("fe80:") ||
			ipv6.startsWith("fc") ||
			ipv6.startsWith("fd") ||
			ipv6.startsWith("::ffff:")
		);
	}
	const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!ipv4) return false;
	const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 192 && b === 168) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

function decodeBasicEntities(value: string): string {
	return value
		.replace(/&amp;/gi, "&")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">");
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function escapeAttribute(value: string): string {
	return escapeHtml(value);
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
