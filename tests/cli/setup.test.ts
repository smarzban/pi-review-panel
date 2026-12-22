/**
 * The no-Pi setup commands (`auth providers`, `models`, `extension ...`)
 * through `run()`, against a fake setup SDK. The real SDK is exercised in
 * `setup-sdk.test.ts` and from the built bin in `built.test.ts`.
 */
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { AgentDirChoice } from "../../src/cli/agent-dir.js";
import type { AuthSdk, AuthTerminal } from "../../src/cli/auth.js";
import {
	EXIT_FAILED,
	EXIT_OK,
	EXIT_USAGE,
	type RunDeps,
	type RunIo,
	run,
} from "../../src/cli/run.js";
import { realSetupSdk } from "../../src/cli/sdk.js";
import {
	type InstalledExtension,
	type ModelGroup,
	redactSecrets,
	type SetupSdk,
} from "../../src/cli/setup.js";
import { REFUSED, TOKEN } from "./fixtures/refused-sources.js";

const HOME = "/home/user";
const PI_FOLDER: AgentDirChoice = {
	dir: path.join(HOME, ".pi", "agent"),
	source: "pi",
};
const OWN_FOLDER: AgentDirChoice = {
	dir: path.join(HOME, ".pi-review-panel", "agent"),
	source: "review-panel",
};

const CLAUDE_CODE_ENTRY =
	"/home/user/.pi-review-panel/agent/git/github.com/earendil-works/pi-claude-code/extensions/index.ts";

function model(
	provider: string,
	id: string,
	available: boolean,
	extra: Partial<ModelGroup["models"][number]> = {},
): ModelGroup["models"][number] {
	return {
		provider,
		model: id,
		name: id,
		contextWindow: 200_000,
		maxTokens: 32_000,
		thinking: true,
		images: false,
		available,
		...extra,
	};
}

const BASE: ModelGroup = {
	registeredProviders: [],
	extensionFailures: [],
	models: [
		model("anthropic", "claude-sonnet-5", true),
		model("anthropic", "claude-opus-5", true, {
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			images: true,
		}),
		model("openai-codex", "gpt-5.6-terra", false, { thinking: false }),
	],
};

/** An extension group: it registers claude-code and also re-lists a built-in. */
const CLAUDE_CODE: ModelGroup = {
	registeredProviders: ["claude-code"],
	extensionFailures: [],
	models: [
		model("claude-code", "opus", true),
		model("anthropic", "claude-opus-5", true),
	],
};

const INSTALLED: InstalledExtension[] = [
	{
		source: "git:github.com/earendil-works/pi-claude-code",
		installedPath:
			"/home/user/.pi-review-panel/agent/git/github.com/earendil-works/pi-claude-code",
		filtered: false,
		entries: [CLAUDE_CODE_ENTRY],
	},
];

function fakeSdk(overrides: Partial<SetupSdk> = {}) {
	const modelCalls: (readonly string[])[] = [];
	const installs: { source: string; agentDir: string }[] = [];
	const removals: string[] = [];
	const sdk: SetupSdk = {
		providers: async () => [
			{
				id: "anthropic",
				name: "Anthropic",
				logins: ["account", "api-key"],
				loggedIn: true,
				how: "stored credential",
			},
			{
				id: "openai-codex",
				name: "OpenAI Codex",
				logins: ["account"],
				loggedIn: false,
			},
			{ id: "baseten", name: "Baseten", logins: ["api-key"], loggedIn: false },
			{
				id: "ollama",
				name: "Ollama",
				logins: [],
				loggedIn: true,
				how: "models.json key",
			},
		],
		models: vi.fn(async (input) => {
			modelCalls.push(input.extensionPaths);
			if (input.extensionPaths.length === 0) {
				return BASE;
			}
			if (input.extensionPaths[0] === CLAUDE_CODE_ENTRY) {
				return CLAUDE_CODE;
			}
			return { registeredProviders: [], extensionFailures: [], models: [] };
		}),
		listExtensions: async () => INSTALLED,
		installExtension: vi.fn(async (input) => {
			installs.push({ source: input.source, agentDir: input.agentDir });
			input.progress(`Installing ${input.source}...`);
			return {
				source: input.source,
				installedPath: "/installed/at",
				filtered: false,
				entries: ["/installed/at/extensions/a.ts", "/installed/at/b.js"],
			};
		}),
		removeExtension: vi.fn(async (input) => {
			removals.push(input.source);
			return INSTALLED.some((entry) => entry.source === input.source);
		}),
		// Pi's own parser: the refusal decides on what Pi would parse.
		parseSource: realSetupSdk.parseSource,
		...overrides,
	};
	return { sdk, modelCalls, installs, removals };
}

function harness(
	options: {
		sdk?: SetupSdk;
		agentDir?: AgentDirChoice;
		cwd?: string;
		extensionTimeoutMs?: number;
	} = {},
) {
	let stdout = "";
	let stderr = "";
	const controller = new AbortController();
	const terminal: AuthTerminal = {
		interactive: false,
		write: () => {},
		question: async () => "",
		secret: async () => "",
		readStdin: async () => "",
	};
	const io: RunIo = {
		cwd: options.cwd ?? "/work",
		env: {},
		home: HOME,
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		readStdin: async () => "",
		readFile: () => {
			throw new Error("ENOENT");
		},
		signal: controller.signal,
		terminal,
	};
	const deps: RunDeps = {
		agentDir: options.agentDir ?? OWN_FOLDER,
		cliVersion: "9.9.9",
		sdkVersion: async () => "1.5.2",
		actions: {} as RunDeps["actions"],
		authSdk: {} as AuthSdk,
		setupSdk: options.sdk ?? fakeSdk().sdk,
		...(options.extensionTimeoutMs === undefined
			? {}
			: { extensionTimeoutMs: options.extensionTimeoutMs }),
		skillSource: { dir: "/skill", version: "9.9.9", platform: "darwin" },
	};
	return {
		run: (argv: string[]) => run(argv, io, deps),
		out: () => stdout,
		err: () => stderr,
		controller,
	};
}

describe("auth providers", () => {
	it("lists every provider with its login kinds and whether it is logged in", async () => {
		const h = harness();
		expect(await h.run(["auth", "providers"])).toBe(EXIT_OK);
		const lines = h.out().split("\n");
		expect(lines[0]).toBe(
			`Agent folder: ${OWN_FOLDER.dir} (review-panel's own folder; no Pi login found in ~/.pi/agent)`,
		);
		const row = (id: string) =>
			lines.find((line) => line.startsWith(`${id} `)) ?? "";
		expect(row("anthropic")).toMatch(
			/^anthropic\s+Anthropic\s+account or API key\s+logged in \(stored credential\)$/,
		);
		expect(row("openai-codex")).toMatch(
			/^openai-codex\s+OpenAI Codex\s+account\s+not logged in$/,
		);
		expect(row("baseten")).toMatch(
			/^baseten\s+Baseten\s+API key\s+not logged in$/,
		);
		expect(row("ollama")).toMatch(
			/^ollama\s+Ollama\s+none\s+configured \(models\.json key\)$/,
		);
		expect(h.out()).toContain("review-panel auth login <provider>");
		expect(h.out()).toContain(
			"review-panel auth login <provider> --api-key < key-file",
		);
		// auth login loads no extension, so extension providers are pointed elsewhere.
		expect(h.out()).toContain("review-panel extension list");
	});

	it("--json prints the agent folder and the provider objects", async () => {
		const h = harness({ agentDir: PI_FOLDER });
		expect(await h.run(["auth", "providers", "--json"])).toBe(EXIT_OK);
		const result = JSON.parse(h.out());
		expect(result.agentDir).toBe(PI_FOLDER.dir);
		expect(result.providers[0]).toEqual({
			id: "anthropic",
			name: "Anthropic",
			logins: ["account", "api-key"],
			loggedIn: true,
			how: "stored credential",
		});
	});

	it("refuses arguments it does not take", async () => {
		const h = harness();
		expect(await h.run(["auth", "providers", "anthropic"])).toBe(EXIT_USAGE);
		expect(h.err()).toContain(
			'auth providers: unexpected argument "anthropic"',
		);
	});
});

describe("models", () => {
	it("lists the models available with the current logins, built-ins and installed extensions each loaded on their own", async () => {
		const { sdk, modelCalls } = fakeSdk();
		const h = harness({ sdk });
		expect(await h.run(["models"])).toBe(EXIT_OK);
		// The base runtime, then each installed package's entries in isolation.
		expect(modelCalls).toEqual([[], [CLAUDE_CODE_ENTRY]]);
		const lines = h.out().split("\n");
		const header = lines.findIndex((line) => line.startsWith("provider "));
		expect(lines[header]).toMatch(
			/^provider\s+model\s+context\s+max-out\s+thinking\s+images\s+extension$/,
		);
		const rows = lines.slice(header + 1, header + 4);
		expect(rows[0]).toMatch(
			/^anthropic\s+claude-opus-5\s+1M\s+128K\s+yes\s+yes\s*$/,
		);
		expect(rows[1]).toMatch(
			/^anthropic\s+claude-sonnet-5\s+200K\s+32K\s+yes\s+no\s*$/,
		);
		expect(rows[2]).toMatch(
			/^claude-code\s+opus\s+200K\s+32K\s+yes\s+no\s+git:github\.com\/earendil-works\/pi-claude-code$/,
		);
		// Not logged in: not listed without a provider or --all.
		expect(h.out()).not.toContain("gpt-5.6-terra");
		// A built-in an extension re-lists is not repeated as that extension's.
		expect(lines.filter((line) => line.startsWith("anthropic ")).length).toBe(
			2,
		);
	});

	it("prints a ready-to-copy roster row for the first model", async () => {
		const h = harness();
		await h.run(["models"]);
		const json = h
			.out()
			.split("\n")
			.find((line) => line.trim().startsWith('{"id"'));
		expect(JSON.parse(json ?? "")).toEqual({
			id: "claude-opus-5",
			provider: "anthropic",
			model: "claude-opus-5",
		});
	});

	it("the roster row for an extension's model names its extraExtensionPaths", async () => {
		const h = harness();
		expect(await h.run(["models", "claude-code"])).toBe(EXIT_OK);
		const json = h
			.out()
			.split("\n")
			.find((line) => line.trim().startsWith('{"id"'));
		expect(JSON.parse(json ?? "")).toEqual({
			id: "opus",
			provider: "claude-code",
			model: "opus",
			extraExtensionPaths: [CLAUDE_CODE_ENTRY],
		});
	});

	it("one provider lists all its models, and says when it is not logged in", async () => {
		const h = harness();
		expect(await h.run(["models", "openai-codex"])).toBe(EXIT_OK);
		expect(h.out()).toMatch(
			/^openai-codex\s+gpt-5\.6-terra\s+200K\s+32K\s+no\s+no/m,
		);
		expect(h.out()).not.toContain("claude-opus-5 ");
		expect(h.out()).toContain(
			"Not logged in to openai-codex. Run: review-panel auth login openai-codex",
		);
	});

	it("--all lists models without a login too; --search keeps rows matching every word", async () => {
		const all = harness();
		await all.run(["models", "--all"]);
		expect(all.out()).toContain("gpt-5.6-terra");

		const searched = harness();
		await searched.run(["models", "--all", "--search", "ANTHROPIC opus"]);
		expect(searched.out()).toContain("claude-opus-5");
		expect(searched.out()).not.toContain("claude-sonnet-5");
		expect(searched.out()).not.toContain("gpt-5.6-terra");
	});

	it("--extension loads a path, resolved from the working folder, as its own group", async () => {
		const { sdk, modelCalls } = fakeSdk({ listExtensions: async () => [] });
		const h = harness({ sdk, cwd: "/work" });
		await h.run(["models", "--extension", "ext/provider.ts"]);
		expect(modelCalls).toEqual([[], ["/work/ext/provider.ts"]]);
	});

	it("--refresh passes refresh: true to the base model catalog load only", async () => {
		const seen: Array<{
			extensionPaths: readonly string[];
			refresh?: boolean;
		}> = [];
		const { sdk } = fakeSdk({
			listExtensions: async () => [],
			models: async (input) => {
				seen.push({
					extensionPaths: [...input.extensionPaths],
					...(input.refresh === undefined ? {} : { refresh: input.refresh }),
				});
				return input.extensionPaths.length === 0
					? BASE
					: { registeredProviders: [], extensionFailures: [], models: [] };
			},
		});
		const h = harness({ sdk, cwd: "/work" });
		expect(
			await h.run(["models", "--refresh", "--extension", "ext/provider.ts"]),
		).toBe(EXIT_OK);
		expect(seen).toEqual([
			{ extensionPaths: [], refresh: true },
			{ extensionPaths: ["/work/ext/provider.ts"] },
		]);
	});

	it("names an extension that failed to load, and a load that did not finish, and still lists the rest", async () => {
		const { sdk } = fakeSdk({
			listExtensions: async () => [
				...INSTALLED,
				{
					source: "../hangs",
					installedPath: "/hangs",
					filtered: false,
					entries: ["/hangs/index.ts"],
				},
				{
					source: "../broken",
					installedPath: "/broken",
					filtered: false,
					entries: ["/broken/index.ts"],
				},
			],
		});
		const models = sdk.models;
		sdk.models = async (input) => {
			if (input.extensionPaths[0] === "/hangs/index.ts") {
				return new Promise(() => {});
			}
			if (input.extensionPaths[0] === "/broken/index.ts") {
				return {
					registeredProviders: [],
					models: [],
					extensionFailures: [
						{ extension: "/broken/index.ts", message: "refuses to load" },
					],
				};
			}
			return models(input);
		};
		const h = harness({ sdk, extensionTimeoutMs: 50 });
		expect(await h.run(["models"])).toBe(EXIT_OK);
		expect(h.out()).toContain("claude-opus-5");
		expect(h.out()).toContain(
			"Extension /broken/index.ts failed to load: refuses to load",
		);
		expect(h.out()).toContain(
			"Extension ../hangs (/hangs/index.ts) did not finish loading within 0.05 s; its models are not listed",
		);
	});

	it("an unknown provider is refused without echoing a token that could be a key", async () => {
		const h = harness();
		expect(await h.run(["models", "sk-ant-abc123"])).toBe(EXIT_FAILED);
		expect(h.err()).not.toContain("sk-ant-abc123");
		expect(h.err()).toContain("review-panel auth providers");
	});

	it("says how to log in when nothing is available", async () => {
		const { sdk } = fakeSdk({
			listExtensions: async () => [],
			models: async () => ({
				registeredProviders: [],
				extensionFailures: [],
				models: [model("anthropic", "claude-opus-5", false)],
			}),
		});
		const h = harness({ sdk });
		expect(await h.run(["models"])).toBe(EXIT_OK);
		expect(h.out()).toContain(
			"No model is available with the logins in this agent folder.",
		);
		expect(h.out()).toContain("review-panel auth providers");
	});

	it("--json prints every listed row with its extension paths and the roster row", async () => {
		const h = harness();
		expect(await h.run(["models", "--json"])).toBe(EXIT_OK);
		const result = JSON.parse(h.out());
		expect(result.agentDir).toBe(OWN_FOLDER.dir);
		expect(result.models).toContainEqual({
			provider: "claude-code",
			model: "opus",
			name: "opus",
			contextWindow: 200_000,
			maxTokens: 32_000,
			thinking: true,
			images: false,
			available: true,
			extensionPaths: [CLAUDE_CODE_ENTRY],
			extensionSource: "git:github.com/earendil-works/pi-claude-code",
		});
		expect(result.rosterRow).toEqual({
			id: "claude-opus-5",
			provider: "anthropic",
			model: "claude-opus-5",
		});
		expect(result.problems).toEqual([]);
	});

	it("refuses a second positional", async () => {
		const h = harness();
		expect(await h.run(["models", "anthropic", "openai"])).toBe(EXIT_USAGE);
		expect(h.err()).toContain(
			'models takes at most one provider id; unexpected argument "openai"',
		);
	});
});

describe("extension install, list and remove", () => {
	it("install prints the entry paths for extraExtensionPaths as its last lines", async () => {
		const { sdk, installs } = fakeSdk();
		const h = harness({ sdk });
		expect(
			await h.run([
				"extension",
				"install",
				"git:github.com/earendil-works/pi-claude-code",
			]),
		).toBe(EXIT_OK);
		expect(installs).toEqual([
			{
				source: "git:github.com/earendil-works/pi-claude-code",
				agentDir: OWN_FOLDER.dir,
			},
		]);
		expect(h.err()).toContain(
			"Installing git:github.com/earendil-works/pi-claude-code...",
		);
		const lines = h.out().trimEnd().split("\n");
		expect(lines.slice(-2)).toEqual([
			"  /installed/at/extensions/a.ts",
			"  /installed/at/b.js",
		]);
		expect(h.out()).toContain(
			"Installed git:github.com/earendil-works/pi-claude-code at /installed/at",
		);
		// Installing does not give a seat the extension: the roster row does.
		expect(h.out()).toContain("extraExtensionPaths");
		expect(h.out()).not.toContain("Pi now loads");
	});

	it("in Pi's own agent folder, install says that Pi loads the package too", async () => {
		const h = harness({ agentDir: PI_FOLDER });
		expect(await h.run(["extension", "install", "npm:some-ext"])).toBe(EXIT_OK);
		expect(h.out()).toContain(
			`${PI_FOLDER.dir} is Pi's own agent folder: Pi now loads npm:some-ext in every Pi session too`,
		);
	});

	it("so does an agent folder named by PI_CODING_AGENT_DIR that is ~/.pi/agent", async () => {
		const h = harness({
			agentDir: { dir: PI_FOLDER.dir, source: "environment" },
		});
		await h.run(["extension", "install", "npm:some-ext"]);
		expect(h.out()).toContain("is Pi's own agent folder");
	});

	it("any other folder named by PI_CODING_AGENT_DIR is shared with a Pi started with that variable", async () => {
		const h = harness({ agentDir: { dir: "/custom", source: "environment" } });
		await h.run(["extension", "install", "npm:some-ext"]);
		expect(h.out()).not.toContain("is Pi's own agent folder");
		expect(h.out()).toContain(
			"A Pi started with the same PI_CODING_AGENT_DIR loads npm:some-ext too.",
		);
	});

	it("a local source is resolved from the working folder", async () => {
		const { sdk, installs } = fakeSdk();
		const h = harness({ sdk, cwd: "/work" });
		await h.run(["extension", "install", "./my-ext"]);
		expect(installs[0]?.source).toBe("/work/my-ext");
	});

	it("says so when the package holds no extension", async () => {
		const { sdk } = fakeSdk({
			installExtension: async (input) => ({
				source: input.source,
				installedPath: "/x",
				filtered: false,
				entries: [],
			}),
		});
		const h = harness({ sdk });
		expect(await h.run(["extension", "install", "npm:skills-only"])).toBe(
			EXIT_FAILED,
		);
		expect(h.err()).toContain("declares no extension");
	});

	it("list prints each source, where it is installed and its entry paths", async () => {
		const h = harness();
		expect(await h.run(["extension", "list"])).toBe(EXIT_OK);
		expect(h.out()).toBe(
			[
				`Agent folder: ${OWN_FOLDER.dir} (review-panel's own folder; no Pi login found in ~/.pi/agent)`,
				"git:github.com/earendil-works/pi-claude-code",
				`  installed at ${INSTALLED[0]?.installedPath}`,
				"  extraExtensionPaths entries:",
				`    ${CLAUDE_CODE_ENTRY}`,
				"",
			].join("\n"),
		);
	});

	it("list --json prints the installed packages", async () => {
		const h = harness();
		expect(await h.run(["extension", "list", "--json"])).toBe(EXIT_OK);
		expect(JSON.parse(h.out())).toEqual({
			agentDir: OWN_FOLDER.dir,
			extensions: INSTALLED,
		});
	});

	it("list says how to install when nothing is installed", async () => {
		const { sdk } = fakeSdk({ listExtensions: async () => [] });
		const h = harness({ sdk });
		await h.run(["extension", "list"]);
		expect(h.out()).toContain("No extension is installed in this agent folder");
	});

	it("remove takes the source exactly as list prints it, even a relative local one", async () => {
		const { sdk, removals } = fakeSdk({
			listExtensions: async () => [
				{
					source: "../ext",
					installedPath: "/home/user/.pi-review-panel/ext",
					filtered: false,
					entries: [],
				},
			],
			removeExtension: async (input) => {
				removals.push(input.source);
				return true;
			},
		});
		const h = harness({ sdk, cwd: "/work" });
		expect(await h.run(["extension", "remove", "../ext"])).toBe(EXIT_OK);
		expect(removals).toEqual(["../ext"]);
		expect(h.out()).toContain("Removed ../ext");
		expect(h.out()).toContain("extraExtensionPaths");
	});

	it("remove resolves any other local source from the working folder", async () => {
		const { sdk, removals } = fakeSdk({
			removeExtension: async (input) => {
				removals.push(input.source);
				return true;
			},
		});
		const h = harness({ sdk, cwd: "/work" });
		await h.run(["extension", "remove", "./my-ext"]);
		expect(removals).toEqual(["/work/my-ext"]);
	});

	it("remove of a source that is not installed exits 1", async () => {
		const h = harness();
		expect(await h.run(["extension", "remove", "npm:not-there"])).toBe(
			EXIT_FAILED,
		);
		expect(h.err()).toContain("review-panel extension list");
	});

	it("usage errors: no subcommand source, an unknown subcommand", async () => {
		const cases: [string[], string][] = [
			[["extension", "install"], "extension install takes one source"],
			[["extension", "remove"], "extension remove takes one source"],
			[
				["extension", "update"],
				'extension: unknown command "update"; use install, list or remove',
			],
			[["extension", "list", "x"], 'extension list: unexpected argument "x"'],
		];
		for (const [argv, text] of cases) {
			const h = harness();
			expect(await h.run(argv)).toBe(EXIT_USAGE);
			expect(h.err()).toContain(text);
		}
	});
});

describe("help", () => {
	it("lists the setup commands", async () => {
		const h = harness();
		await h.run(["--help"]);
		for (const command of [
			"auth providers",
			"models [<provider>]",
			"extension install <source>",
			"extension list",
			"extension remove <source>",
		]) {
			expect(h.out()).toContain(command);
		}
	});
});

const SECRET = "tok-SECRET-1234";
const CREDENTIAL_SOURCES = [
	`https://someone:${SECRET}@git.example.com/o/r.git`,
	`git:https://${SECRET}@git.example.com/o/r`,
	`git:git.example.com/o/r?private_token=${SECRET}`,
];

describe("credentials in an extension source are never printed (F-2, F-7)", () => {
	it("redactSecrets hides URL user info and token-looking query values", () => {
		expect(
			redactSecrets(
				`git clone https://u:${SECRET}@h/x.git?ref=main&access_token=${SECRET} /dir failed`,
			),
		).toBe(
			"git clone https://***@h/x.git?ref=main&access_token=*** /dir failed",
		);
		expect(redactSecrets(`git:https://${SECRET}@h/o/r`)).toBe(
			"git:https://***@h/o/r",
		);
		expect(redactSecrets("git:github.com/o/r")).toBe("git:github.com/o/r");
		expect(redactSecrets("npm:@scope/name@1.2.3")).toBe(
			"npm:@scope/name@1.2.3",
		);
		expect(redactSecrets("/home/user/my ext")).toBe("/home/user/my ext");
	});

	it("redactSecrets hides scheme-less git: user info, with any spacing, port or case (N-1, N2-1)", () => {
		for (const [text, shown] of [
			[`git:user:${SECRET}@git.example.com/o/r`, "git:***@git.example.com/o/r"],
			[`git:${SECRET}@git.example.com/o/r`, "git:***@git.example.com/o/r"],
			[`git: user:${SECRET}@host.com/o/r`, "git: ***@host.com/o/r"],
			[`git:\tuser:${SECRET}@host.com/o/r`, "git:\t***@host.com/o/r"],
			[`git:${SECRET}@host.com:8443/o/r`, "git:***@host.com:8443/o/r"],
			[`HTTPS://${SECRET}@host.com/o/r`, "HTTPS://***@host.com/o/r"],
			[
				`npm:foo@GIT+HTTPS://${SECRET}@host.com/x.git`,
				"npm:foo@GIT+HTTPS://***@host.com/x.git",
			],
			// An scp-style SSH source names a user, not a secret.
			["git:git@github.com:o/r", "git:git@github.com:o/r"],
		]) {
			expect(redactSecrets(text as string), text).toBe(shown);
		}
	});

	it("redactSecrets never rewrites a local path holding an @ (N2-3)", () => {
		for (const text of [
			"/Users/me/ext@v2/src/index.ts",
			"/home/u/.pnpm/pi-foo@1.2.0/node_modules/pi-foo/index.ts",
			"/agent/npm/node_modules/@scope/name/index.ts",
		]) {
			expect(redactSecrets(text)).toBe(text);
		}
	});

	it.each(CREDENTIAL_SOURCES)(
		"install refuses %s before the package manager runs (N-1)",
		async (source) => {
			const { sdk, installs } = fakeSdk();
			const h = harness({ sdk });
			expect(await h.run(["extension", "install", source])).toBe(EXIT_FAILED);
			expect(installs).toEqual([]);
			expect(h.err()).toContain("credential helper");
			expect(h.out() + h.err()).not.toContain(SECRET);
		},
	);

	it("a failed install's error is redacted", async () => {
		const { sdk } = fakeSdk({
			installExtension: async () => {
				throw new Error(
					`git clone https://someone:${SECRET}@git.example.com/o/r /agent/x failed with code 128`,
				);
			},
		});
		const h = harness({ sdk });
		expect(
			await h.run(["extension", "install", "git:git.example.com/o/r"]),
		).toBe(EXIT_FAILED);
		expect(h.err()).toContain("failed with code 128");
		expect(h.out() + h.err()).not.toContain(SECRET);
	});

	it.each(CREDENTIAL_SOURCES)(
		"list, list --json, models and remove: %s",
		async (source) => {
			const installed: InstalledExtension[] = [
				{
					source,
					installedPath: "/agent/git/git.example.com/o/r",
					filtered: false,
					entries: [CLAUDE_CODE_ENTRY],
				},
			];
			const removed: string[] = [];
			const { sdk } = fakeSdk({
				listExtensions: async () => installed,
				removeExtension: async (input) => {
					removed.push(input.source);
					input.progress(`Removing ${input.source}...`);
					return input.source === source;
				},
			});
			for (const argv of [
				["extension", "list"],
				["extension", "list", "--json"],
				["models", "claude-code"],
				["models", "--json"],
				["extension", "remove", source],
				["extension", "remove", `${source}-other`],
			]) {
				const h = harness({ sdk });
				await h.run(argv);
				expect(h.out() + h.err(), argv.join(" ")).not.toContain(SECRET);
			}
			// The package manager still gets the source it needs.
			expect(removed[0]).toBe(source);
		},
	);

	it("a problem line from a credential-bearing package is redacted", async () => {
		const source = CREDENTIAL_SOURCES[0] as string;
		const { sdk } = fakeSdk({
			listExtensions: async () => [
				{ source, installedPath: "/x", filtered: false, entries: ["/x/a.ts"] },
			],
			models: async (input) =>
				input.extensionPaths.length === 0
					? BASE
					: new Promise<ModelGroup>(() => {}),
		});
		const h = harness({ sdk, extensionTimeoutMs: 20 });
		expect(await h.run(["models"])).toBe(EXIT_OK);
		expect(h.out()).toContain("did not finish loading");
		expect(h.out()).not.toContain(SECRET);
	});
});

describe("load problems explain a missing provider (F-3, F-12, R-1, F-4, F-13)", () => {
	it("models <provider> names the failed extension instead of only saying the provider is missing", async () => {
		const { sdk } = fakeSdk({
			models: async (input) =>
				input.extensionPaths.length === 0
					? BASE
					: {
							registeredProviders: [],
							models: [],
							extensionFailures: [
								{
									extension: CLAUDE_CODE_ENTRY,
									message: "cannot find module x",
								},
							],
						},
		});
		const h = harness({ sdk });
		expect(await h.run(["models", "claude-code"])).toBe(EXIT_FAILED);
		expect(h.err()).toContain(
			`Extension ${CLAUDE_CODE_ENTRY} failed to load: cannot find module x`,
		);
	});

	it("models <provider> names an extension that did not finish loading", async () => {
		const { sdk } = fakeSdk({
			models: async (input) =>
				input.extensionPaths.length === 0
					? BASE
					: new Promise<ModelGroup>(() => {}),
		});
		const h = harness({ sdk, extensionTimeoutMs: 20 });
		expect(await h.run(["models", "claude-code"])).toBe(EXIT_FAILED);
		expect(h.err()).toContain("did not finish loading within 0.02 s");
	});

	it("a catalog that does not finish is named as the model catalog, never as an extension", async () => {
		const { sdk } = fakeSdk({
			listExtensions: async () => [],
			models: async () => new Promise<ModelGroup>(() => {}),
		});
		const h = harness({ sdk, extensionTimeoutMs: 20 });
		expect(await h.run(["models", "--all"])).toBe(EXIT_OK);
		expect(h.out()).toContain(
			"The model catalog did not finish loading within 0.02 s; the built-in models are not listed",
		);
		expect(h.out()).not.toContain("undefined");
	});
});

describe("an extension provider that is not logged in (F-10)", () => {
	it("points to the extension's own login, never to auth login", async () => {
		const { sdk } = fakeSdk({
			models: async (input) =>
				input.extensionPaths.length === 0
					? BASE
					: {
							...CLAUDE_CODE,
							models: [model("claude-code", "opus", false)],
						},
		});
		const h = harness({ sdk });
		expect(await h.run(["models", "claude-code"])).toBe(EXIT_OK);
		expect(h.out()).toContain(
			"Not logged in to claude-code. Log in the way its extension documents.",
		);
		expect(h.out()).not.toContain("auth login claude-code");
	});
});

describe("each extension entry loads on its own (R-2)", () => {
	it("the roster row names only the entry that registered the provider", async () => {
		const calls: (readonly string[])[] = [];
		const { sdk } = fakeSdk({
			listExtensions: async () => [
				{
					source: "npm:two-entries",
					installedPath: "/agent/npm/node_modules/two-entries",
					filtered: false,
					entries: ["/pkg/auth.ts", "/pkg/provider.ts"],
				},
			],
			models: async (input) => {
				calls.push(input.extensionPaths);
				if (input.extensionPaths.length === 0) {
					return BASE;
				}
				return input.extensionPaths[0] === "/pkg/provider.ts"
					? CLAUDE_CODE
					: { registeredProviders: [], extensionFailures: [], models: [] };
			},
		});
		const h = harness({ sdk });
		expect(await h.run(["models", "claude-code", "--json"])).toBe(EXIT_OK);
		expect(calls).toEqual([[], ["/pkg/auth.ts"], ["/pkg/provider.ts"]]);
		expect(JSON.parse(h.out()).rosterRow).toEqual({
			id: "opus",
			provider: "claude-code",
			model: "opus",
			extraExtensionPaths: ["/pkg/provider.ts"],
		});
	});
});

describe("local sources (R-3)", () => {
	it("expands a leading ~ and decodes a file: URL", async () => {
		const { sdk, installs } = fakeSdk();
		await harness({ sdk }).run(["extension", "install", "~/my-ext"]);
		await harness({ sdk }).run([
			"extension",
			"install",
			"file:///work/my%20ext",
		]);
		expect(installs.map((entry) => entry.source)).toEqual([
			"/home/user/my-ext",
			"/work/my ext",
		]);
	});

	it("refuses git@host:owner/repo without the git: prefix, and says how to write it", async () => {
		const { sdk, installs } = fakeSdk();
		const h = harness({ sdk });
		expect(await h.run(["extension", "install", "git@github.com:o/r"])).toBe(
			EXIT_FAILED,
		);
		// It shows the form to write, never the source itself (N4-1).
		expect(h.err()).toContain("git:git@host:owner/repo");
		expect(h.err()).not.toContain("github.com");
		expect(installs).toEqual([]);
	});
});

describe("the first Ctrl-C ends a setup command (R-4)", () => {
	it("models stops waiting on an extension that never loads", async () => {
		const { sdk } = fakeSdk({
			models: async () => new Promise<ModelGroup>(() => {}),
		});
		const h = harness({ sdk });
		const running = h.run(["models"]);
		setTimeout(() => h.controller.abort(new Error("interrupted")), 10);
		expect(await running).toBe(EXIT_FAILED);
		expect(h.err()).toContain("aborted");
	});

	it("extension install stops waiting on the package manager", async () => {
		const { sdk } = fakeSdk({
			installExtension: async () => new Promise<InstalledExtension>(() => {}),
		});
		const h = harness({ sdk });
		const running = h.run(["extension", "install", "npm:slow"]);
		setTimeout(() => h.controller.abort(new Error("interrupted")), 10);
		expect(await running).toBe(EXIT_FAILED);
		expect(h.err()).toContain("aborted");
	});
});

describe("auth providers shows a failed check on its own row (R-5)", () => {
	it("renders check failed for that provider only", async () => {
		const { sdk } = fakeSdk({
			providers: async () => [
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
					checkError: "models.json command failed",
				},
			],
		});
		const h = harness({ sdk });
		expect(await h.run(["auth", "providers"])).toBe(EXIT_OK);
		expect(h.out()).toMatch(
			/^broken\s+Broken\s+API key\s+check failed \(models\.json command failed\)$/m,
		);
		expect(h.out()).toMatch(/^anthropic\s+.*logged in \(stored credential\)$/m);
	});
});

describe("--extension is a path, never a list (R-7)", () => {
	it("keeps a comma in the path", async () => {
		const { sdk, modelCalls } = fakeSdk({ listExtensions: async () => [] });
		const h = harness({ sdk, cwd: "/work" });
		await h.run([
			"models",
			"--extension",
			"/ext/a,b.ts",
			"--extension",
			"c.ts",
		]);
		expect(modelCalls).toEqual([[], ["/ext/a,b.ts"], ["/work/c.ts"]]);
	});
});

describe("extension remove takes the source as list prints it (regression-1-1)", () => {
	const raw = `git:user:${SECRET}@git.example.com/o/r`;

	it("a redacted source that matches one installed source removes that source", async () => {
		const removed: string[] = [];
		const { sdk } = fakeSdk({
			listExtensions: async () => [
				{ source: raw, installedPath: "/x", filtered: false, entries: [] },
				{
					source: "git:github.com/o/other",
					installedPath: "/y",
					filtered: false,
					entries: [],
				},
			],
			removeExtension: async (input) => {
				removed.push(input.source);
				return true;
			},
		});
		const list = harness({ sdk });
		await list.run(["extension", "list"]);
		const printed = list
			.out()
			.split("\n")
			.find((line) => line.startsWith("git:") && line.includes("example.com"));
		expect(printed).toBe("git:***@git.example.com/o/r");
		const h = harness({ sdk });
		expect(await h.run(["extension", "remove", printed ?? ""])).toBe(EXIT_OK);
		expect(removed).toEqual([raw]);
		expect(h.out() + h.err()).not.toContain(SECRET);
	});

	it("a redacted source that matches two installed sources is refused, naming the settings file", async () => {
		const { sdk, removals } = fakeSdk({
			listExtensions: async () => [
				{ source: raw, installedPath: "/x", filtered: false, entries: [] },
				{
					source: `git:other:${SECRET}@git.example.com/o/r`,
					installedPath: "/z",
					filtered: false,
					entries: [],
				},
			],
		});
		const h = harness({ sdk });
		expect(
			await h.run(["extension", "remove", "git:***@git.example.com/o/r"]),
		).toBe(EXIT_FAILED);
		expect(removals).toEqual([]);
		expect(h.err()).toContain("settings.json");
		expect(h.out() + h.err()).not.toContain(SECRET);
	});
});

describe("an aborted install says what was recorded (N-3)", () => {
	it("says the source was not recorded, and starts no install after the abort", async () => {
		const { sdk, installs } = fakeSdk();
		const h = harness({ sdk });
		h.controller.abort(new Error("interrupted"));
		expect(await h.run(["extension", "install", "npm:late"])).toBe(EXIT_FAILED);
		expect(installs).toEqual([]);
		expect(h.err()).toContain("npm:late was not recorded");
		// Honest about the final state: the user is told where to look (N2-5).
		expect(h.err()).toContain("review-panel extension list shows");
	});
});

describe("local paths and recorded credentials in printed paths (N2-3)", () => {
	it("a local extension path with an @ prints as it is, in the table and the roster row", async () => {
		const entry = "/Users/me/ext@v2/src/index.ts";
		const { sdk } = fakeSdk({
			listExtensions: async () => [
				{
					source: "../../Users/me/ext@v2",
					installedPath: "/Users/me/ext@v2",
					filtered: false,
					entries: [entry],
				},
			],
			models: async (input) =>
				input.extensionPaths.length === 0 ? BASE : CLAUDE_CODE,
		});
		const h = harness({ sdk });
		expect(await h.run(["models", "claude-code", "--json"])).toBe(EXIT_OK);
		const result = JSON.parse(h.out());
		expect(result.rosterRow.extraExtensionPaths).toEqual([entry]);
		expect(result.problems).toEqual([]);
		const list = harness({ sdk });
		await list.run(["extension", "list"]);
		expect(list.out()).toContain(`    ${entry}`);
	});

	it("a recorded source's credential is hidden in its paths, which are said to be uncopyable", async () => {
		const raw = `git:user:${SECRET}@git.example.com/o/r`;
		const clone = `/agent/git/user:${SECRET}@git.example.com/o/r`;
		const { sdk } = fakeSdk({
			listExtensions: async () => [
				{
					source: raw,
					installedPath: clone,
					filtered: false,
					entries: [`${clone}/index.ts`],
				},
			],
			models: async (input) =>
				input.extensionPaths.length === 0 ? BASE : CLAUDE_CODE,
		});
		const list = harness({ sdk });
		await list.run(["extension", "list"]);
		expect(list.out()).toContain(
			"    /agent/git/***@git.example.com/o/r/index.ts",
		);
		expect(list.out()).toContain("cannot be copied");
		expect(list.out()).not.toContain(SECRET);
		const models = harness({ sdk });
		await models.run(["models", "claude-code"]);
		expect(models.out()).toContain("cannot be copied");
		expect(models.out()).not.toContain(SECRET);
	});
});

describe("models problem lines use the recorded source's own redaction (F-2)", () => {
	const raw = `git:user:${SECRET}@git.example.com/o/r`;
	const clone = `/agent/git/user:${SECRET}@git.example.com/o/r`;
	const entry = `${clone}/extensions/index.ts`;
	const recorded = async () => [
		{ source: raw, installedPath: clone, filtered: false, entries: [entry] },
	];

	it("an extension that fails to load", async () => {
		const { sdk } = fakeSdk({
			listExtensions: recorded,
			models: async (input) =>
				input.extensionPaths.length === 0
					? BASE
					: {
							registeredProviders: [],
							models: [],
							extensionFailures: [
								{
									extension: entry,
									message: `Cannot find module 'x' imported from ${entry}`,
								},
							],
						},
		});
		const h = harness({ sdk });
		expect(await h.run(["models"])).toBe(EXIT_OK);
		expect(h.out()).toContain("failed to load");
		expect(h.out() + h.err()).not.toContain(SECRET);
	});

	it("an extension whose load throws", async () => {
		const { sdk } = fakeSdk({
			listExtensions: recorded,
			models: async (input) => {
				if (input.extensionPaths.length === 0) {
					return BASE;
				}
				throw new Error(`load of ${entry} failed`);
			},
		});
		const h = harness({ sdk });
		expect(await h.run(["models", "--json"])).toBe(EXIT_OK);
		expect(h.out()).toContain("failed to load");
		expect(h.out() + h.err()).not.toContain(SECRET);
	});

	it("an extension that times out, and a missing provider that lists it", async () => {
		const { sdk } = fakeSdk({
			listExtensions: recorded,
			models: async (input) =>
				input.extensionPaths.length === 0
					? BASE
					: new Promise<ModelGroup>(() => {}),
		});
		const h = harness({ sdk, extensionTimeoutMs: 20 });
		expect(await h.run(["models", "claude-code"])).toBe(EXIT_FAILED);
		expect(h.err()).toContain("did not finish loading");
		expect(h.out() + h.err()).not.toContain(SECRET);
	});
});

describe("an install refusal never repeats the source (N4-1)", () => {
	const S = TOKEN;
	const CREDENTIAL =
		"The source carries a credential (a user name, password or token), so review-panel does not install it and does not repeat it here: Pi would keep the credential in settings.json and in the clone folder's name, and git would print it. Give git the token through a credential helper (git config credential.helper), use an SSH source (git:git@host:owner/repo), or put an npm token in .npmrc, then install the source without it.";
	const QUERY =
		"The source has a query string, which can carry a token and which Pi would keep in the clone folder's name, so review-panel does not install it and does not repeat it here. Pin a ref with @<ref> instead, and give git any token through a credential helper (git config credential.helper).";
	const PERCENT_HOST =
		"The source has a percent-encoded host, which can hide user info, so review-panel does not install it and does not repeat it here. Write the host plainly, as git:host/owner/repo or git:git@host:owner/repo.";
	const REF =
		"The source pins a ref that is not a plain branch, tag or commit name (letters, digits, . _ / + -), so review-panel does not install it and does not repeat it here, in case the ref holds a token. Pin a plain ref with @<ref>, such as git:host/owner/repo@release/1.0.";
	const FRAGMENT =
		"The source has a #, which Pi does not read as a ref for every host and would keep in the clone URL and the clone folder's name, so review-panel does not install it and does not repeat it here, in case it holds a token. Pin a ref with @<ref> instead, such as git:host/owner/repo@release/1.0.";
	const NPM =
		"The source is not a registry package, so review-panel does not install it and does not repeat it here, in case it holds a token. review-panel installs npm:<name> or npm:<name>@<version, range or tag> only, never a URL, git, file or alias spec. Install a private package from your registry with a token in .npmrc, or use a git: source (git:git@host:owner/repo).";
	const UNREADABLE =
		"Pi cannot read the source as git or npm: it would look for a local folder of that name and print it, so review-panel does not install it and does not repeat it here, in case it holds a token. Write a git source as git:host/owner/repo, git:git@host:owner/repo or https://host/owner/repo, and an npm package as npm:<name>.";
	const SCP =
		"The source looks like an SSH Git source without the git: prefix, which Pi would take for a local folder, so review-panel does not use it and does not repeat it here, in case it holds a token. Write it with the prefix, as git:git@host:owner/repo.";
	const FILE_URL =
		"The source is a file: URL that names no local path, so review-panel does not use it and does not repeat it here, in case it holds a token. Write the folder as a path (./ext, ~/ext or /full/path) or as file:///full/path.";

	async function refusal(source: string) {
		const { sdk, installs } = fakeSdk();
		const h = harness({ sdk });
		const code = await h.run(["extension", "install", source]);
		return { code, installs, out: h.out(), err: h.err() };
	}

	it.each([
		// http(s) user info, with or without a password.
		[`https://${S}@host.com/o/r`, CREDENTIAL],
		[`https://user:${S}@host.com/o/r`, CREDENTIAL],
		// An SSH user other than git.
		[`ssh://${S}@example.com/o/r`, CREDENTIAL],
		[`ssh://user:${S}@host.com/o/r`, CREDENTIAL],
		[`git:ssh://${S}@example.com/o/r`, CREDENTIAL],
		// Scheme-less git: user info, however spaced or ported.
		[`git:${S}@host.com/o/r`, CREDENTIAL],
		[`git:user:${S}@host.com/o/r`, CREDENTIAL],
		[`git: user:${S}@host.com/o/r`, CREDENTIAL],
		[`git:\tuser:${S}@host.com/o/r`, CREDENTIAL],
		[`git:${S}@host.com:8443/o/r`, CREDENTIAL],
		[`git:user%3A${S}@host.com/o/r`, CREDENTIAL],
		[`git:git@${S}@host.com/o/r`, CREDENTIAL],
		// ... or cased and ported so that Pi reads it as a local folder.
		[`git:${S}@localhost:8080/o/r`, UNREADABLE],
		[`git:HTTPS://${S}@host.com/o/r`, UNREADABLE],
		[`HTTPS://${S}@host.com/o/r`, UNREADABLE],
		[`git+https://${S}@host.com/o/r`, UNREADABLE],
		[`git+ssh://${S}@example.com/o/r`, UNREADABLE],
		[`git:host/o/r@${S}`, UNREADABLE],
		// A query on a git source, in its path or its ref.
		[`git:host.com/o/r?pat=${S}`, QUERY],
		[`git:host.com/o/r?private_to%6Ben=${S}`, QUERY],
		[`git:git@example.com:o/r@ref?${S}=1`, QUERY],
		// A percent-encoded host, and a ref that is not a plain name.
		[`git:${S}%40example.com/o/r`, PERCENT_HOST],
		[`git:example.com/o/r@ref:${S}@x`, REF],
		// A # in a git source, which Pi does not take as a ref (R-1).
		[`git:h.invalid/o/r#${S}$`, FRAGMENT],
		[`https://h.invalid/o/r@v1#${S}`, FRAGMENT],
		[`git:git@h.invalid:o/r#${S}`, FRAGMENT],
		[`ssh://git@h.invalid/o/r#${S}`, FRAGMENT],
		[`git:github.com/o/r#${S}`, FRAGMENT],
		// npm: URL, git+, file, alias and other specs holding a token.
		[`npm:https://${S}@example.com/x.tgz`, NPM],
		[`npm:foo@git+https://${S}@host.com/x.git`, NPM],
		[`npm:git+ssh://${S}@github.com/o/r.git`, NPM],
		[`npm:pkg@npm:other@https://${S}@x.com/a.tgz`, NPM],
		[`npm:pkg@http://x.com/a.tgz#${S}`, NPM],
		[`npm:pkg@file:../${S}`, NPM],
		[`npm:${S}@x.com/a.tgz`, NPM],
		[`npm://${S}@x.com/a.tgz`, NPM],
		[`npm:@${S}:pass@x/y`, NPM],
		// Before Pi parses it: an scp-style source without git:, a bad file: URL.
		[`${S}@host.com:o/r`, SCP],
		[`file://${S}@host.example/x`, FILE_URL],
	])("%s is refused with a fixed message", async (source, message) => {
		const result = await refusal(source);
		expect(result.code).toBe(EXIT_FAILED);
		expect(result.installs).toEqual([]);
		expect(result.out).toBe("");
		expect(result.err).toBe(`review-panel: ${message}\n`);
		expect(result.out + result.err).not.toContain(S);
	});

	async function removal(source: string) {
		const removals: string[] = [];
		const { sdk } = fakeSdk({
			removeExtension: async (input) => {
				removals.push(input.source);
				input.progress(`Removing ${input.source}...`);
				return false;
			},
		});
		const h = harness({ sdk });
		const code = await h.run(["extension", "remove", source]);
		return { code, removals, out: h.out(), err: h.err() };
	}

	// The refusals made before Pi parses a source are shared with remove (F-1,
	// F-2), and take the file: scheme in any case (R-2).
	it.each([
		[`${S}@host.com:o/r`, SCP],
		[`file://${S}@host.example/x`, FILE_URL],
		[`FILE://${S}@host.example/x`, FILE_URL],
		[`File://user:${S}@host.example/x`, FILE_URL],
		[`File:${S}`, FILE_URL],
		[`file:${S}/x`, FILE_URL],
	])(
		"install and remove refuse %s with a fixed message",
		async (source, message) => {
			const installed = await refusal(source);
			expect(installed.code).toBe(EXIT_FAILED);
			expect(installed.installs).toEqual([]);
			expect(installed.out).toBe("");
			expect(installed.err).toBe(`review-panel: ${message}\n`);
			const removed = await removal(source);
			expect(removed.code).toBe(EXIT_FAILED);
			expect(removed.removals).toEqual([]);
			expect(removed.out).toBe("");
			expect(removed.err).toBe(`review-panel: ${message}\n`);
			expect(
				installed.out + installed.err + removed.out + removed.err,
			).not.toContain(S);
		},
	);

	it("a file: URL in any case names the same folder (R-2)", async () => {
		const { sdk, installs } = fakeSdk();
		const h = harness({ sdk });
		expect(
			await h.run(["extension", "install", "FILE:///home/user/my-ext"]),
		).toBe(EXIT_OK);
		expect(installs.map((entry) => entry.source)).toEqual([
			"/home/user/my-ext",
		]);
	});

	// A source install would refuse is not repeated by remove either, unless it
	// is recorded exactly (R-3).
	it.each([
		`git:h.invalid/o/r?t=${S}`,
		`git:h.invalid/o/r#${S}`,
		`git:user:${S}@h.invalid/o/r`,
		`npm:${S}@h.invalid/a.tgz`,
		`HTTPS://${S}@h.invalid/o/r`,
	])(
		"remove repeats no part of %s, which matches nothing installed",
		async (source) => {
			const removed = await removal(source);
			expect(removed.code).toBe(EXIT_FAILED);
			expect(removed.removals).toEqual([]);
			expect(removed.out).toBe("");
			expect(removed.err).toBe(
				`review-panel: No installed extension matches the source in ${OWN_FOLDER.dir}. review-panel does not repeat it here, since install would refuse it and it may hold a token. review-panel extension list prints the installed sources; remove one by the form it prints.\n`,
			);
			expect(removed.out + removed.err).not.toContain(S);
		},
	);

	it.each(REFUSED)(
		"%s is refused with one of the fixed messages",
		async (source) => {
			const result = await refusal(source);
			expect(result.code).toBe(EXIT_FAILED);
			expect(result.installs).toEqual([]);
			expect(result.out).toBe("");
			expect([
				CREDENTIAL,
				QUERY,
				PERCENT_HOST,
				REF,
				FRAGMENT,
				NPM,
				UNREADABLE,
			]).toContain(result.err.replace(/^review-panel: /, "").trimEnd());
			expect(result.out + result.err).not.toContain(S);
		},
	);
});

describe("a recorded source's credential never shows in list, models or remove (R-4, R-5, R-6, R-7)", () => {
	const S = TOKEN;

	function recorded(source: string) {
		const removed: string[] = [];
		const { sdk } = fakeSdk({
			listExtensions: async () => [
				{
					source,
					installedPath: `/agent/git/${source.replace(/^[a-z]+:(\/\/)?/i, "")}`,
					filtered: false,
					entries: [`/agent/git/${source.length}/extensions/index.ts`],
				},
			],
			removeExtension: async (input) => {
				removed.push(input.source);
				input.progress(`Removing ${input.source}...`);
				return input.source === source;
			},
			// Each extension package hangs, so models names it as not loaded.
			models: async (input) =>
				input.extensionPaths.length === 0
					? BASE
					: new Promise<ModelGroup>(() => {}),
		});
		return { sdk, removed };
	}

	// Every recorded source that is not a local path, as list prints it:
	// user info hidden, and everything after the first ? and after the first #
	// of the source string, whichever field Pi's parser put it in.
	const RECORDED: [string, string][] = [
		// R-4, R-5: a query, user info, another SSH user, a fragment.
		[`git:h.invalid/o/r?t=${S}`, "git:h.invalid/o/r?***"],
		[`git:user:${S}@h.invalid/o/r`, "git:***@h.invalid/o/r"],
		[`ssh://${S}@h.invalid/o/r`, "ssh://***@h.invalid/o/r"],
		[`git:h.invalid/o/r#${S}`, "git:h.invalid/o/r#***"],
		[`https://h.invalid/o/r@v1#${S}`, "https://h.invalid/o/r@v1#***"],
		// R-6: a query or fragment after an @ref, which Pi puts in the ref.
		[`git:h.invalid/o/r@v1?t=${S}`, "git:h.invalid/o/r@v1?***"],
		[`git:h.invalid/o/q@v1#${S}`, "git:h.invalid/o/q@v1#***"],
		[`git:git@h.invalid:o/r@v1?t=${S}`, "git:git@h.invalid:o/r@v1?***"],
		[`git:git@h.invalid:o/r#${S}`, "git:git@h.invalid:o/r#***"],
		[`ssh://git@h.invalid/o/r@v1?t=${S}`, "ssh://git@h.invalid/o/r@v1?***"],
		[`https://h.invalid/o/r@v1?x=1#${S}`, "https://h.invalid/o/r@v1?***"],
		[`https://h.invalid/o/r@v1#a?t=${S}`, "https://h.invalid/o/r@v1#***"],
		// R-7: an npm URL spec with a query or a fragment.
		[
			`npm:pkg@https://h.invalid/x.tgz#${S}`,
			"npm:pkg@https://h.invalid/x.tgz#***",
		],
		[
			`npm:pkg@https://h.invalid/x.tgz?t=${S}`,
			"npm:pkg@https://h.invalid/x.tgz?***",
		],
	];

	it.each(RECORDED)(
		"list, list --json and models show %s as %s",
		async (source, printed) => {
			const { sdk } = recorded(source);
			for (const argv of [
				["extension", "list"],
				["extension", "list", "--json"],
				["models"],
			]) {
				const h = harness({ sdk, extensionTimeoutMs: 20 });
				expect(await h.run(argv)).toBe(EXIT_OK);
				expect(h.out(), argv.join(" ")).toContain(printed);
				expect(h.out() + h.err(), argv.join(" ")).not.toContain(S);
			}
		},
	);

	// Remove by the printed form or the exact source shows the printed form,
	// in Pi's progress line and the answer.
	describe.each(RECORDED)("remove of the recorded %s", (source, printed) => {
		it.each([
			["the printed form", printed],
			["the exact source", source],
		])("by %s shows only the printed form", async (_how, argument) => {
			const { sdk, removed } = recorded(source);
			const h = harness({ sdk });
			expect(await h.run(["extension", "remove", argument])).toBe(EXIT_OK);
			expect(removed).toEqual([source]);
			expect(h.err()).toBe(`Removing ${printed}...\n`);
			expect(h.out()).toContain(`Removed ${printed} from ${OWN_FOLDER.dir}.`);
			expect(h.out() + h.err()).not.toContain(S);
		});
	});

	it("remove of a recorded source with another SSH user does not name the user (R-4)", async () => {
		const source = "ssh://deploy@h.invalid/o/r";
		const { sdk, removed } = recorded(source);
		const h = harness({ sdk });
		expect(await h.run(["extension", "remove", source])).toBe(EXIT_OK);
		expect(removed).toEqual([source]);
		expect(h.out() + h.err()).not.toContain("deploy");
	});

	it.each([
		"/Users/me/ext#1@v2/src",
		"/home/u/.pnpm/pi-foo@1.2.0/node_modules/pi-foo",
		"../ext?draft#2",
	])("a local source %s prints unchanged", async (source) => {
		const { sdk } = recorded(source);
		const h = harness({ sdk });
		expect(await h.run(["extension", "list", "--json"])).toBe(EXIT_OK);
		expect(JSON.parse(h.out()).extensions[0].source).toBe(source);
	});
});
