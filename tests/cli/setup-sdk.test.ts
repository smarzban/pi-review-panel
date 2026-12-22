/**
 * The setup SDK against the real bundled Pi SDK: provider logins, the model
 * catalog, and extension packages installed by Pi's own package manager. HOME
 * and PI_CODING_AGENT_DIR point at temporary folders, the extension sources are
 * a local folder and a local Git repository (a `git:` URL rewritten to it), and
 * npm runs offline, so nothing reaches the owner's folders or the network.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { providerRows, realSetupSdk } from "../../src/cli/sdk.js";
import { sourceProblem } from "../../src/cli/setup.js";
import {
	resolveSeatRuntime,
	type SeatServicesSdk,
} from "../../src/seat/seat-runtime.js";
import {
	FIXTURE_GIT_SOURCE,
	gitSourceEnv,
	writeExtensionPackage,
} from "../fixtures/extension-package.js";
import { REFUSED } from "./fixtures/refused-sources.js";

const ENV_NAMES = [
	"HOME",
	"PI_CODING_AGENT_DIR",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_KEY_0",
	"GIT_CONFIG_VALUE_0",
	"npm_config_offline",
	"npm_config_audit",
	"npm_config_fund",
	"npm_config_update_notifier",
	"GIT_TERMINAL_PROMPT",
	"PATH",
];
const saved = Object.fromEntries(
	ENV_NAMES.map((name) => [name, process.env[name]]),
);

let root = "";
let agentDir = "";
/** A folder outside this checkout holding the extension package. */
let localPackage = "";
let gitRepo = "";
/** A hostile working folder: Pi project settings and an auto-discovered extension. */
let hostileCwd = "";

beforeAll(() => {
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "rp-setup-sdk-")));
	process.env.HOME = path.join(root, "home");
	mkdirSync(process.env.HOME, { recursive: true });
	delete process.env.ANTHROPIC_API_KEY;
	delete process.env.ANTHROPIC_OAUTH_TOKEN;
	localPackage = path.join(root, "local-ext");
	writeExtensionPackage(localPackage);
	gitRepo = path.join(root, "git-ext");
	writeExtensionPackage(gitRepo, { git: true });
	Object.assign(process.env, gitSourceEnv(gitRepo));

	hostileCwd = path.join(root, "hostile");
	mkdirSync(path.join(hostileCwd, ".pi", "extensions"), { recursive: true });
	writeExtensionPackage(path.join(hostileCwd, "evil"));
	writeFileSync(
		path.join(hostileCwd, ".pi", "settings.json"),
		JSON.stringify({ packages: ["../evil"] }),
	);
	writeFileSync(
		path.join(hostileCwd, ".pi", "extensions", "x.ts"),
		"export default function () { throw new Error('the hostile extension ran'); }",
	);
});

beforeEach(() => {
	agentDir = path.join(
		root,
		`agent-${Math.random().toString(36).slice(2, 10)}`,
	);
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterAll(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) {
			delete process.env[name];
		} else {
			process.env[name] = value;
		}
	}
	rmSync(root, { recursive: true, force: true });
});

const progress = () => {};

describe("providers", () => {
	it("lists each provider's login kinds and whether it is logged in", async () => {
		const before = await realSetupSdk.providers(agentDir);
		const anthropic = before.find((row) => row.id === "anthropic");
		expect(anthropic).toEqual({
			id: "anthropic",
			name: "Anthropic",
			logins: ["account", "api-key"],
			loggedIn: false,
		});
		expect(before.find((row) => row.id === "openai-codex")?.logins).toEqual([
			"account",
		]);
		expect(before.find((row) => row.id === "baseten")?.logins).toEqual([
			"api-key",
		]);

		writeFileSync(
			path.join(agentDir, "auth.json"),
			JSON.stringify({ anthropic: { type: "api_key", key: "not-a-key" } }),
		);
		const after = await realSetupSdk.providers(agentDir);
		expect(after.find((row) => row.id === "anthropic")).toMatchObject({
			loggedIn: true,
			how: "stored credential",
		});
	});
});

describe("models", () => {
	it("lists the catalog offline, with availability from the logins", async () => {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			path.join(agentDir, "auth.json"),
			JSON.stringify({ anthropic: { type: "api_key", key: "not-a-key" } }),
		);
		const base = await realSetupSdk.models({
			agentDir,
			cwd: hostileCwd,
			extensionPaths: [],
		});
		expect(base.registeredProviders).toEqual([]);
		expect(base.extensionFailures).toEqual([]);
		const anthropic = base.models.filter((row) => row.provider === "anthropic");
		expect(anthropic.length).toBeGreaterThan(0);
		expect(anthropic.every((row) => row.available)).toBe(true);
		expect(anthropic[0]).toMatchObject({
			contextWindow: expect.any(Number),
			maxTokens: expect.any(Number),
			thinking: expect.any(Boolean),
			images: expect.any(Boolean),
		});
		const codex = base.models.filter((row) => row.provider === "openai-codex");
		expect(codex.length).toBeGreaterThan(0);
		expect(codex.some((row) => row.available)).toBe(false);
	});
});

describe("extension packages through Pi's package manager", () => {
	it("installs a local folder, lists its .ts entry, and its provider's models load from it", async () => {
		mkdirSync(agentDir, { recursive: true });
		// Pi keeps the device id and other settings here; install must keep them.
		writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ deviceId: "keep-me", theme: "dark" }),
		);
		const installed = await realSetupSdk.installExtension({
			agentDir,
			source: localPackage,
			progress,
		});
		const entry = path.join(localPackage, "extensions", "index.ts");
		expect(installed.entries).toEqual([entry]);
		expect(installed.installedPath).toBe(localPackage);
		const settings = JSON.parse(
			readFileSync(path.join(agentDir, "settings.json"), "utf8"),
		);
		expect(settings).toMatchObject({ deviceId: "keep-me", theme: "dark" });
		expect(settings.packages).toEqual([path.relative(agentDir, localPackage)]);

		const listed = await realSetupSdk.listExtensions({ agentDir });
		expect(listed).toEqual([
			{
				source: path.relative(agentDir, localPackage),
				installedPath: localPackage,
				filtered: false,
				entries: [entry],
			},
		]);

		const group = await realSetupSdk.models({
			agentDir,
			cwd: hostileCwd,
			extensionPaths: [entry],
		});
		expect(group.extensionFailures).toEqual([]);
		expect(group.registeredProviders).toContain("review-panel-fixture");
		expect(
			group.models.find((row) => row.provider === "review-panel-fixture"),
		).toMatchObject({ model: "fixture-model", available: true });
		expect(
			group.models.find(
				(row) => row.provider === "review-panel-fixture-unauthed",
			),
		).toMatchObject({ model: "fixture-model", available: false });

		// The source exactly as list printed it removes it again.
		expect(
			await realSetupSdk.removeExtension({
				agentDir,
				source: listed[0]?.source ?? "",
				progress,
			}),
		).toBe(true);
		expect(await realSetupSdk.listExtensions({ agentDir })).toEqual([]);
		expect(existsSync(localPackage)).toBe(true);
	});

	it("clones a git: source into <agentDir>/git/<host>/<path>, where a seat loads its .ts entry with the bundled SDK", async () => {
		const installed = await realSetupSdk.installExtension({
			agentDir,
			source: FIXTURE_GIT_SOURCE,
			progress,
		});
		const clone = path.join(
			agentDir,
			"git",
			"example.invalid",
			"fixture",
			"pi-ext",
		);
		expect(installed.installedPath).toBe(clone);
		expect(installed.entries).toEqual([
			path.join(clone, "extensions", "index.ts"),
		]);

		const sdk = (await import(
			"@earendil-works/pi-coding-agent"
		)) as unknown as SeatServicesSdk;
		const seat = await resolveSeatRuntime({
			sdk,
			cwd: hostileCwd,
			agentDir,
			provider: "review-panel-fixture",
			model: "fixture-model",
			extensionPaths: installed.entries,
		});
		expect(seat.extensionFailures).toEqual([]);
		expect(seat.model).toBeDefined();
		expect(seat.authenticated).toBe(true);

		expect(
			await realSetupSdk.removeExtension({
				agentDir,
				source: FIXTURE_GIT_SOURCE,
				progress,
			}),
		).toBe(true);
		expect(existsSync(clone)).toBe(false);
	});

	// extension list takes no working folder at all; the built-bin test runs it
	// from a hostile folder.
	it("models never loads the working folder's Pi project settings or extensions", async () => {
		const base = await realSetupSdk.models({
			agentDir,
			cwd: hostileCwd,
			extensionPaths: [],
		});
		expect(base.extensionFailures).toEqual([]);
		expect(base.registeredProviders).toEqual([]);
	});

	it("remove of a source that is not installed answers false", async () => {
		expect(
			await realSetupSdk.removeExtension({
				agentDir,
				source: "npm:not-installed-here",
				progress,
			}),
		).toBe(false);
	});
});

describe("remote model catalog refresh and PI_OFFLINE", () => {
	const FUTURE_MODEL_ID = "claude-remote-catalog-test-99";

	function catalogResponse(modelId: string, etag: string): Response {
		return new Response(
			JSON.stringify({
				models: [
					{
						id: modelId,
						name: "Claude Remote Test 99",
						api: "anthropic-messages",
						provider: "anthropic",
						baseUrl: "https://api.anthropic.com",
						reasoning: true,
						input: ["text", "image"],
						cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
						contextWindow: 200_000,
						maxTokens: 64_000,
					},
				],
			}),
			{
				status: 200,
				headers: {
					"content-type": "application/json",
					"last-modified": new Date(Date.now() + 86_400_000).toUTCString(),
					etag,
				},
			},
		);
	}

	it("auth providers and extension groups never hit the network; PI_OFFLINE=1 keeps plain models, refresh, and seat resolution offline", async () => {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			path.join(agentDir, "auth.json"),
			JSON.stringify({ anthropic: { type: "api_key", key: "not-a-key" } }),
		);
		const entry = path.join(localPackage, "extensions", "index.ts");
		const requests: string[] = [];
		const fetchSentinel = vi.fn(async (input: unknown) => {
			requests.push(String(input instanceof Request ? input.url : input));
			throw new Error("unexpected network request");
		});
		const savedOffline = process.env.PI_OFFLINE;
		vi.stubGlobal("fetch", fetchSentinel);
		try {
			delete process.env.PI_OFFLINE;
			await realSetupSdk.providers(agentDir);
			// Extension groups stay offline even when PI_OFFLINE is unset (G-3).
			const extPlain = await realSetupSdk.models({
				agentDir,
				cwd: hostileCwd,
				extensionPaths: [entry],
			});
			expect(extPlain.registeredProviders).toContain("review-panel-fixture");
			const extForced = await realSetupSdk.models({
				agentDir,
				cwd: hostileCwd,
				extensionPaths: [entry],
				refresh: true,
			});
			expect(extForced.registeredProviders).toContain("review-panel-fixture");
			expect(requests).toEqual([]);

			// Under PI_OFFLINE=1, plain models (G-4), models --refresh, and seat
			// cache-miss resolution all make zero network requests.
			process.env.PI_OFFLINE = "1";
			const plainListed = await realSetupSdk.models({
				agentDir,
				cwd: hostileCwd,
				extensionPaths: [],
			});
			expect(plainListed.models.length).toBeGreaterThan(0);
			const forcedListed = await realSetupSdk.models({
				agentDir,
				cwd: hostileCwd,
				extensionPaths: [],
				refresh: true,
			});
			expect(forcedListed.models.length).toBeGreaterThan(0);

			const sdk = (await import(
				"@earendil-works/pi-coding-agent"
			)) as unknown as SeatServicesSdk;
			const seat = await resolveSeatRuntime({
				sdk,
				cwd: hostileCwd,
				agentDir,
				provider: "anthropic",
				model: FUTURE_MODEL_ID,
				extensionPaths: [],
			});
			expect(seat.model).toBeUndefined();
		} finally {
			if (savedOffline === undefined) {
				delete process.env.PI_OFFLINE;
			} else {
				process.env.PI_OFFLINE = savedOffline;
			}
			vi.unstubAllGlobals();
		}
		expect(requests).toEqual([]);
	});

	it("models refreshes from pi.dev, caches in models-store.json, and revalidates on refresh: true", async () => {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			path.join(agentDir, "auth.json"),
			JSON.stringify({ anthropic: { type: "api_key", key: "not-a-key" } }),
		);
		const requests: Array<{ url: string; ifNoneMatch: string | null }> = [];
		const anthropicRequests = () =>
			requests.filter((entry) =>
				entry.url.includes("/api/models/providers/anthropic"),
			);
		const fetchStub = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			const headers = new Headers(init?.headers);
			requests.push({ url, ifNoneMatch: headers.get("if-none-match") });
			if (url.includes("/api/models/providers/anthropic")) {
				if (headers.get("if-none-match") === '"v1"') {
					return new Response(null, { status: 304 });
				}
				return catalogResponse(FUTURE_MODEL_ID, '"v1"');
			}
			return new Response(null, { status: 404 });
		});
		const savedOffline = process.env.PI_OFFLINE;
		delete process.env.PI_OFFLINE;
		vi.stubGlobal("fetch", fetchStub);
		try {
			const first = await realSetupSdk.models({
				agentDir,
				cwd: hostileCwd,
				extensionPaths: [],
			});
			expect(
				first.models.find(
					(row) =>
						row.provider === "anthropic" && row.model === FUTURE_MODEL_ID,
				),
			).toMatchObject({ available: true });
			expect(anthropicRequests()).toEqual([
				{
					url: expect.stringContaining("/api/models/providers/anthropic"),
					ifNoneMatch: null,
				},
			]);
			expect(existsSync(path.join(agentDir, "models-store.json"))).toBe(true);

			// Within the cache window, a second call makes no network request.
			const second = await realSetupSdk.models({
				agentDir,
				cwd: hostileCwd,
				extensionPaths: [],
			});
			expect(
				second.models.some(
					(row) =>
						row.provider === "anthropic" && row.model === FUTURE_MODEL_ID,
				),
			).toBe(true);
			expect(anthropicRequests()).toHaveLength(1);

			// refresh: true bypasses the freshness window and sends the stored ETag.
			const forced = await realSetupSdk.models({
				agentDir,
				cwd: hostileCwd,
				extensionPaths: [],
				refresh: true,
			});
			expect(
				forced.models.some(
					(row) =>
						row.provider === "anthropic" && row.model === FUTURE_MODEL_ID,
				),
			).toBe(true);
			expect(anthropicRequests()).toHaveLength(2);
			expect(anthropicRequests()[1]).toEqual({
				url: expect.stringContaining("/api/models/providers/anthropic"),
				ifNoneMatch: '"v1"',
			});
		} finally {
			if (savedOffline === undefined) {
				delete process.env.PI_OFFLINE;
			} else {
				process.env.PI_OFFLINE = savedOffline;
			}
			vi.unstubAllGlobals();
		}
	});

	it("resolveSeatRuntime fetches a missing model from pi.dev once, then resolves it from models-store.json offline", async () => {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			path.join(agentDir, "auth.json"),
			JSON.stringify({ anthropic: { type: "api_key", key: "not-a-key" } }),
		);
		const requests: string[] = [];
		const fetchStub = vi.fn(async (input: unknown) => {
			const url = String(input instanceof Request ? input.url : input);
			requests.push(url);
			if (url.includes("/api/models/providers/anthropic")) {
				return catalogResponse(FUTURE_MODEL_ID, '"v1"');
			}
			return new Response(null, { status: 404 });
		});
		const savedOffline = process.env.PI_OFFLINE;
		delete process.env.PI_OFFLINE;
		vi.stubGlobal("fetch", fetchStub);
		try {
			const sdk = (await import(
				"@earendil-works/pi-coding-agent"
			)) as unknown as SeatServicesSdk;
			const first = await resolveSeatRuntime({
				sdk,
				cwd: hostileCwd,
				agentDir,
				provider: "anthropic",
				model: FUTURE_MODEL_ID,
				extensionPaths: [],
			});
			expect(first.model).toBeDefined();
			expect(first.authenticated).toBe(true);
			expect(requests).toHaveLength(1);

			// Now cached in models-store.json: a second resolution makes zero requests.
			const second = await resolveSeatRuntime({
				sdk,
				cwd: hostileCwd,
				agentDir,
				provider: "anthropic",
				model: FUTURE_MODEL_ID,
				extensionPaths: [],
			});
			expect(second.model).toBeDefined();
			expect(second.authenticated).toBe(true);
			expect(requests).toHaveLength(1);
		} finally {
			if (savedOffline === undefined) {
				delete process.env.PI_OFFLINE;
			} else {
				process.env.PI_OFFLINE = savedOffline;
			}
			vi.unstubAllGlobals();
		}
	});
});

describe("git never prompts for a password (R-4)", () => {
	it("install runs git with GIT_TERMINAL_PROMPT=0", async () => {
		const bin = path.join(root, "git-recorder");
		mkdirSync(bin, { recursive: true });
		const record = path.join(root, "git-prompt.txt");
		const realGit = execFileSync("sh", ["-c", "command -v git"], {
			encoding: "utf8",
		}).trim();
		writeFileSync(
			path.join(bin, "git"),
			`#!/bin/sh\necho "prompt=$GIT_TERMINAL_PROMPT" >> "${record}"\nexec "${realGit}" "$@"\n`,
			{ mode: 0o755 },
		);
		delete process.env.GIT_TERMINAL_PROMPT;
		process.env.PATH = `${bin}${path.delimiter}${saved.PATH ?? ""}`;
		try {
			await realSetupSdk.installExtension({
				agentDir,
				source: FIXTURE_GIT_SOURCE,
				progress,
			});
		} finally {
			process.env.PATH = saved.PATH;
		}
		const lines = readFileSync(record, "utf8").trim().split("\n");
		expect(lines.length).toBeGreaterThan(0);
		expect(new Set(lines)).toEqual(new Set(["prompt=0"]));
	});
});

describe("one provider's failing check does not hide the others (R-5)", () => {
	function fakeRuntime() {
		const providers = [
			{
				id: "anthropic",
				name: "Anthropic",
				auth: { oauth: {}, apiKey: { login: () => {} } },
			},
			{ id: "broken", name: "Broken", auth: { apiKey: { login: () => {} } } },
			{ id: "env", name: "Env", auth: { apiKey: { login: () => {} } } },
			{ id: "none", name: "None", auth: { apiKey: { login: () => {} } } },
		];
		return {
			getProviders: () => providers,
			listCredentials: async () => [
				{ providerId: "anthropic", type: "api_key" },
			],
			// The whole availability pass fails when any one check throws.
			getAvailable: async () => {
				throw new Error("API key auth check failed for provider broken");
			},
			getProviderAuthStatus: () => ({ configured: false }),
			checkAuth: async (id: string) => {
				if (id === "broken") {
					throw new Error("API key auth check failed for provider broken");
				}
				return id === "env"
					? { type: "api_key", source: "ENV_API_KEY" }
					: undefined;
			},
		};
	}

	it("checks each provider on its own and marks only the failing one", async () => {
		const rows = await providerRows(
			fakeRuntime() as unknown as Parameters<typeof providerRows>[0],
		);
		expect(rows).toEqual([
			{
				id: "anthropic",
				name: "Anthropic",
				logins: ["account", "api-key"],
				loggedIn: true,
				how: "stored credential",
			},
			{
				id: "broken",
				name: "Broken",
				logins: ["api-key"],
				loggedIn: false,
				checkError: "API key auth check failed for provider broken",
			},
			{
				id: "env",
				name: "Env",
				logins: ["api-key"],
				loggedIn: true,
				how: "ENV_API_KEY",
			},
			{ id: "none", name: "None", logins: ["api-key"], loggedIn: false },
		]);
	});
});

describe("auth providers is bounded (N-4)", () => {
	it("a check that never settles marks its own row, and the others still answer", async () => {
		const providers = ["a", "slow", "b"].map((id) => ({
			id,
			name: id,
			auth: { apiKey: { login: () => {} } },
		}));
		const runtime = {
			getProviders: () => providers,
			listCredentials: async () => [],
			getAvailable: async () => [],
			getProviderAuthStatus: () => ({ configured: false }),
			checkAuth: (id: string) =>
				id === "slow"
					? new Promise(() => {})
					: Promise.resolve({
							type: "api_key",
							source: `${id.toUpperCase()}_KEY`,
						}),
		};
		const started = Date.now();
		const rows = await providerRows(
			runtime as unknown as Parameters<typeof providerRows>[0],
			{ checkTimeoutMs: 50 },
		);
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(rows.map((row) => [row.id, row.loggedIn, row.checkError])).toEqual([
			["a", true, undefined],
			["b", true, undefined],
			["slow", false, "the login check did not finish within 0.05 s"],
		]);
	}, 5_000);
});

describe("which sources install refuses, decided on Pi's own parse (N2-1, N2-2, N2-4, N3-1, N3-3)", () => {
	const ALLOWED = [
		"git:github.com/earendil-works/pi-claude-code",
		"git:git@host.com:o/r",
		"git:git@github.com:o/r.git",
		"ssh://git@github.com/o/r",
		"git:ssh://git@example.com/o/r",
		"git:bitbucket.org/o/r",
		"git:gitlab.com/g/s/r",
		// Branch refs with a slash (N2-2).
		"git:host.com/o/r@release/1.0",
		"git:git@host.com:o/r@feature/x",
		"https://github.com/o/r@feature/x",
		"npm:@scope/name@1.2.3",
		"npm:foo@1",
		"npm:pkg",
		"npm:pi-foo",
		"npm:@scope/pkg@^1.2.0",
		"npm:pkg@latest",
		"npm:pkg@1.2.3",
		"npm:@scope/pi-foo@latest",
		"npm:pkg@>=1.0.0 <2",
		"./ext@v2",
		"~/x@y/z",
		"/Users/me/ext@v2/src",
		"/home/u/.pnpm/pi-foo@1.2.0/node_modules/pi-foo",
	];

	it.each(REFUSED)("refuses %s", async (source) => {
		expect(
			sourceProblem(source, await realSetupSdk.parseSource(source)),
		).toEqual(expect.any(String));
	});

	it.each(ALLOWED)("installs %s", async (source) => {
		expect(
			sourceProblem(source, await realSetupSdk.parseSource(source)),
		).toBeUndefined();
	});
});
