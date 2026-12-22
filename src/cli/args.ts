/**
 * Turns argv into one command. Action flags map one-to-one onto the actions'
 * argument names (kebab-case here, camelCase in a `call` object) and are
 * handed to the same `parse*Arguments` validation a `call` object gets. There are no
 * `--provider` or `--model` flags: seats come only from the owner config.
 */

import { AUDIT_REMOVED } from "../actions/call.js";
import { AGENT_IDS, type AgentId, isAgentId } from "./skill.js";

export class UsageError extends Error {}

/**
 * A command-line token as an error message may show it. A key typed in the
 * wrong place must not reach the terminal's scrollback or a captured log, so
 * only tokens shaped like a command, option or provider id are shown: lowercase
 * letters and hyphens, no digits, no long runs.
 */
export function shown(token: string): string {
	const words = token.replace(/^-{1,2}/, "").split("-");
	const plain =
		/^-{0,2}[a-z][a-z-]*$/.test(token) &&
		token.length <= 40 &&
		words.every((word) => word.length <= 16);
	return plain ? `"${token}"` : NOT_SHOWN;
}

const NOT_SHOWN = "(not shown, in case it is a key)";

/**
 * Removes from an error message every argument name that is not shaped like
 * one of the actions' (camelCase letters, no digits, no long runs), in case it
 * is a key passed in a `call` object by mistake.
 */
export function withoutKeyLikeNames(
	text: string,
	names: readonly string[],
): string {
	let result = text;
	for (const name of names) {
		const words = name.split(/(?=[A-Z])/);
		const plain =
			/^[a-z][A-Za-z]*$/.test(name) &&
			name.length <= 40 &&
			words.every((word) => word.length <= 16);
		if (!plain && name !== "") {
			result = result
				.replaceAll(`"${name}"`, NOT_SHOWN)
				.replaceAll(name, NOT_SHOWN);
		}
	}
	return result;
}

export const ACTIONS = [
	"diagnose",
	"review",
	"verify",
	"resume",
	"comment",
	"suggest",
] as const;

export type ActionName = (typeof ACTIONS)[number];

/** Where `--dismissed` (comment, verify) comes from; read by the runner, not here. */
export type DismissedSource =
	| { from: "stdin" }
	| { from: "file"; path: string }
	| { from: "text"; text: string };

export type Command =
	| { kind: "help"; topic?: string }
	| { kind: "version" }
	| {
			kind: "action";
			action: ActionName;
			/** The tool's argument record, without `action` and `repository`. */
			args: Record<string, unknown>;
			dismissed?: DismissedSource;
			repo?: string;
			json: boolean;
	  }
	| { kind: "call"; json: boolean; repo?: string; payload: string }
	| { kind: "auth-login"; provider: string; apiKey: boolean }
	| { kind: "auth-logout"; provider: string }
	| { kind: "auth-status"; repo?: string; json: boolean }
	| { kind: "auth-providers"; json: boolean }
	| {
			kind: "models";
			provider?: string;
			search?: string;
			all: boolean;
			refresh: boolean;
			extensions: string[];
			json: boolean;
	  }
	| { kind: "extension-install"; source: string }
	| { kind: "extension-list"; json: boolean }
	| { kind: "extension-remove"; source: string }
	| {
			kind: "skill-install";
			agents?: AgentId[];
			dryRun: boolean;
			force: boolean;
	  }
	| { kind: "skill-uninstall"; agents?: AgentId[]; dryRun: boolean };

type FlagKind = "string" | "list" | "boolean";

type FlagSpec = { key: string; kind: FlagKind };

const STRING = (key: string): FlagSpec => ({ key, kind: "string" });
const LIST = (key: string): FlagSpec => ({ key, kind: "list" });
const BOOLEAN = (key: string): FlagSpec => ({ key, kind: "boolean" });

/** Flags every action takes besides its own. */
const COMMON: Record<string, FlagSpec> = {
	repo: STRING("repo"),
	json: BOOLEAN("json"),
};

/**
 * Review and verify post their round to the open PR by default:
 * `--no-pr-comment` sets `prComment: false`, `--pr` names the PR, and
 * `--owner-approved` is the approval an `ownerApproved` owner config asks for.
 */
const ROUND_FLAGS: Record<string, FlagSpec> = {
	"no-pr-comment": BOOLEAN("prComment"),
	pr: STRING("pr"),
	"owner-approved": BOOLEAN("ownerApproved"),
};

/** Each action's flags, named after the argument they set. */
const ACTION_FLAGS: Record<ActionName, Record<string, FlagSpec>> = {
	diagnose: {},
	suggest: {
		base: STRING("base"),
		head: STRING("head"),
	},
	review: {
		base: STRING("base"),
		head: STRING("head"),
		seats: LIST("seats"),
		lenses: LIST("lenses"),
		"scoping-note": STRING("scopingNote"),
		...ROUND_FLAGS,
	},
	verify: {
		"prior-run-id": STRING("priorRunId"),
		head: STRING("head"),
		"kept-finding-ids": LIST("keptFindingIds"),
		seats: LIST("seats"),
		"scoping-note": STRING("scopingNote"),
		dismissed: STRING("dismissed"),
		"low-advisory": LIST("lowAdvisory"),
		"close-out": BOOLEAN("closeOut"),
		recheck: LIST("recheck"),
		...ROUND_FLAGS,
	},
	resume: {
		"prior-run-id": STRING("priorRunId"),
	},
	comment: {
		"prior-run-id": STRING("priorRunId"),
		"owner-approved": BOOLEAN("ownerApproved"),
		pr: STRING("pr"),
		dismissed: STRING("dismissed"),
		"low-advisory": LIST("lowAdvisory"),
		"verify-run-id": STRING("verifyRunId"),
		head: STRING("head"),
	},
};

type RawFlags = {
	values: Map<string, string | string[] | true>;
	positionals: string[];
	help: boolean;
};

/** Splits argv into `--flag value`, `--flag=value` and positionals. */
function readFlags(
	argv: readonly string[],
	specs: Record<string, FlagSpec>,
	command: string,
): RawFlags {
	const values = new Map<string, string | string[] | true>();
	const positionals: string[] = [];
	let help = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] as string;
		if (arg === "--help" || arg === "-h") {
			help = true;
			continue;
		}
		if (arg === "--") {
			positionals.push(...argv.slice(index + 1));
			break;
		}
		if (!arg.startsWith("--")) {
			if (arg.startsWith("-") && arg !== "-") {
				throw new UsageError(`${command}: unknown option ${shown(arg)}`);
			}
			positionals.push(arg);
			continue;
		}
		const eq = arg.indexOf("=");
		const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
		const spec = specs[name];
		if (spec === undefined) {
			throw new UsageError(`${command}: unknown option ${shown(`--${name}`)}`);
		}
		if (spec.kind === "boolean") {
			if (eq !== -1) {
				throw new UsageError(`${command}: --${name} takes no value`);
			}
			values.set(name, true);
			continue;
		}
		let value: string | undefined;
		if (eq !== -1) {
			value = arg.slice(eq + 1);
		} else {
			value = argv[index + 1];
			if (value === undefined) {
				throw new UsageError(`${command}: --${name} needs a value`);
			}
			index++;
		}
		if (spec.kind === "list") {
			const previous = values.get(name);
			const list = Array.isArray(previous) ? previous : [];
			values.set(name, [...list, value]);
		} else {
			if (values.has(name)) {
				throw new UsageError(`${command}: --${name} was given more than once`);
			}
			values.set(name, value);
		}
	}
	return { values, positionals, help };
}

/** `--seats a,b --seats c` is `["a", "b", "c"]`; `--kept-finding-ids ""` is `[]`. */
function splitList(values: string[]): string[] {
	return values
		.flatMap((value) => value.split(","))
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
}

function parseAction(action: ActionName, argv: readonly string[]): Command {
	const specs = { ...COMMON, ...ACTION_FLAGS[action] };
	const flags = readFlags(argv, specs, action);
	if (flags.help) {
		return { kind: "help", topic: action };
	}
	if (flags.positionals.length > 0) {
		throw new UsageError(
			`${action}: unexpected argument ${shown(flags.positionals[0] as string)}`,
		);
	}
	const args: Record<string, unknown> = {};
	let dismissed: DismissedSource | undefined;
	for (const [name, value] of flags.values) {
		if (name === "repo" || name === "json") {
			continue;
		}
		const spec = specs[name] as FlagSpec;
		if (name === "dismissed") {
			const text = value as string;
			dismissed =
				text === "-"
					? { from: "stdin" }
					: text.startsWith("@")
						? { from: "file", path: text.slice(1) }
						: { from: "text", text };
			continue;
		}
		if (name === "no-pr-comment") {
			args.prComment = false;
			continue;
		}
		if (name === "pr") {
			const text = value as string;
			args.pr = /^\d+$/.test(text) ? Number(text) : text;
			continue;
		}
		args[spec.key] =
			spec.kind === "list" ? splitList(value as string[]) : value;
	}
	const repo = flags.values.get("repo");
	return {
		kind: "action",
		action,
		args,
		...(dismissed === undefined ? {} : { dismissed }),
		...(typeof repo === "string" ? { repo } : {}),
		json: flags.values.get("json") === true,
	};
}

function parseCall(argv: readonly string[]): Command {
	const flags = readFlags(argv, COMMON, "call");
	if (flags.help) {
		return { kind: "help", topic: "call" };
	}
	if (flags.positionals.length !== 1) {
		throw new UsageError(
			"call takes exactly one argument: the JSON argument object, or - to read it from stdin",
		);
	}
	const repo = flags.values.get("repo");
	return {
		kind: "call",
		payload: flags.positionals[0] as string,
		...(typeof repo === "string" ? { repo } : {}),
		json: flags.values.get("json") === true,
	};
}

function parseAuth(argv: readonly string[]): Command {
	const [sub, ...rest] = argv;
	if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
		return { kind: "help", topic: "auth" };
	}
	if (sub === "login") {
		const flags = readFlags(
			rest,
			{ "api-key": BOOLEAN("apiKey") },
			"auth login",
		);
		if (flags.help) {
			return { kind: "help", topic: "auth" };
		}
		if (flags.positionals.length !== 1) {
			throw new UsageError(
				"auth login takes one provider id, for example: review-panel auth login anthropic",
			);
		}
		return {
			kind: "auth-login",
			provider: flags.positionals[0] as string,
			apiKey: flags.values.get("api-key") === true,
		};
	}
	if (sub === "logout") {
		const flags = readFlags(rest, {}, "auth logout");
		if (flags.help) {
			return { kind: "help", topic: "auth" };
		}
		if (flags.positionals.length !== 1) {
			throw new UsageError("auth logout takes one provider id");
		}
		return { kind: "auth-logout", provider: flags.positionals[0] as string };
	}
	if (sub === "status") {
		const flags = readFlags(rest, COMMON, "auth status");
		if (flags.help) {
			return { kind: "help", topic: "auth" };
		}
		if (flags.positionals.length > 0) {
			throw new UsageError(
				`auth status: unexpected argument ${shown(flags.positionals[0] as string)}`,
			);
		}
		const repo = flags.values.get("repo");
		return {
			kind: "auth-status",
			...(typeof repo === "string" ? { repo } : {}),
			json: flags.values.get("json") === true,
		};
	}
	if (sub === "providers") {
		const flags = readFlags(rest, { json: BOOLEAN("json") }, "auth providers");
		if (flags.help) {
			return { kind: "help", topic: "auth" };
		}
		if (flags.positionals.length > 0) {
			throw new UsageError(
				`auth providers: unexpected argument ${shown(flags.positionals[0] as string)}`,
			);
		}
		return {
			kind: "auth-providers",
			json: flags.values.get("json") === true,
		};
	}
	throw new UsageError(
		`auth: unknown command ${shown(sub)}; use login, logout, status or providers`,
	);
}

function parseModels(argv: readonly string[]): Command {
	const flags = readFlags(
		argv,
		{
			search: STRING("search"),
			all: BOOLEAN("all"),
			refresh: BOOLEAN("refresh"),
			extension: LIST("extension"),
			json: BOOLEAN("json"),
		},
		"models",
	);
	if (flags.help) {
		return { kind: "help", topic: "models" };
	}
	if (flags.positionals.length > 1) {
		throw new UsageError(
			`models takes at most one provider id; unexpected argument ${shown(flags.positionals[1] as string)}`,
		);
	}
	const provider = flags.positionals[0];
	const search = flags.values.get("search");
	const extensions = flags.values.get("extension");
	return {
		kind: "models",
		...(provider === undefined ? {} : { provider }),
		...(typeof search === "string" ? { search } : {}),
		all: flags.values.get("all") === true,
		refresh: flags.values.get("refresh") === true,
		extensions: Array.isArray(extensions) ? extensions : [],
		json: flags.values.get("json") === true,
	};
}

function parseExtension(argv: readonly string[]): Command {
	const [sub, ...rest] = argv;
	if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
		return { kind: "help", topic: "extension" };
	}
	if (sub === "list") {
		const flags = readFlags(rest, { json: BOOLEAN("json") }, "extension list");
		if (flags.help) {
			return { kind: "help", topic: "extension" };
		}
		if (flags.positionals.length > 0) {
			throw new UsageError(
				`extension list: unexpected argument ${shown(flags.positionals[0] as string)}`,
			);
		}
		return { kind: "extension-list", json: flags.values.get("json") === true };
	}
	if (sub === "install" || sub === "remove") {
		const command = `extension ${sub}`;
		const flags = readFlags(rest, {}, command);
		if (flags.help) {
			return { kind: "help", topic: "extension" };
		}
		if (flags.positionals.length !== 1) {
			throw new UsageError(
				`${command} takes one source, for example: review-panel ${command} git:github.com/earendil-works/pi-claude-code`,
			);
		}
		const source = flags.positionals[0] as string;
		return sub === "install"
			? { kind: "extension-install", source }
			: { kind: "extension-remove", source };
	}
	throw new UsageError(
		`extension: unknown command ${shown(sub)}; use install, list or remove`,
	);
}

function parseSkill(argv: readonly string[]): Command {
	const [sub, ...rest] = argv;
	if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
		return { kind: "help", topic: "skill" };
	}
	if (sub !== "install" && sub !== "uninstall") {
		throw new UsageError(
			`skill: unknown command ${shown(sub)}; use install or uninstall`,
		);
	}
	const command = `skill ${sub}`;
	const flags = readFlags(
		rest,
		{
			agent: LIST("agent"),
			"dry-run": BOOLEAN("dryRun"),
			...(sub === "install" ? { force: BOOLEAN("force") } : {}),
		},
		command,
	);
	if (flags.help) {
		return { kind: "help", topic: "skill" };
	}
	if (flags.positionals.length > 0) {
		throw new UsageError(
			`${command}: unexpected argument ${shown(flags.positionals[0] as string)}`,
		);
	}
	const listed = flags.values.get("agent");
	let agents: AgentId[] | undefined;
	if (Array.isArray(listed)) {
		agents = [];
		for (const name of splitList(listed)) {
			if (!isAgentId(name)) {
				throw new UsageError(
					`${command}: unknown agent ${shown(name)}; use ${AGENT_IDS.slice(0, -1).join(", ")} or ${AGENT_IDS.at(-1)}`,
				);
			}
			if (!agents.includes(name)) {
				agents.push(name);
			}
		}
		if (agents.length === 0) {
			throw new UsageError(`${command}: --agent needs at least one agent`);
		}
	}
	if (flags.values.get("force") === true && agents === undefined) {
		throw new UsageError(
			`${command}: --force needs --agent, so it replaces only the agents you name`,
		);
	}
	const dryRun = flags.values.get("dry-run") === true;
	const optional = agents === undefined ? {} : { agents };
	return sub === "install"
		? {
				kind: "skill-install",
				...optional,
				dryRun,
				force: flags.values.get("force") === true,
			}
		: { kind: "skill-uninstall", ...optional, dryRun };
}

export function parseCommand(argv: readonly string[]): Command {
	const [first, ...rest] = argv;
	if (
		first === undefined ||
		first === "--help" ||
		first === "-h" ||
		first === "help"
	) {
		return {
			kind: "help",
			...(rest[0] === undefined ? {} : { topic: rest[0] }),
		};
	}
	if (first === "--version" || first === "-v" || first === "version") {
		return { kind: "version" };
	}
	if (first === "audit") {
		throw new UsageError(AUDIT_REMOVED);
	}
	if ((ACTIONS as readonly string[]).includes(first)) {
		return parseAction(first as ActionName, rest);
	}
	if (first === "call") {
		return parseCall(rest);
	}
	if (first === "auth") {
		return parseAuth(rest);
	}
	if (first === "skill") {
		return parseSkill(rest);
	}
	if (first === "models") {
		return parseModels(rest);
	}
	if (first === "extension") {
		return parseExtension(rest);
	}
	throw new UsageError(`unknown command ${shown(first)}`);
}

export const HELP = `review-panel: run the multi-model review panel from a terminal.

Usage: review-panel <command> [options]

Actions:
  diagnose                     Check the owner config, every seat's model and login, and the record key
  suggest                      Suggest lenses for base...head, each with its reason; runs no seat: --base <ref> --head <ref>
  review                       Review base...head: --base <ref> --head <ref> [--seats a,b] [--lenses x,y] [--scoping-note <text>]
                               [--no-pr-comment] [--pr <n>] [--owner-approved]
  verify                       Check fixes: --prior-run-id <review, or its latest verify> --head <ref> [--kept-finding-ids F-1,G-2]
                               [--seats a,b] [--scoping-note <text>] [--low-advisory F-3,F-4] [--recheck tests,security]
                               [--dismissed <json> | --dismissed @<file> | --dismissed -] [--close-out]
                               [--no-pr-comment] [--pr <n>] [--owner-approved]
  resume                       Run the unfinished seats of an interrupted run again: --prior-run-id <run>
  comment                      Post or update the manual close-out PR card, once nothing is open or when the owner stops the rounds: --prior-run-id <run> --owner-approved
                               [--pr <n>] [--verify-run-id <run>] [--head <ref>] [--low-advisory F-3,F-4]
                               [--dismissed <json> | --dismissed @<file> | --dismissed -]
  call '<json>'                Run one action from its argument object, e.g. '{"action":"diagnose"}' (- reads it from stdin)

Logins (stored in the agent folder in use; see diagnose):
  auth login <provider>        Sign in with the provider's account (OAuth, including subscriptions)
  auth login <provider> --api-key
                               Save an API key, read from stdin or a hidden prompt (never from the command line)
  auth logout <provider>       Remove the stored credential
  auth status                  Show login status for each provider in the owner config's roster
  auth providers [--json]      List every provider, how it logs in (account, API key) and whether it is logged in

Models and extensions (for the roster rows in the owner config):
  models [<provider>] [--search <text>] [--all] [--refresh] [--extension <path>] [--json]
                               List the models the logins give (one provider: all its models; --all: every
                               model), with the exact provider and model ids and a ready-to-copy roster row.
                               Refreshes configured built-in providers from pi.dev (4 h cache; --refresh
                               revalidates now; PI_OFFLINE=1 disables). Installed extensions and each
                               --extension file load on their own, as a seat's do
  extension install <source>   Install a Pi extension package (git:host/owner/repo, npm:name or a local
                               folder) into the agent folder with the Pi SDK's package manager, and print the
                               entry paths for a roster row's extraExtensionPaths. In ~/.pi/agent, Pi loads it too
  extension list [--json]      List the installed packages and their entry paths
  extension remove <source>    Remove an installed package (the source as extension list prints it)

The skill (links skills/review-panel into each coding agent's skills folder):
  skill install [--agent claude,codex,grok,pi,antigravity] [--dry-run] [--force]
                               Link it into every agent whose home folder exists (~/.claude, ~/.codex, ~/.grok,
                               ~/.pi/agent, ~/.gemini/config, or CLAUDE_CONFIG_DIR, CODEX_HOME, GROK_HOME,
                               PI_CODING_AGENT_DIR);
                               --agent also creates a missing agent's skills folder; --force (only with
                               --agent) replaces a review-panel entry that is not this package's link in the
                               agents named. Windows gets a stamped copy.
  skill uninstall [--agent ...] [--dry-run]
                               Remove only this package's own link or copy

Options for actions, call and auth status:
  --repo <path>                The repository (default: the Git top-level of the current folder)
  --json                       Print the result object as JSON

Other:
  --help, -h                   Show this help (also: review-panel <command> --help)
  --version, -v                Show the CLI version

Seats come only from the owner config (~/.pi-review-panel/config.json, or PI_REVIEW_PANEL_CONFIG).
Review and verify post each round to the open PR whose head is the run's head, as a new comment, through gh;
--no-pr-comment turns that off for one run. Each verify chains from the one before and checks only what is
still open. The close-out card posts only when asked: verify --close-out (when nothing is left open) or
comment. A post that cannot be made ends the report with one line saying why, and never changes the exit code.
The report goes to stdout, progress to stderr. Exit codes: 0 the command completed (whatever the
report says), 1 refused or failed, 2 usage error. No exit code reports findings.`;
