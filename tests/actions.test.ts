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
import { describe, expect, it } from "vitest";

import {
	type ActionDependencies,
	type ActionResult,
	type CommentInput,
	commentAction,
	diagnoseAction,
	ownerRecordKey,
	ownerRecordKeyCheck,
	parseSuggestArguments,
	resumeAction,
	reviewAction,
	suggestAction,
	verifyAction,
} from "../src/actions/actions.js";
import { loadConfig } from "../src/config/load.js";
import { diagnoseReadiness } from "../src/config/readiness.js";
import type { Config } from "../src/config/schema.js";
import { resumeRun } from "../src/run/resume.js";
import type { RunReviewResult } from "../src/run/run-review.js";
import type { PlannedSeat } from "../src/run/types.js";
import type { PostCloseoutInput } from "../src/tool/closeout-post.js";
import {
	interruptedReviewRecord,
	plannedSeats,
} from "./fixtures/interrupted-run.js";
import { createPanelCaller } from "./fixtures/panel-call.js";
import {
	signReviewRecord,
	signVerifyRecord,
	TEST_RECORD_KEY,
} from "./fixtures/record-key.js";
import { createSdkSeatFake } from "./fixtures/sdk-seat-fake.js";

/**
 * That each action runs from plain inputs (no Pi host, no argument parser, no
 * repository resolution), and that it refuses a bad input itself, the same way
 * whether it is called directly or from an argument object.
 */

const ACTION_MODULES = [
	"src/actions/actions.ts",
	"src/actions/call.ts",
	"src/actions/repository.ts",
];
const BANNED = /^(typebox|@earendil-works)(\/|$)/;

/**
 * Specifiers a module loads when it is imported: static `import`/`export …
 * from`, side-effect `import "…"`, and `require("…")` (including `import x =
 * require("…")`). A dynamic `import(x)` is not one: it runs only when called.
 */
function loadedSpecifiers(source: string): string[] {
	const staticPattern =
		/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gm;
	const requirePattern = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
	return [
		...[...source.matchAll(staticPattern)].map(
			(match) => (match[1] ?? match[2]) as string,
		),
		...[...source.matchAll(requirePattern)].map((match) => match[1] as string),
	];
}

/** Every source file the modules reach through relative imports. */
function importGraph(entries: string[]): Map<string, string> {
	const graph = new Map<string, string>();
	const pending = entries.map((entry) => path.resolve(entry));
	while (pending.length > 0) {
		const file = pending.pop() as string;
		if (graph.has(file)) {
			continue;
		}
		const source = readFileSync(file, "utf8");
		graph.set(file, source);
		for (const specifier of loadedSpecifiers(source)) {
			if (specifier.startsWith(".")) {
				const target = path
					.resolve(path.dirname(file), specifier)
					.replace(/\.js$/, ".ts");
				expect(existsSync(target), `${file} imports ${specifier}`).toBe(true);
				pending.push(target);
			}
		}
	}
	return graph;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function withRepository(test: (repo: string) => Promise<void>): Promise<void> {
	const root = mkdtempSync(path.join(tmpdir(), "actions-"));
	const repo = path.join(root, "repo");
	mkdirSync(repo);
	git(repo, ["init", "-b", "main", "--quiet"]);
	git(repo, ["config", "user.email", "actions@example.test"]);
	git(repo, ["config", "user.name", "Actions Test"]);
	writeFileSync(path.join(repo, "base.txt"), "base\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-m", "base", "--quiet"]);
	writeFileSync(path.join(repo, "head.txt"), "head\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "-m", "head", "--quiet"]);
	return test(realpathSync(repo)).finally(() => {
		rmSync(root, { recursive: true, force: true });
	});
}

const config: Config = {
	roster: [
		{ id: "terra", provider: "openai-codex", model: "gpt-5.6-terra" },
		{ id: "claude", provider: "anthropic", model: "claude-opus-5" },
	],
	defaults: { seats: ["terra", "claude"] },
};

const HOME = "/tmp/actions-home";

function deps(overrides: ActionDependencies = {}): ActionDependencies {
	return {
		env: {},
		home: HOME,
		diagnose: async () => ({ ready: true, rows: [] }),
		loadConfig: () => config,
		recordKey: () => TEST_RECORD_KEY,
		checkRecordKey: () => undefined,
		runGh: noOpenPr,
		...overrides,
	};
}

/** A gh that finds no open PR at the head, so review and verify post nothing. */
function noOpenPr(args: readonly string[]): string {
	if (args[0] === "api" && args[1] === "user") {
		return "saeed";
	}
	if (args[0] === "repo") {
		return "smarzban/demo";
	}
	return "[]";
}

const NO_PR = "PR comment: not posted (no open PR has this head)";

function textOf(result: ActionResult): string {
	expect(result.content).toHaveLength(1);
	expect(result.content[0]?.type).toBe("text");
	return result.content[0]?.text ?? "";
}

function voted(repo: string, runId: string, seats: PlannedSeat[]) {
	return {
		recordPath: path.join(repo, ".review-panel", "runs", runId),
		outcomes: seats.map((seat) => ({
			seat,
			outcome: { kind: "voted" as const, findings: [] },
		})),
	};
}

/** A complete review record, as `comment` reads it. */
function writeReviewRecord(
	repo: string,
	runId: string,
	findings: Array<{ id: string; severity: "high" | "medium" | "low" }>,
): void {
	const recordPath = path.join(repo, ".review-panel", "runs", runId);
	mkdirSync(recordPath, { recursive: true });
	const seat = {
		rosterId: "terra",
		lens: "holistic",
		provider: "openai-codex",
		model: "gpt-5.6-terra",
	};
	writeFileSync(
		path.join(recordPath, "panel.json"),
		JSON.stringify({ runId, baseRef: "main", seats: [seat] }),
	);
	writeFileSync(
		path.join(recordPath, "meta.json"),
		JSON.stringify({
			runId,
			baseRef: "main",
			baseOid: execFileSync("git", ["rev-parse", "HEAD~1"], {
				cwd: repo,
				encoding: "utf8",
			}).trim(),
			headOid: execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: repo,
				encoding: "utf8",
			}).trim(),
		}),
	);
	writeFileSync(
		path.join(recordPath, "findings.json"),
		JSON.stringify(
			findings.map((row) => ({
				id: row.id,
				seat: { provider: seat.provider, model: seat.model, lens: seat.lens },
				finding: {
					file: "src/a.ts",
					line: 1,
					severity: row.severity,
					title: `${row.id} title`,
					evidence: "evidence",
				},
			})),
		),
	);
	writeFileSync(
		path.join(recordPath, "execution.json"),
		JSON.stringify({ cancelled: false, lostCoverage: [], outcomes: [] }),
	);
	writeFileSync(path.join(recordPath, "COMPLETE"), "");
	signReviewRecord(recordPath);
}

/** A `postComment` seam that records each body it was asked to post. */
function poster() {
	const bodies: string[] = [];
	return {
		bodies,
		postComment: (input: PostCloseoutInput) => {
			bodies.push(input.body);
			return {
				action: "created" as const,
				commentId: 1,
				pr: 7,
				url: "https://example.test/pull/7#issuecomment-1",
			};
		},
	};
}

describe("the actions without Pi", () => {
	it("reach no typebox or Pi package through any import that loads with the module", () => {
		const graph = importGraph(ACTION_MODULES);
		const files = [...graph.keys()].map((file) =>
			path.relative(process.cwd(), file),
		);
		expect(files).toContain("src/run/run-review.ts");
		const offenders = [...graph.entries()].flatMap(([file, source]) => {
			const relative = path.relative(process.cwd(), file);
			return [
				...loadedSpecifiers(source)
					.filter((specifier) => BANNED.test(specifier))
					.map((specifier) => `${relative}: ${specifier}`),
				// createRequire can load any package by a computed name.
				...(/\bcreateRequire\b/.test(source)
					? [`${relative}: createRequire`]
					: []),
			];
		});
		expect(offenders).toEqual([]);
	});

	it("diagnose reports ready", async () => {
		await withRepository(async (repo) => {
			const result = await diagnoseAction({ repoDir: repo }, { deps: deps() });
			expect(textOf(result)).toBe(
				[
					"# Review panel readiness",
					"- Status: ready",
					"- All configured prerequisites are available.",
				].join("\n"),
			);
		});
	});

	it("diagnose reports needs setup when the record key has a problem", async () => {
		await withRepository(async (repo) => {
			const result = await diagnoseAction(
				{ repoDir: repo },
				{
					deps: deps({
						checkRecordKey: () => ({
							cause: "record key is missing",
							fix: "Run a review to create it.",
						}),
					}),
				},
			);
			expect(textOf(result)).toBe(
				[
					"# Review panel readiness",
					"- Status: needs setup",
					"## Required remediation",
					`- record key ${HOME}/.pi-review-panel/record-key: record key is missing. Run a review to create it.`,
				].join("\n"),
			);
		});
	});

	it("diagnose stays ready on a record-key warning and shows it after the report", async () => {
		await withRepository(async (repo) => {
			const result = await diagnoseAction(
				{ repoDir: repo },
				{
					deps: deps({
						checkRecordKey: () => ({
							cause: "record key folder is group-writable",
							fix: "Run chmod g-w on it.",
							warning: true,
						}),
					}),
				},
			);
			expect(textOf(result)).toBe(
				[
					"# Review panel readiness",
					"- Status: ready",
					"- All configured prerequisites are available.",
					"## Warnings",
					"- record key folder is group-writable. Run chmod g-w on it.",
				].join("\n"),
			);
		});
	});

	it("diagnose cuts a long record-key warning to 1,500 characters and stays ready", async () => {
		await withRepository(async (repo) => {
			const cause = "x".repeat(2_000);
			const result = await diagnoseAction(
				{ repoDir: repo },
				{
					deps: deps({
						checkRecordKey: () => ({ cause, fix: "Fix it.", warning: true }),
					}),
				},
			);
			const text = textOf(result);
			expect(text).toContain("- Status: ready");
			const line = text.split("\n").at(-1) ?? "";
			expect(line).toBe(`- ${"x".repeat(1_500)}…`);
		});
	});

	it("review hands the run no earlier record: an unsigned folder under runs/ cannot annotate a report", async () => {
		await withRepository(async (repo) => {
			const planted = path.join(repo, ".review-panel", "runs", "planted");
			mkdirSync(planted, { recursive: true });
			writeFileSync(path.join(planted, "COMPLETE"), "");
			writeFileSync(
				path.join(planted, "discard-ledger.json"),
				JSON.stringify([
					{ id: "F-1", file: "a.ts", line: 1, reason: "owner accepted this" },
				]),
			);
			let seen: Record<string, unknown> = {};
			await reviewAction(
				{ repoDir: repo, base: "main~1", head: "main" },
				{
					deps: deps({
						runReview: async (runConfig) => {
							seen = runConfig as unknown as Record<string, unknown>;
							return voted(
								repo,
								"r-1",
								runConfig.seats,
							) as unknown as RunReviewResult;
						},
					}),
				},
			);
			expect(Object.keys(seen)).not.toContain("priorRecordPaths");
		});
	});

	it("review runs from plain inputs", async () => {
		await withRepository(async (repo) => {
			const result = await reviewAction(
				{ repoDir: repo, base: "main~1", head: "main" },
				{
					deps: deps({
						runReview: async (runConfig) =>
							voted(repo, "r-1", runConfig.seats) as unknown as RunReviewResult,
					}),
				},
			);
			expect(textOf(result)).toBe(
				[
					"# Review panel",
					"2/2 voted · 0 findings",
					"Seats: holistic (terra, claude)",
					`Record: \`${path.join(repo, ".review-panel", "runs", "r-1")}\``,
					"",
					"None submitted.",
					"",
					NO_PR,
				].join("\n"),
			);
		});
	});

	it("review lists a failed seat under Seats and under Lost", async () => {
		await withRepository(async (repo) => {
			const result = await reviewAction(
				{ repoDir: repo, base: "main~1", head: "main", lenses: ["tests"] },
				{
					deps: deps({
						runReview: async (runConfig) =>
							({
								recordPath: path.join(repo, ".review-panel", "runs", "r-2"),
								outcomes: runConfig.seats.map((seat) =>
									seat.rosterId === "claude" && seat.lens === "holistic"
										? {
												seat,
												outcome: {
													kind: "failed" as const,
													class: "provider-error" as const,
													reason: "quota",
												},
											}
										: {
												seat,
												outcome: { kind: "voted" as const, findings: [] },
											},
								),
							}) as unknown as RunReviewResult,
					}),
				},
			);
			expect(textOf(result)).toBe(
				[
					"# Review panel",
					"3/4 voted · 0 findings",
					"Seats: holistic (terra, claude), tests (terra, claude)",
					"Lost: claude/holistic (provider-error)",
					"- claude/holistic: quota",
					`Record: \`${path.join(repo, ".review-panel", "runs", "r-2")}\``,
					"",
					"None submitted.",
					"",
					NO_PR,
				].join("\n"),
			);
		});
	});

	it("verify runs from plain inputs", async () => {
		await withRepository(async (repo) => {
			writeReviewRecord(repo, "run-1", [{ id: "F-1", severity: "high" }]);
			const result = await verifyAction(
				{
					repoDir: repo,
					priorRunId: "run-1",
					head: "HEAD",
					keptFindingIds: ["F-1"],
				},
				{
					deps: deps({
						runVerify: async () => ({
							recordPath: path.join(repo, ".review-panel", "runs", "v-1"),
							priorRunId: "run-1",
							priorHeadOid: "a".repeat(40),
							headOid: "b".repeat(40),
							kept: [],
							outcomes: [],
						}),
					}),
				},
			);
			expect(textOf(result)).toBe(
				[
					"# Review panel verify",
					"0/0 voted · no kept ids · no regressions",
					"Seats: fix-verification (terra)",
					`Record: \`${path.join(repo, ".review-panel", "runs", "v-1")}\``,
					"",
					NO_PR,
				].join("\n"),
			);
		});
	});

	it("verify runs the owner's defaults.verifySeats when the caller names no seats", async () => {
		await withRepository(async (repo) => {
			writeReviewRecord(repo, "run-1", [{ id: "F-1", severity: "high" }]);
			let runSeats: string[] | undefined = ["unset"];
			let runVerifySeats: string[] | undefined;
			const result = await verifyAction(
				{
					repoDir: repo,
					priorRunId: "run-1",
					head: "HEAD",
					keptFindingIds: ["F-1"],
				},
				{
					deps: deps({
						loadConfig: () => ({
							...config,
							defaults: { ...config.defaults, verifySeats: ["claude"] },
						}),
						runVerify: async (input) => {
							runSeats = input.seats;
							runVerifySeats = input.config.defaults.verifySeats;
							return {
								recordPath: path.join(repo, ".review-panel", "runs", "v-2"),
								priorRunId: "run-1",
								priorHeadOid: "a".repeat(40),
								headOid: "b".repeat(40),
								kept: [],
								outcomes: [],
							};
						},
					}),
				},
			);
			expect(runSeats).toBeUndefined();
			expect(runVerifySeats).toEqual(["claude"]);
			expect(textOf(result)).toContain("Seats: fix-verification (claude)");
		});
	});

	it("resume runs from plain inputs", async () => {
		await withRepository(async (repo) => {
			const seats = plannedSeats(["correctness", "security"]);
			const runId = await interruptedReviewRecord(repo, seats);
			const fake = createSdkSeatFake();
			const result = await resumeAction(
				{ repoDir: repo, priorRunId: runId },
				{
					deps: deps({
						loadConfig: () => ({
							roster: seats.map((seat) => ({
								id: seat.rosterId,
								provider: seat.provider,
								model: seat.model,
							})),
							defaults: { seats: ["seat-0"] },
						}),
						resumeRun: (run, options) =>
							resumeRun(run, {
								...(options as NonNullable<typeof options>),
								sessionFactory: fake.factory,
							}),
					}),
				},
			);
			const lines = textOf(result).split("\n");
			expect(lines[0]).toBe(
				`Resumed ${runId}: ran 1 of 2 planned seats again (seat-1/security); kept 1 as recorded.`,
			);
			expect(lines[2]).toBe("# Review panel");
			expect(lines[3]).toMatch(/^2\/2 voted · /);
			expect(lines[4]).toBe("Seats: correctness (seat-0), security (seat-1)");
			expect(textOf(result)).not.toContain("merge decision");
		});
	});

	it("comment runs from plain inputs", async () => {
		await withRepository(async (repo) => {
			// A review with no findings and no verify has no card (T510).
			writeReviewRecord(repo, "review-1", [{ id: "F-1", severity: "low" }]);
			const { bodies, postComment } = poster();
			const result = await commentAction(
				{
					repoDir: repo,
					ownerApproved: true,
					priorRunId: "review-1",
					dismissed: [],
					lowAdvisory: [],
					pr: 7,
				},
				{ deps: deps({ postComment }) },
			);
			expect(bodies).toHaveLength(1);
			expect(textOf(result)).toBe(
				[
					"Posted comment on PR #7 (created)",
					"https://example.test/pull/7#issuecomment-1",
					"",
					bodies[0],
				].join("\n"),
			);
		});
	});
});

describe("comment refuses without the owner's approval, whoever builds its input", () => {
	for (const [label, approval] of [
		["false", { ownerApproved: false }],
		["omitted", {}],
	] as const) {
		it(`ownerApproved ${label}`, async () => {
			await withRepository(async (repo) => {
				writeReviewRecord(repo, "review-1", []);
				const { bodies, postComment } = poster();
				const input = {
					repoDir: repo,
					priorRunId: "review-1",
					dismissed: [],
					lowAdvisory: [],
					...approval,
				} as unknown as CommentInput & { repoDir: string };
				await expect(
					commentAction(input, { deps: deps({ postComment }) }),
				).rejects.toThrow(
					/^comment refused: ownerApproved must be true: pass it once nothing is open, or when the owner stops the rounds with ids open; when the owner config asks for approval first, only after the owner's yes$/,
				);
				expect(bodies).toEqual([]);
			});
		});
	}
});

type Case = {
	action: "review" | "verify" | "resume" | "comment";
	args: Record<string, unknown>;
	message: string;
};

const ACTIONS = {
	review: reviewAction,
	verify: verifyAction,
	resume: resumeAction,
	comment: commentAction,
} as const;

const verifyArgs = {
	priorRunId: "run-1",
	head: "HEAD",
	keptFindingIds: ["F-1"],
};
const commentArgs = { ownerApproved: true, priorRunId: "review-1" };

/** Bad inputs a caller that skips `parse*` might send, and the refusal. */
const CASES: Case[] = [
	{
		action: "review",
		args: { base: "", head: "HEAD" },
		message: "base must be a non-empty string",
	},
	{
		action: "review",
		args: { base: "HEAD~1", head: "" },
		message: "head must be a non-empty string",
	},
	{
		action: "review",
		args: { base: "HEAD~1", head: "HEAD", seats: [] },
		message: "seats must be a non-empty array of non-empty strings",
	},
	{
		action: "review",
		args: { base: "HEAD~1", head: "HEAD", lenses: [""] },
		message: "lenses must contain only non-empty strings",
	},
	{
		action: "review",
		args: { base: "HEAD~1", head: "HEAD", scopingNote: " " },
		message: "scopingNote must be a non-empty string",
	},
	{
		action: "verify",
		args: { ...verifyArgs, priorRunId: "" },
		message: "priorRunId must be a non-empty string",
	},
	{
		action: "verify",
		args: { ...verifyArgs, head: "" },
		message: "head must be a non-empty string",
	},
	{
		action: "verify",
		// Omitted is allowed (a chained verify checks every open id); a value
		// that is not a list is not.
		args: { ...verifyArgs, keptFindingIds: 7 },
		message: "keptFindingIds must be an array of non-empty strings",
	},
	{
		action: "verify",
		args: { ...verifyArgs, keptFindingIds: [""] },
		message: "keptFindingIds[0] must be a non-empty string",
	},
	{
		action: "verify",
		args: { ...verifyArgs, seats: [] },
		message: "seats must be a non-empty array of non-empty strings",
	},
	{
		action: "verify",
		args: { ...verifyArgs, scopingNote: "" },
		message: "scopingNote must be a non-empty string",
	},
	{
		action: "resume",
		args: { priorRunId: "" },
		message: "priorRunId must be a non-empty string",
	},
	{
		action: "comment",
		args: { ...commentArgs, priorRunId: "" },
		message: "priorRunId must be a non-empty string",
	},
	{
		action: "comment",
		args: { ...commentArgs, dismissed: [{ id: "", reason: "r" }] },
		message: "dismissed[0].id must be a non-empty string",
	},
	{
		action: "comment",
		args: { ...commentArgs, lowAdvisory: [3] },
		message: "lowAdvisory[0] must be a finding id",
	},
	{
		action: "comment",
		args: { ...commentArgs, verifyRunId: "" },
		message:
			"comment refused: F-1 was never verified: verify it, or dismiss it with a reason",
	},
];

describe("each action refuses a bad input itself, as an argument object is refused", () => {
	function refusingDeps(): ActionDependencies {
		const never = () => {
			throw new Error("must not run");
		};
		return deps({
			runReview: never,
			runVerify: never,
			resumeRun: never,
			postComment: never,
		});
	}

	for (const { action, args, message } of CASES) {
		it(`${action} ${JSON.stringify(args)}`, async () => {
			await withRepository(async (repo) => {
				writeReviewRecord(repo, "review-1", [{ id: "F-1", severity: "high" }]);
				const defined = Object.fromEntries(
					Object.entries(args).filter(([, value]) => value !== undefined),
				);
				const caller = createPanelCaller(refusingDeps());
				await expect(
					caller.execute(
						"call-1",
						{ action, repository: repo, ...defined },
						undefined,
						undefined,
						{},
					),
				).rejects.toThrow(message);
				const run = ACTIONS[action] as (
					input: unknown,
					context: { deps: ActionDependencies },
				) => Promise<ActionResult>;
				const direct = run(
					{ repoDir: repo, ...args },
					{ deps: refusingDeps() },
				);
				await expect(direct).rejects.toThrow(message);
				await direct.catch((error: Error) =>
					expect(error.message).toBe(message),
				);
			});
		});
	}

	it("comment drops an empty head the way an argument object does", async () => {
		await withRepository(async (repo) => {
			// A review with no findings and no verify has no card (T510).
			writeReviewRecord(repo, "review-1", [{ id: "F-1", severity: "low" }]);
			const viaCall = poster();
			await createPanelCaller(
				deps({ postComment: viaCall.postComment }),
			).execute(
				"call-1",
				{ action: "comment", repository: repo, ...commentArgs, head: "" },
				undefined,
				undefined,
				{},
			);
			const direct = poster();
			await commentAction(
				{
					repoDir: repo,
					ownerApproved: true,
					priorRunId: "review-1",
					dismissed: [],
					lowAdvisory: [],
					head: "",
				},
				{ deps: deps({ postComment: direct.postComment }) },
			);
			expect(direct.bodies).toEqual(viaCall.bodies);
		});
	});
});

describe("each action resolves its own repository", () => {
	type Call = (repoDir: string, d: ActionDependencies) => Promise<ActionResult>;
	const calls: Array<[string, Call]> = [
		["diagnose", (repoDir, d) => diagnoseAction({ repoDir }, { deps: d })],
		[
			"review",
			(repoDir, d) =>
				reviewAction({ repoDir, base: "main~1", head: "main" }, { deps: d }),
		],
		[
			"verify",
			(repoDir, d) =>
				verifyAction(
					{ repoDir, priorRunId: "r-1", head: "main", keptFindingIds: [] },
					{ deps: d },
				),
		],
		[
			"resume",
			(repoDir, d) => resumeAction({ repoDir, priorRunId: "r-1" }, { deps: d }),
		],
		[
			"comment",
			(repoDir, d) =>
				commentAction(
					{
						repoDir,
						ownerApproved: true,
						priorRunId: "r-1",
						dismissed: [],
						lowAdvisory: [],
					},
					{ deps: d },
				),
		],
	];

	it.each(calls)(
		"%s refuses a relative repository path",
		async (_name, call) => {
			await expect(call("repo", deps())).rejects.toThrow(
				"repository must be a non-empty absolute path",
			);
		},
	);

	// comment reads no readiness; its relative-path refusal above proves it
	// resolves the repository through the same call.
	it.each(calls.filter(([name]) => name !== "comment"))(
		"%s works on the repository top level when given a subdirectory",
		async (_name, call) => {
			await withRepository(async (repo) => {
				const sub = path.join(repo, "src");
				mkdirSync(sub);
				const seen: string[] = [];
				await expect(
					call(
						sub,
						deps({
							diagnose: async (input) => {
								seen.push(input.repoDir);
								throw new Error("stop after readiness");
							},
						}),
					),
				).rejects.toThrow("stop after readiness");
				expect(seen).toEqual([repo]);
			});
		},
	);

	it.each(calls.filter(([name]) => ["review", "resume"].includes(name)))(
		"%s hands the record key the repository top level when given a subdirectory",
		async (_name, call) => {
			await withRepository(async (repo) => {
				const sub = path.join(repo, "src");
				mkdirSync(sub);
				const seen: string[] = [];
				await expect(
					call(
						sub,
						deps({
							recordKey: (input) => {
								seen.push(input.repoDir);
								throw new Error("stop at the record key");
							},
						}),
					),
				).rejects.toThrow("stop at the record key");
				expect(seen).toEqual([repo]);
			});
		},
	);

	it("review records its run under the repository top level when given a subdirectory", async () => {
		await withRepository(async (repo) => {
			const sub = path.join(repo, "src");
			mkdirSync(sub);
			const seen: string[] = [];
			const stop = (repoDir: string): never => {
				seen.push(repoDir);
				throw new Error("stop at the runner");
			};
			const d = deps({
				runReview: async (runConfig) => stop(runConfig.repoDir),
			});
			await expect(
				reviewAction(
					{ repoDir: sub, base: "main~1", head: "main" },
					{ deps: d },
				),
			).rejects.toThrow("stop at the runner");
			expect(seen).toEqual([repo]);
		});
	});

	it("the record-key helpers judge a key inside the repository from a subdirectory too", async () => {
		await withRepository(async (repo) => {
			const sub = path.join(repo, "src");
			mkdirSync(sub);
			const env = {
				PI_REVIEW_PANEL_CONFIG: path.join(repo, ".cfg", "config.json"),
			};
			const keyPath = path.join(repo, ".cfg", "record-key");
			mkdirSync(path.join(repo, ".cfg"), { mode: 0o700 });

			expect(
				ownerRecordKeyCheck({ repoDir: sub, env, home: HOME })?.cause,
			).toMatch(/is inside the reviewed repository/);
			expect(() =>
				ownerRecordKey({ repoDir: sub, env, home: HOME, create: true }),
			).toThrow(/is inside the reviewed repository/);
			// A bad config override does not skip the repository check.
			expect(() =>
				ownerRecordKeyCheck({
					repoDir: "relative",
					env: { PI_REVIEW_PANEL_CONFIG: "relative.json" },
					home: HOME,
				}),
			).toThrow("repository must be a non-empty absolute path");
			expect(existsSync(keyPath)).toBe(false);
		});
	});
});

describe("suggest shows lenses and reasons before any seat runs", () => {
	/** Every dependency that could run a seat, sign a record or post. */
	function nothingRuns(overrides: ActionDependencies = {}): ActionDependencies {
		const never = (name: string) => () => {
			throw new Error(`${name} must not be called by suggest`);
		};
		return deps({
			diagnose: never("diagnose") as ActionDependencies["diagnose"],
			runReview: never("runReview") as ActionDependencies["runReview"],
			runVerify: never("runVerify") as ActionDependencies["runVerify"],
			resumeRun: never("resumeRun") as ActionDependencies["resumeRun"],
			postComment: never("postComment") as ActionDependencies["postComment"],
			recordKey: never("recordKey") as ActionDependencies["recordKey"],
			checkRecordKey: never(
				"checkRecordKey",
			) as ActionDependencies["checkRecordKey"],
			...overrides,
		});
	}

	function commitSource(repo: string): void {
		mkdirSync(path.join(repo, "src"), { recursive: true });
		writeFileSync(
			path.join(repo, "src", "run.ts"),
			[
				'import { execFileSync } from "node:child_process";',
				"export const a = 1;",
				'const hash = crypto.createHash("sha256");',
				'const token = jwt.sign("x");',
				"",
			].join("\n"),
		);
		git(repo, ["add", "."]);
		git(repo, ["commit", "-m", "source", "--quiet"]);
	}

	it("lists each rule's lens with its reason and evidence, owner defaults marked already on, and runs nothing", async () => {
		await withRepository(async (repo) => {
			commitSource(repo);
			const result = await suggestAction(
				{ repoDir: repo, base: "main~2", head: "main" },
				{
					deps: nothingRuns({
						loadConfig: () => ({
							...config,
							defaults: { ...config.defaults, lenses: ["tests"] },
						}),
					}),
				},
			);
			expect(textOf(result)).toBe(
				[
					"# Lens suggestions",
					"main~2...main · holistic always runs · owner default lenses: tests",
					"- security: added line(s) touch auth/crypto/subprocess/deserialization (`src/run.ts:1`, `src/run.ts:3`, `src/run.ts:4`)",
					"- tests (already on, owner default): code changed: check coverage, and that each added, edited, or deleted test can fail and is worth keeping (`src/run.ts`)",
					"",
					"No seat ran. Choose the lenses yourself, with a reason for each, then call review with the extra ones as `lenses`.",
				].join("\n"),
			);
		});
	});

	it("caps the evidence it shows and counts the rest", async () => {
		await withRepository(async (repo) => {
			const result = await suggestAction(
				{ repoDir: repo, base: "main~1", head: "main" },
				{
					deps: nothingRuns({
						suggestLenses: () => [
							{
								lens: "migrations",
								reason:
									"changed file(s) match a migration/DDL path or extension",
								evidence: ["a", "b", "c", "d", "e"].map((name) => ({
									file: `db/${name}.sql`,
								})),
							},
						],
					}),
				},
			);
			expect(textOf(result).split("\n").slice(1, 3)).toEqual([
				"main~1...main · holistic always runs · owner default lenses: none",
				"- migrations: changed file(s) match a migration/DDL path or extension (`db/a.sql`, `db/b.sql`, `db/c.sql`, +2 more)",
			]);
		});
	});

	it("says the suggestions are unavailable when the diff could not be read, never that no rule matched", async () => {
		await withRepository(async (repo) => {
			const text = textOf(
				await suggestAction(
					{ repoDir: repo, base: "main~1", head: "main" },
					{
						deps: nothingRuns({
							suggestLenses: () => ({
								unavailable: "git diff exited with status 128",
							}),
						}),
					},
				),
			);
			expect(text.split("\n").slice(2, 3)).toEqual([
				"- Suggestions unavailable: the diff could not be read (git diff exited with status 128).",
			]);
			expect(text).not.toContain("No suggestion rule matched");
		});
	});

	it("reads a real diff over 1 MiB and still suggests from it", async () => {
		await withRepository(async (repo) => {
			mkdirSync(path.join(repo, "src"), { recursive: true });
			writeFileSync(
				path.join(repo, "big.txt"),
				`${"x".repeat(99)}\n`.repeat(12_000),
			);
			writeFileSync(
				path.join(repo, "src", "run.ts"),
				'require("child_process");\n',
			);
			git(repo, ["add", "."]);
			git(repo, ["commit", "-m", "big", "--quiet"]);
			const text = textOf(
				await suggestAction(
					{ repoDir: repo, base: "main~1", head: "main" },
					{ deps: nothingRuns() },
				),
			);
			expect(text).toContain("- security: ");
			expect(text).toContain("`src/run.ts:1`");
			expect(text).not.toContain("No suggestion rule matched");
			expect(text).not.toContain("Suggestions unavailable");
		});
	});

	it("says plainly when no rule matched, without implying a pass", async () => {
		await withRepository(async (repo) => {
			const text = textOf(
				await suggestAction(
					{ repoDir: repo, base: "main~1", head: "main" },
					{ deps: nothingRuns() },
				),
			);
			expect(text.split("\n").slice(2, 3)).toEqual([
				"- No suggestion rule matched this change.",
			]);
			expect(text).not.toMatch(/\b(clean|ready|approved|pass(ed)?)\b/i);
		});
	});

	it("refuses bad refs with review's messages", async () => {
		await withRepository(async (repo) => {
			for (const [base, head] of [
				["nope", "main"],
				["main", "--output=x"],
				["main", "main"],
			] as const) {
				const review = reviewAction(
					{ repoDir: repo, base, head },
					{ deps: nothingRuns() },
				).catch((error: Error) => error.message);
				const suggest = suggestAction(
					{ repoDir: repo, base, head },
					{ deps: nothingRuns() },
				).catch((error: Error) => error.message);
				const [reviewMessage, suggestMessage] = await Promise.all([
					review,
					suggest,
				]);
				expect(typeof reviewMessage).toBe("string");
				expect(suggestMessage).toBe(reviewMessage);
			}
		});
	});

	it("hands the rules the resolved commit ids, never the raw refs", async () => {
		await withRepository(async (repo) => {
			const seen: string[][] = [];
			await suggestAction(
				{ repoDir: repo, base: "main~1", head: "main" },
				{
					deps: nothingRuns({
						suggestLenses: (repoDir, baseOid, headOid) => {
							seen.push([repoDir, baseOid, headOid]);
							return [];
						},
					}),
				},
			);
			expect(seen).toEqual([
				[
					repo,
					git(repo, ["rev-parse", "main~1"]).trim(),
					git(repo, ["rev-parse", "main"]).trim(),
				],
			]);
		});
	});

	it("refuses an owner config inside the repository with review's message, from a subdirectory too", async () => {
		await withRepository(async (repo) => {
			const sub = path.join(repo, "src");
			mkdirSync(sub);
			const configPath = path.join(repo, ".cfg", "config.json");
			mkdirSync(path.dirname(configPath));
			writeFileSync(configPath, JSON.stringify(config));
			const env = { PI_REVIEW_PANEL_CONFIG: configPath };
			const review = await reviewAction(
				{ repoDir: sub, base: "main~1", head: "main" },
				{ deps: deps({ env, loadConfig }) },
			).catch((error: Error) => error.message);
			const suggest = await suggestAction(
				{ repoDir: sub, base: "main~1", head: "main" },
				{ deps: nothingRuns({ env, loadConfig }) },
			).catch((error: Error) => error.message);
			expect(review).toBe(
				`Config path "${configPath}" is inside the reviewed repository "${repo}" and is refused`,
			);
			expect(suggest).toBe(review);
		});
	});

	it("keeps its reply under the 16 KiB cap, whole rows only, with the closing instruction last", async () => {
		await withRepository(async (repo) => {
			const long = "\u{1F600}".repeat(250);
			const text = textOf(
				await suggestAction(
					{ repoDir: repo, base: "main~1", head: "main" },
					{
						deps: nothingRuns({
							suggestLenses: () =>
								Array.from({ length: 60 }, (_, index) => ({
									lens: `lens-${index}`,
									reason: "r",
									evidence: [1, 2, 3, 4].map((line) => ({ file: long, line })),
								})),
						}),
					},
				),
			);
			const lines = text.split("\n");
			expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(
				16 * 1024,
			);
			expect(lines.slice(0, 2)).toEqual([
				"# Lens suggestions",
				"main~1...main · holistic always runs · owner default lenses: none",
			]);
			const rows = lines.filter((line) => line.startsWith("- lens-"));
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.length).toBeLessThan(60);
			for (const row of rows) {
				expect(row).toMatch(/, \+1 more\)$/);
			}
			expect(lines.slice(-3)).toEqual([
				`- ${60 - rows.length} more suggestion(s) omitted.`,
				"",
				"No seat ran. Choose the lenses yourself, with a reason for each, then call review with the extra ones as `lenses`.",
			]);
		});
	});

	it("refuses a missing ref and any argument it does not take", () => {
		expect(() => parseSuggestArguments({ head: "HEAD" })).toThrow(
			"base must be a non-empty string",
		);
		expect(() =>
			parseSuggestArguments({ base: "main", head: "HEAD", lenses: ["tests"] }),
		).toThrow('suggest does not accept argument "lenses"');
		expect(
			parseSuggestArguments({ action: "suggest", base: "main", head: "HEAD" }),
		).toEqual({ base: "main", head: "HEAD" });
	});
});

describe("scoped readiness on review, verify, and comment", () => {
	const multiConfig: Config = {
		roster: [
			{ id: "astra", provider: "openai-codex", model: "gpt-6.2-astra" },
			{ id: "fable", provider: "anthropic", model: "claude-fable" },
			{ id: "neon", provider: "google-ai-ultra", model: "gemini-4-neon" },
			{ id: "grouper", provider: "anthropic", model: "claude-sonnet" },
			{ id: "unused", provider: "broken-provider", model: "broken-model" },
		],
		defaults: {
			seats: ["astra", "fable"],
			lensSeats: { security: ["neon"] },
			verifySeats: ["fable", "unused"],
			consolidator: "grouper",
		},
	};

	it("diagnose checks the full roster (passes no seatIds)", async () => {
		await withRepository(async (repo) => {
			let receivedSeatIds: readonly string[] | undefined = ["sentinel"];
			await diagnoseAction(
				{ repoDir: repo },
				{
					deps: deps({
						loadConfig: () => multiConfig,
						diagnose: async (input) => {
							receivedSeatIds = input.seatIds;
							return { ready: true, rows: [] };
						},
					}),
				},
			);
			expect(receivedSeatIds).toBeUndefined();
		});
	});

	it("review scopes readiness to active panel seats plus consolidator, ignoring unused roster rows", async () => {
		await withRepository(async (repo) => {
			const seen: Array<readonly string[] | undefined> = [];
			const runReview: ActionDependencies["runReview"] = async (runConfig) =>
				voted(repo, "r-scoped", runConfig.seats) as unknown as RunReviewResult;

			// Default review (no extra lenses): astra, fable + grouper (not neon or unused).
			await reviewAction(
				{ repoDir: repo, base: "main~1", head: "main" },
				{
					deps: deps({
						loadConfig: () => multiConfig,
						diagnose: async (input) => {
							seen.push(input.seatIds);
							return { ready: true, rows: [] };
						},
						runReview,
					}),
				},
			);

			// Review with --lenses security: includes neon from lensSeats + grouper, still not unused.
			await reviewAction(
				{
					repoDir: repo,
					base: "main~1",
					head: "main",
					lenses: ["security"],
				},
				{
					deps: deps({
						loadConfig: () => multiConfig,
						diagnose: async (input) => {
							seen.push(input.seatIds);
							return { ready: true, rows: [] };
						},
						runReview,
					}),
				},
			);

			// Review with --seats astra,fable: overrides seats, includes consolidator, excludes neon & unused.
			await reviewAction(
				{
					repoDir: repo,
					base: "main~1",
					head: "main",
					seats: ["astra", "fable"],
					lenses: ["security"],
				},
				{
					deps: deps({
						loadConfig: () => multiConfig,
						diagnose: async (input) => {
							seen.push(input.seatIds);
							return { ready: true, rows: [] };
						},
						runReview,
					}),
				},
			);

			expect(seen).toEqual([
				["astra", "fable", "grouper"],
				["astra", "fable", "neon", "grouper"],
				["astra", "fable", "grouper"],
			]);
		});
	});

	it("review still reports unreadiness through diagnose when config cannot load", async () => {
		await withRepository(async (repo) => {
			let diagnoseCalled = 0;
			await expect(
				reviewAction(
					{ repoDir: repo, base: "main~1", head: "main" },
					{
						deps: deps({
							loadConfig: () => {
								throw new Error("No config file");
							},
							diagnose: async (input) => {
								diagnoseCalled += 1;
								expect(input.seatIds).toBeUndefined();
								return {
									ready: false,
									rows: [
										{
											prerequisite: "configuration",
											remediation: "Create the config.",
										},
									],
								};
							},
						}),
					},
				),
			).rejects.toThrow(/needs setup/);
			expect(diagnoseCalled).toBe(1);
		});
	});

	it("verify scopes readiness to active verify seats, recheck seats, and close-out final check seat", async () => {
		await withRepository(async (repo) => {
			writeReviewRecord(repo, "rev-1", [{ id: "F-1", severity: "high" }]);
			const seen: Array<readonly string[] | undefined> = [];
			const fakeVerify = async (input: {
				priorRunId: string;
				headRevision: string;
				keptFindingIds: string[];
			}) => ({
				recordPath: path.join(repo, ".review-panel", "runs", "ver-1"),
				priorRunId: input.priorRunId,
				priorHeadOid: git(repo, ["rev-parse", "main~1"]),
				headOid: input.headRevision,
				kept: [],
				outcomes: [],
			});

			// Default verify: both verifySeats ("fable", "unused"), not astra/neon/grouper.
			await verifyAction(
				{
					repoDir: repo,
					priorRunId: "rev-1",
					head: "main",
					keptFindingIds: ["F-1"],
				},
				{
					deps: deps({
						loadConfig: () => multiConfig,
						diagnose: async (input) => {
							seen.push(input.seatIds);
							expect(input.config).toBe(multiConfig);
							return { ready: true, rows: [] };
						},
						runVerify: fakeVerify,
					}),
				},
			);

			// Verify with caller --seats astra and NO --close-out:
			// checks only astra (must not include default verifySeats).
			await verifyAction(
				{
					repoDir: repo,
					priorRunId: "rev-1",
					head: "main",
					keptFindingIds: ["F-1"],
					seats: ["astra"],
				},
				{
					deps: deps({
						loadConfig: () => multiConfig,
						diagnose: async (input) => {
							seen.push(input.seatIds);
							return { ready: true, rows: [] };
						},
						runVerify: fakeVerify,
					}),
				},
			);

			// Verify with caller --seats astra + --recheck security + --close-out:
			// checks astra (verify), neon (recheck security), and ONLY the first
			// verifySeats entry "fable" (close-out final check), not "unused".
			await verifyAction(
				{
					repoDir: repo,
					priorRunId: "rev-1",
					head: "main",
					keptFindingIds: ["F-1"],
					seats: ["astra"],
					recheck: ["security"],
					closeOut: true,
				},
				{
					deps: deps({
						loadConfig: () => multiConfig,
						diagnose: async (input) => {
							seen.push(input.seatIds);
							return { ready: true, rows: [] };
						},
						runVerify: fakeVerify,
					}),
				},
			);

			expect(seen).toEqual([
				["fable", "unused"],
				["astra"],
				["astra", "neon", "fable"],
			]);
		});
	});

	it("verify still reports unreadiness through diagnose when config cannot load", async () => {
		await withRepository(async (repo) => {
			let diagnoseCalled = 0;
			await expect(
				verifyAction(
					{
						repoDir: repo,
						priorRunId: "rev-1",
						head: "main",
						keptFindingIds: [],
					},
					{
						deps: deps({
							loadConfig: () => {
								throw new Error("No config file");
							},
							diagnose: async (input) => {
								diagnoseCalled += 1;
								expect(input.seatIds).toBeUndefined();
								return {
									ready: false,
									rows: [
										{
											prerequisite: "configuration",
											remediation: "Create the config.",
										},
									],
								};
							},
						}),
					},
				),
			).rejects.toThrow(/needs setup/);
			expect(diagnoseCalled).toBe(1);
		});
	});

	it("comment scopes final-check readiness to the single final-check seat", async () => {
		await withRepository(async (repo) => {
			writeReviewRecord(repo, "rev-1", [{ id: "F-1", severity: "high" }]);
			const headOid = git(repo, ["rev-parse", "main"]);
			const priorHeadOid = git(repo, ["rev-parse", "main~1"]);
			const verifyDir = path.join(repo, ".review-panel", "runs", "ver-1");
			mkdirSync(verifyDir, { recursive: true });
			writeFileSync(
				path.join(verifyDir, "panel.json"),
				JSON.stringify({
					runId: "ver-1",
					baseRef: priorHeadOid,
					seats: [
						{
							rosterId: "fable",
							lens: "fix-verification",
							provider: "anthropic",
							model: "claude-fable",
						},
					],
				}),
			);
			writeFileSync(
				path.join(verifyDir, "meta.json"),
				JSON.stringify({
					kind: "verify",
					priorRunId: "rev-1",
					previousRunId: "rev-1",
					link: 1,
					baseOid: priorHeadOid,
					headOid,
					startedAt: "2026-12-10T00:00:00.000Z",
					finishedAt: "2026-12-10T00:01:00.000Z",
				}),
			);
			writeFileSync(
				path.join(verifyDir, "verification.json"),
				JSON.stringify({
					priorRunId: "rev-1",
					keptFindingIds: ["F-1"],
					dismissed: [],
					lowAdvisory: [],
					outcomes: [
						{
							seat: {
								rosterId: "fable",
								lens: "fix-verification",
								provider: "anthropic",
								model: "claude-fable",
							},
							outcome: {
								kind: "voted",
								result: {
									items: [{ id: "F-1", disposition: "resolved" }],
									regressions: [],
								},
							},
						},
					],
				}),
			);
			signVerifyRecord(verifyDir);
			writeFileSync(path.join(verifyDir, "COMPLETE"), "complete\n");

			let receivedSeatIds: readonly string[] | undefined;
			let receivedConfig: Config | undefined;
			await expect(
				commentAction(
					{
						repoDir: repo,
						ownerApproved: true,
						priorRunId: "rev-1",
						dismissed: [],
						lowAdvisory: [],
					},
					{
						deps: deps({
							loadConfig: () => multiConfig,
							findCloseoutPr: () => 42,
							diagnose: async (input) => {
								receivedSeatIds = input.seatIds;
								receivedConfig = input.config;
								throw new Error("stop after final-check readiness");
							},
						}),
					},
				),
			).rejects.toThrow("stop after final-check readiness");
			// multiConfig has verifySeats: ["fable", "unused"]; final check uses
			// only the first verify seat ("fable").
			expect(receivedSeatIds).toEqual(["fable"]);
			expect(receivedConfig).toBe(multiConfig);

			// When config cannot load during comment's final check, it falls back
			// to unscoped diagnose and reports the formatted readiness message.
			let fallbackCalls = 0;
			await expect(
				commentAction(
					{
						repoDir: repo,
						ownerApproved: true,
						priorRunId: "rev-1",
						dismissed: [],
						lowAdvisory: [],
					},
					{
						deps: deps({
							loadConfig: () => {
								throw new Error("No config file");
							},
							findCloseoutPr: () => 42,
							diagnose: async (input) => {
								fallbackCalls += 1;
								expect(input.seatIds).toBeUndefined();
								expect(input.config).toBeUndefined();
								return {
									ready: false,
									rows: [
										{
											prerequisite: "configuration",
											remediation: "Create the config.",
										},
									],
								};
							},
						}),
					},
				),
			).rejects.toThrow(/needs setup/);
			expect(fallbackCalls).toBe(1);
		});
	});

	it("resume scopes readiness to the interrupted run's planned seats plus consolidator, ignoring unused roster rows", async () => {
		await withRepository(async (repo) => {
			const seats: PlannedSeat[] = [
				{
					rosterId: "astra",
					lens: "holistic",
					provider: "openai-codex",
					model: "gpt-6.2-astra",
					lensPrompt: "",
				},
				{
					rosterId: "fable",
					lens: "holistic",
					provider: "anthropic",
					model: "claude-fable",
					lensPrompt: "",
				},
			];
			const runId = await interruptedReviewRecord(repo, seats);

			let receivedSeatIds: readonly string[] | undefined;
			let receivedConfig: Config | undefined;
			const inspected: string[] = [];
			const realDiagnose: ActionDependencies["diagnose"] = (input) => {
				receivedSeatIds = input.seatIds;
				receivedConfig = input.config;
				return diagnoseReadiness({
					...input,
					inspectModel: async (provider, model) => {
						inspected.push(`${provider}/${model}`);
						if (provider === "broken-provider") {
							return { model: false, auth: false };
						}
						return { model: true, auth: true };
					},
				});
			};

			await resumeAction(
				{ repoDir: repo, priorRunId: runId },
				{
					deps: deps({
						loadConfig: () => multiConfig,
						diagnose: realDiagnose,
						resumeRun: async (run) =>
							({
								kind: "review",
								runId: run.runId,
								plan: run.plan,
								recordPath: path.join(repo, ".review-panel", "runs", run.runId),
								outcomes: [],
								findings: [],
								resumedSeats: [],
								lostSeats: [],
								scopingNoteDropped: false,
							}) as unknown as Awaited<ReturnType<typeof resumeRun>>,
					}),
				},
			);

			// interruptedReviewRecord settles seats[0] ("astra") and leaves
			// seats[1] ("fable") unsettled, so resume checks only "fable" + "grouper".
			expect(receivedSeatIds).toEqual(["fable", "grouper"]);
			expect(receivedConfig).toBe(multiConfig);
			expect(inspected).toEqual([
				"anthropic/claude-fable",
				"anthropic/claude-sonnet",
			]);
		});
	});

	it("resume skips readiness for removed, drifted, or already-settled seats so resumeRun can report lost coverage and finish", async () => {
		await withRepository(async (repo) => {
			const seats: PlannedSeat[] = [
				{
					rosterId: "settled-unready",
					lens: "holistic",
					provider: "broken-settled",
					model: "m-settled",
					lensPrompt: "",
				},
				{
					rosterId: "removed",
					lens: "holistic",
					provider: "gone-provider",
					model: "m-gone",
					lensPrompt: "",
				},
				{
					rosterId: "drifted",
					lens: "holistic",
					provider: "old-provider",
					model: "m-old",
					lensPrompt: "",
				},
				{
					rosterId: "astra",
					lens: "holistic",
					provider: "openai-codex",
					model: "gpt-6.2-astra",
					lensPrompt: "",
				},
			];
			// interruptedReviewRecord settles seat 0 ("settled-unready") and
			// leaves seats 1-3 ("removed", "drifted", "astra") unsettled.
			const runId = await interruptedReviewRecord(repo, seats);
			const driftedConfig: Config = {
				roster: [
					{
						id: "settled-unready",
						provider: "broken-settled",
						model: "m-settled",
					},
					{
						id: "drifted",
						provider: "broken-new-provider",
						model: "m-new",
					},
					{ id: "astra", provider: "openai-codex", model: "gpt-6.2-astra" },
				],
				defaults: { seats: ["astra"] },
			};

			let receivedSeatIds: readonly string[] | undefined;
			const inspected: string[] = [];
			const realDiagnose: ActionDependencies["diagnose"] = (input) => {
				receivedSeatIds = input.seatIds;
				return diagnoseReadiness({
					...input,
					inspectModel: async (provider, model) => {
						inspected.push(`${provider}/${model}`);
						if (provider.startsWith("broken-")) {
							return { model: false, auth: false };
						}
						return { model: true, auth: true };
					},
				});
			};

			await resumeAction(
				{ repoDir: repo, priorRunId: runId },
				{
					deps: deps({
						loadConfig: () => driftedConfig,
						diagnose: realDiagnose,
						resumeRun: async (run) =>
							({
								kind: "review",
								runId: run.runId,
								plan: run.plan,
								recordPath: path.join(repo, ".review-panel", "runs", run.runId),
								outcomes: [],
								findings: [],
								resumedSeats: [seats[3]],
								lostSeats: [seats[1], seats[2]],
								scopingNoteDropped: false,
							}) as unknown as Awaited<ReturnType<typeof resumeRun>>,
					}),
				},
			);

			expect(receivedSeatIds).toEqual(["astra"]);
			expect(inspected).toEqual(["openai-codex/gpt-6.2-astra"]);
		});
	});

	it("review with --seats astra,fable succeeds through real diagnoseReadiness even when an unused roster seat is unready", async () => {
		await withRepository(async (repo) => {
			const configRoot = mkdtempSync(path.join(tmpdir(), "rp-scoped-cfg-"));
			try {
				const configPath = path.join(configRoot, "config.json");
				writeFileSync(
					configPath,
					JSON.stringify({
						roster: [
							{
								id: "astra",
								provider: "openai-codex",
								model: "gpt-6.2-astra",
							},
							{
								id: "fable",
								provider: "anthropic",
								model: "claude-fable",
							},
							{
								id: "broken",
								provider: "broken-provider",
								model: "missing-model",
								extraExtensionPaths: ["/missing/broken-ext.ts"],
							},
						],
						defaults: { seats: ["astra", "fable", "broken"] },
					}),
				);
				const env = { PI_REVIEW_PANEL_CONFIG: configPath };
				const inspected: string[] = [];
				const realDiagnose: ActionDependencies["diagnose"] = (input) =>
					diagnoseReadiness({
						...input,
						inspectModel: async (provider, model) => {
							inspected.push(`${provider}/${model}`);
							if (provider === "broken-provider") {
								return { model: false, auth: false };
							}
							return { model: true, auth: true };
						},
					});

				const result = await reviewAction(
					{
						repoDir: repo,
						base: "main~1",
						head: "main",
						seats: ["astra", "fable"],
					},
					{
						deps: deps({
							env,
							loadConfig,
							diagnose: realDiagnose,
							runReview: async (runConfig) =>
								voted(
									repo,
									"r-real-scoped",
									runConfig.seats,
								) as unknown as RunReviewResult,
						}),
					},
				);
				expect(textOf(result)).toContain("r-real-scoped");
				expect(inspected).toEqual([
					"openai-codex/gpt-6.2-astra",
					"anthropic/claude-fable",
				]);

				// Meanwhile diagnose still checks the full roster and reports the broken row.
				const diagText = textOf(
					await diagnoseAction(
						{ repoDir: repo },
						{ deps: deps({ env, loadConfig, diagnose: realDiagnose }) },
					),
				);
				expect(diagText).toContain("Status: needs setup");
				expect(diagText).toContain("broken-provider/missing-model");
				expect(diagText).toContain("/missing/broken-ext.ts");
			} finally {
				rmSync(configRoot, { recursive: true, force: true });
			}
		});
	});
});
