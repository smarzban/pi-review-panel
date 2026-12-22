import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	createSubmissionChannel,
	type SubmissionChannel,
	type ToolResult,
} from "./channel-file.js";
import { DEFAULT_SEAT_PROFILE, type SeatProfile } from "./channel-profile.js";
import {
	createSubmitGroupsTool,
	type SubmitGroupsTool,
} from "./grouping-channel.js";
import type { Finding } from "./schema.js";
import { validateFindings } from "./schema.js";
import { EVIDENCE_MAX, TITLE_MAX, textLimitErrors } from "./text-limits.js";
import {
	createSubmitVerificationTool,
	type SubmitVerificationTool,
} from "./verification-channel.js";
import type { VerificationResult } from "./verification-schema.js";

type SubmitFindingsArguments = {
	findings: unknown;
};

type GitDiffArguments = {
	base: string;
	path?: string;
	nameOnly?: boolean;
};

type ToolCallEvent = {
	toolName: string;
	input: Record<string, unknown>;
};

type ToolCallDecision = {
	block: true;
	reason: string;
};

type ConfinementGuard = (event: ToolCallEvent) => ToolCallDecision | undefined;

type GitDiffTool = {
	name: "git_diff";
	label: string;
	description: string;
	parameters: {
		type: "object";
		required: ["base"];
		properties: {
			base: { type: "string"; description: string };
			path: { type: "string"; description: string };
			nameOnly: { type: "boolean"; description: string };
		};
	};
	execute: (
		toolCallId: string,
		params: GitDiffArguments,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		context: unknown,
	) => Promise<ToolResult>;
};

type SubmitFindingsTool = {
	name: "submit_findings";
	label: string;
	description: string;
	parameters: {
		type: "object";
		required: ["findings"];
		properties: {
			findings: {
				type: "array";
				items: Record<string, never>;
			};
		};
	};
	execute: (
		toolCallId: string,
		params: SubmitFindingsArguments,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		context: unknown,
	) => Promise<ToolResult>;
};

/**
 * The pi and TypeBox packages are peer-only and not resolvable in this package's
 * development install. These local declarations mirror defineTool and the
 * TypeBox Object/Array/Unknown output needed by this extension.
 */
function defineTool<T extends GitDiffTool | SubmitFindingsTool>(tool: T): T {
	return tool;
}

const MAX_DIFF_BYTES = 50 * 1024;
const MAX_DIFF_LINES = 2_000;
const CONFINEMENT_REFUSAL = "path outside worktree";
const GUARDED_TOOLS = new Set(["read", "grep", "find", "ls", "git_diff"]);
const READ_CANDIDATE_TOOLS = new Set(["read", "grep", "find", "ls"]);
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The platform, path rules and filesystem the guard resolves against. Pi reads
 * `process.platform` at call time and uses the platform's `node:path`; tests
 * inject `win32` rules to model a Windows host on any CI runner.
 */
export type GuardHost = {
	platform: NodeJS.Platform;
	path: typeof path.win32;
	homedir: () => string;
	existsSync: (value: string) => boolean;
	lstatSync?: (value: string) => { isSymbolicLink?: () => boolean };
	readlinkSync?: (value: string) => string;
	realpathSync: (value: string) => string;
};

const NODE_HOST: GuardHost = {
	get platform() {
		return process.platform;
	},
	path,
	homedir,
	existsSync,
	lstatSync: (value) => lstatSync(value),
	readlinkSync: (value) => readlinkSync(value),
	realpathSync: (value) => realpathSync.native(value),
};

/**
 * Mirrors Pi's normalizeWindowsShellPath (pi-coding-agent 1.11.0,
 * dist/utils/paths.js lines 88-96): a Git Bash / MSYS `/c/...`, WSL
 * `/mnt/c/...` or Cygwin `/cygdrive/c/...` drive path becomes `C:\...`.
 * A path not starting with one `/`, or holding any backslash, is left alone.
 */
function normalizeWindowsShellPath(filePath: string): string {
	if (
		!filePath.startsWith("/") ||
		filePath.startsWith("//") ||
		filePath.includes("\\")
	) {
		return filePath;
	}
	const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) {
		return filePath;
	}
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1]?.toUpperCase()}:\\${suffix ?? ""}`;
}

/**
 * Mirrors Pi's normalizePath (pi-coding-agent 1.11.0, dist/utils/paths.js
 * lines 98-115) in its order: the Windows shell-path rewrite on win32 only,
 * then `~` expansion, then `file://` decode.
 */
function normalizePathLikePi(input: string, host: GuardHost): string {
	let normalized = input;
	if (host.platform === "win32") {
		normalized = normalizeWindowsShellPath(normalized);
	}
	if (normalized === "~") {
		return host.homedir();
	}
	if (
		normalized.startsWith("~/") ||
		(host.platform === "win32" && normalized.startsWith("~\\"))
	) {
		return host.path.join(host.homedir(), normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) {
		return fileURLToPath(normalized, { windows: host.platform === "win32" });
	}
	return normalized;
}

/**
 * Mirrors Pi's resolveToCwd (dist/core/tools/path-utils.js lines 20-22), which
 * is resolvePath (dist/utils/paths.js lines 117-121): the tool path and the
 * session cwd (the worktree) are both normalized before resolution.
 */
function resolvePathLikePi(
	input: string,
	worktree: string,
	host: GuardHost,
): string {
	const normalized = normalizePathLikePi(input, host);
	return host.path.isAbsolute(normalized)
		? host.path.resolve(normalized)
		: host.path.resolve(normalizePathLikePi(worktree, host), normalized);
}

/** Mirrors Pi's `variants` (pi-coding-agent 1.11.0, dist/core/tools/path-utils.js). */
function spellingVariants(filePath: string): string[] {
	const decomposed = filePath.normalize("NFD");
	return [
		filePath,
		filePath.replace(/ (AM|PM)\./gi, "\u202f$1."),
		decomposed,
		filePath.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
}

/** Mirrors Pi's `forms`: as-written variants first, then Unicode-space-folded variants. */
function spellingForms(filePath: string): string[] {
	return [
		...spellingVariants(filePath),
		...spellingVariants(filePath.replace(UNICODE_SPACES, " ")),
	];
}

/** Mirrors Pi's `urlForms`: varies each decoded pathname segment of a `file://` URL. */
function fileUrlForms(href: string): string[] {
	let url: URL;
	let names: string[][];
	try {
		url = new URL(href);
		names = url.pathname
			.split("/")
			.map((name) => spellingForms(decodeURIComponent(name)));
	} catch {
		return [];
	}
	const changed = new Set<string>();
	const count = names[0]?.length ?? 0;
	for (let form = 1; form < count; form++) {
		if (names.every((name) => name[form] === name[0])) {
			continue;
		}
		const varied = new URL(url);
		varied.pathname = names
			.map((name) => encodeURIComponent(name[form] ?? "").replace(/%3A/gi, ":"))
			.join("/");
		changed.add(varied.href);
	}
	return [...changed];
}

function isAbsenceError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "ENOENT"
	);
}

function isWalkableLstatError(error: unknown, segment: string): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) {
		return false;
	}
	if (error.code === "ENOENT" || error.code === "ENOTDIR") {
		return true;
	}
	// Only treat ENAMETOOLONG as a non-path/missing entry (such as a long
	// slash-free grep pattern) when the single segment exceeds NAME_MAX (255
	// bytes). A PATH_MAX overflow on a short segment fails closed.
	return error.code === "ENAMETOOLONG" && utf8ByteLength(segment) > 255;
}

function entryPresent(absolutePath: string, host: GuardHost): boolean {
	if (host.lstatSync === undefined) {
		return host.existsSync(absolutePath);
	}
	try {
		host.lstatSync(absolutePath);
		return true;
	} catch (error) {
		return !isAbsenceError(error);
	}
}

/**
 * Mirrors Pi's `readCandidates` + `findExisting` / `resolveReadPath`
 * (pi-coding-agent 1.11.0, dist/core/tools/path-utils.js), used by `read`,
 * `grep`, `find` and `ls`. Only the given spelling is varied (including a
 * `file://` URL's decoded path segments), never the worktree or home prefix,
 * with as-written variants tried before Unicode-space-folded ones. The first
 * candidate that names a local entry by `lstat` (or fails for a reason other
 * than ENOENT) wins, falling back to the path as written.
 */
function resolveReadPathCandidates(
	input: string,
	worktree: string,
	host: GuardHost,
): string[] {
	const spellings = input.startsWith("file://")
		? [input, ...fileUrlForms(input)]
		: spellingForms(input);
	const candidates: string[] = [];
	const seen = new Set<string>();
	for (const spelling of spellings) {
		const absolutePath = resolvePathLikePi(spelling, worktree, host);
		if (!seen.has(absolutePath)) {
			seen.add(absolutePath);
			candidates.push(absolutePath);
		}
	}
	const found = candidates.find((candidate) => entryPresent(candidate, host));
	return [found ?? (candidates[0] as string)];
}

const MAX_SYMLINK_HOPS = 40;

function splitPathSegments(
	value: string,
	host: GuardHost,
): { root: string; segments: string[] } {
	const root = host.path.parse(value).root;
	const rest = value.slice(root.length);
	const sep = host.path.sep === "\\" ? /[\\/]+/ : /\/+/;
	return {
		root,
		segments: rest.split(sep).filter((part) => part !== ""),
	};
}

function canonicalPath(value: string, host: GuardHost): string {
	const resolved = host.path.resolve(value);
	// Delegate existing paths straight to the OS kernel so deep symlinks
	// (PATH_MAX) and non-UTF-8 link targets never diverge from kernel lookup.
	if (host.existsSync(resolved)) {
		return host.realpathSync(resolved);
	}
	if (host.lstatSync === undefined || host.readlinkSync === undefined) {
		let ancestor = resolved;
		while (!host.existsSync(ancestor)) {
			const parent = host.path.dirname(ancestor);
			if (parent === ancestor) {
				break;
			}
			ancestor = parent;
		}
		return host.path.resolve(
			host.realpathSync(ancestor),
			host.path.relative(ancestor, resolved),
		);
	}

	// Walk segment by segment like POSIX namei so intermediate symlinks inside
	// a symlink target are followed before any trailing `..` is applied.
	const initial = splitPathSegments(resolved, host);
	let current = initial.root;
	let lastExisting = current;
	const remaining = [...initial.segments];
	let hops = 0;
	let seenMissing = false;

	while (remaining.length > 0) {
		const segment = remaining.shift() as string;
		if (segment === "" || segment === ".") {
			continue;
		}
		if (segment === "..") {
			if (seenMissing) {
				throw new Error("parent traversal through missing path");
			}
			current = host.path.dirname(current);
			lastExisting = current;
			continue;
		}
		const next = host.path.join(current, segment);
		if (seenMissing) {
			current = next;
			continue;
		}
		let stat: { isSymbolicLink?: () => boolean } | undefined;
		try {
			stat = host.lstatSync(next);
		} catch (error) {
			if (!isWalkableLstatError(error, segment)) {
				throw error;
			}
			seenMissing = true;
			current = next;
			continue;
		}
		if (stat.isSymbolicLink?.() === true) {
			hops += 1;
			if (hops > MAX_SYMLINK_HOPS) {
				throw new Error("too many symlink hops");
			}
			const target = host.readlinkSync(next);
			if (target.includes("\uFFFD")) {
				throw new Error("unrepresentable symlink target");
			}
			const parsedTarget = splitPathSegments(target, host);
			if (parsedTarget.root !== "") {
				current =
					host.path.sep === "\\" &&
					(parsedTarget.root === "\\" || parsedTarget.root === "/")
						? host.path.parse(current).root
						: parsedTarget.root;
				lastExisting = current;
			}
			remaining.unshift(...parsedTarget.segments);
			continue;
		}
		current = next;
		lastExisting = current;
	}

	if (!seenMissing) {
		return host.realpathSync(current);
	}
	return host.path.resolve(
		host.realpathSync(lastExisting),
		host.path.relative(lastExisting, current),
	);
}

function isContainedBy(
	parent: string,
	candidate: string,
	host: GuardHost,
): boolean {
	const relative = host.path.relative(parent, candidate);
	return (
		relative === "" ||
		(relative !== ".." &&
			relative.startsWith(`..${host.path.sep}`) === false &&
			host.path.isAbsolute(relative) === false)
	);
}

/** Returns a class-only veto for allowlisted calls whose path escapes worktree. */
export function createConfinementGuard({
	worktree,
	host = NODE_HOST,
}: {
	worktree: string;
	host?: GuardHost;
}): ConfinementGuard {
	return (event) => {
		if (GUARDED_TOOLS.has(event.toolName) === false) {
			return undefined;
		}
		const argumentsToInspect = Object.values(event.input).filter(
			(value): value is string => typeof value === "string",
		);

		try {
			// Pi reads relative to the worktree as it normalizes it, so confine to that.
			const canonicalWorktree = canonicalPath(
				normalizePathLikePi(worktree, host),
				host,
			);
			for (const candidate of argumentsToInspect) {
				const pathCandidates = READ_CANDIDATE_TOOLS.has(event.toolName)
					? resolveReadPathCandidates(candidate, worktree, host)
					: [resolvePathLikePi(candidate, worktree, host)];
				for (const pathCandidate of pathCandidates) {
					if (
						isContainedBy(
							canonicalWorktree,
							canonicalPath(pathCandidate, host),
							host,
						) === false
					) {
						return { block: true, reason: CONFINEMENT_REFUSAL };
					}
				}
			}
			return undefined;
		} catch {
			// A resolution failure is unsafe to allow, and must not terminate the run.
		}

		return { block: true, reason: CONFINEMENT_REFUSAL };
	};
}

function utf8ByteLength(value: string): number {
	return new TextEncoder().encode(value).byteLength;
}

function isOptionShaped(value: string): boolean {
	return value.startsWith("-");
}

function verifyBaseRevision(base: string, worktree: string): void {
	try {
		execFileSync(
			"git",
			["rev-parse", "--verify", "--quiet", `${base}^{commit}`],
			{
				cwd: worktree,
				encoding: "utf8",
				stdio: ["ignore", "ignore", "ignore"],
			},
		);
	} catch {
		throw new Error("git diff failed: unknown base ref");
	}
}

function capturedDiffOutput(error: unknown): string | undefined {
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "ENOBUFS" &&
		"stdout" in error &&
		typeof error.stdout === "string"
	) {
		return error.stdout;
	}
	return undefined;
}

function truncateDiff(output: string): string {
	let bytes = 0;
	let lines = 0;
	let limit: "50 KB" | "2,000 lines" | undefined;

	for (const character of output) {
		const characterBytes = utf8ByteLength(character);
		if (bytes + characterBytes > MAX_DIFF_BYTES) {
			limit = "50 KB";
			break;
		}
		if (character === "\n" && lines + 1 > MAX_DIFF_LINES) {
			limit = "2,000 lines";
			break;
		}
		bytes += characterBytes;
		if (character === "\n") {
			lines += 1;
		}
	}

	if (limit === undefined) {
		return output;
	}

	const marker = ` [TRUNCATED: ${limit} limit reached]`;
	const markerBytes = utf8ByteLength(marker);
	let prefix = "";
	bytes = 0;
	lines = 0;

	for (const character of output) {
		const characterBytes = utf8ByteLength(character);
		if (bytes + characterBytes + markerBytes > MAX_DIFF_BYTES) {
			break;
		}
		if (character === "\n" && lines + 1 > MAX_DIFF_LINES) {
			break;
		}
		prefix += character;
		bytes += characterBytes;
		if (character === "\n") {
			lines += 1;
		}
	}

	return `${prefix}${marker}`;
}

function validationErrorMessage(
	errors: Array<{
		row: number;
		field: string;
		message: string;
	}>,
): string {
	return errors
		.map(({ row, field, message }) => `row ${row}: ${field} ${message}`)
		.join("\n");
}

export function createGitDiffTool({
	worktree,
}: {
	worktree: string;
}): GitDiffTool {
	return defineTool({
		name: "git_diff",
		label: "Git diff",
		description:
			"Show the diff from a base ref to HEAD (base...HEAD). Optionally restrict to one path, or list changed file names only.",
		parameters: {
			type: "object",
			required: ["base"],
			properties: {
				base: { type: "string", description: "Base git ref" },
				path: { type: "string", description: "Restrict the diff to this path" },
				nameOnly: {
					type: "boolean",
					description: "List changed file names only",
				},
			},
		},
		async execute(
			_toolCallId,
			{ base, path: restrictedPath, nameOnly },
			_signal,
			_onUpdate,
			_context,
		) {
			if (isOptionShaped(base)) {
				throw new Error("git diff failed: invalid base ref");
			}
			verifyBaseRevision(base, worktree);

			const args = ["diff", "--no-ext-diff", "--no-textconv"];
			if (nameOnly) {
				args.push("--name-only");
			}
			args.push(`${base}...HEAD`, "--");
			if (restrictedPath) {
				args.push(restrictedPath);
			}

			try {
				const output = execFileSync("git", args, {
					cwd: worktree,
					encoding: "utf8",
					maxBuffer: MAX_DIFF_BYTES + 1024,
					stdio: ["ignore", "pipe", "pipe"],
				});
				return {
					content: [
						{ type: "text", text: truncateDiff(output || "(empty diff)") },
					],
				};
			} catch (error) {
				const capturedOutput = capturedDiffOutput(error);
				if (capturedOutput !== undefined) {
					return {
						content: [{ type: "text", text: truncateDiff(capturedOutput) }],
					};
				}
				throw new Error("git diff failed: unknown base ref");
			}
		},
	});
}

export function createSubmitFindingsTool({
	channel = createSubmissionChannel<Finding[]>(),
}: {
	channel?: SubmissionChannel<Finding[]>;
}): { tool: SubmitFindingsTool; channel: SubmissionChannel<Finding[]> } {
	const tool = defineTool({
		name: "submit_findings",
		label: "Submit findings",
		description: `Submit the complete findings array after reviewing. Each finding has file, line, severity (high, medium or low), title (the problem, at most ${TITLE_MAX} characters) and evidence (what goes wrong first, at most ${EVIDENCE_MAX} characters). This can be called once.`,
		parameters: {
			type: "object",
			required: ["findings"],
			properties: {
				findings: { type: "array", items: {} },
			},
		},
		async execute(_toolCallId, { findings }, _signal, _onUpdate, _context) {
			const validation = validateFindings(findings);
			if (!validation.ok) {
				throw new Error(validationErrorMessage(validation.errors));
			}
			const tooLong = textLimitErrors(validation.findings, "findings");
			if (tooLong.length > 0) {
				throw new Error(tooLong.join("; "));
			}

			channel.submit(validation.findings);

			const count = validation.findings.length;
			return {
				content: [
					{
						type: "text",
						text: `Submitted ${count} finding${count === 1 ? "." : "s."}`,
					},
				],
			};
		},
	});
	return { tool, channel };
}

export type SeatTool =
	| GitDiffTool
	| SubmitFindingsTool
	| SubmitVerificationTool
	| SubmitGroupsTool;

export type SeatToolset = {
	tools: SeatTool[];
	channel:
		| SubmissionChannel<Finding[]>
		| SubmissionChannel<VerificationResult>
		| SubmissionChannel<string[][]>;
};

/**
 * Builds one seat-local read-only toolset. Expected ids and cycle are caller
 * authority, passed directly into the closure rather than materialized in an
 * artifact or environment variable.
 */
export function createSeatTools({
	worktree,
	profile = DEFAULT_SEAT_PROFILE,
	expectedIds = [],
	cycle,
	undoableIds = [],
}: {
	worktree: string;
	profile?: SeatProfile;
	expectedIds?: readonly string[];
	cycle?: number;
	undoableIds?: readonly string[];
}): SeatToolset {
	const readOnly = createGitDiffTool({ worktree });
	if (profile.kind === "verification") {
		if (cycle === undefined) {
			throw new Error("verification seats require a positive cycle");
		}
		const { tool, channel } = createSubmitVerificationTool({
			expectedIds,
			cycle,
			undoableIds,
		});
		return { tools: [readOnly, tool], channel };
	}
	if (profile.kind === "grouping") {
		const { tool, channel } = createSubmitGroupsTool({ expectedIds });
		return { tools: [readOnly, tool], channel };
	}
	const { tool, channel } = createSubmitFindingsTool({});
	return { tools: [readOnly, tool], channel };
}
