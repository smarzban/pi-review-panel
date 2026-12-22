import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	createConfinementGuard,
	type GuardHost,
} from "../src/seat/seat-extension.js";

type Fixture = { root: string; worktree: string; outside: string };

function fixture(): Fixture {
	const root = mkdtempSync(path.join(tmpdir(), "sdk-seat-guard-"));
	const worktree = path.join(root, "worktree");
	const outside = path.join(root, "outside");
	mkdirSync(path.join(worktree, "nested"), { recursive: true });
	mkdirSync(outside);
	writeFileSync(path.join(worktree, "nested", "inside.txt"), "inside\n");
	writeFileSync(path.join(outside, "outside.txt"), "outside\n");
	symlinkSync(outside, path.join(worktree, "escape"));
	symlinkSync(
		path.join(worktree, "nested"),
		path.join(worktree, "inside-link"),
	);
	// Pi 1.11's readCandidates tries as-written spelling variants first, then
	// Unicode-space-folded variants, across read, grep, find and ls.
	symlinkSync(outside, path.join(worktree, "normalized link"));
	symlinkSync(outside, path.join(worktree, "screenshot\u202fPM."));
	symlinkSync(outside, path.join(worktree, "cafe\u0301"));
	symlinkSync(outside, path.join(worktree, "escape\u2019"));
	symlinkSync(outside, path.join(worktree, "cafe\u0301\u2019s"));
	return { root, worktree, outside };
}

function removeFixture(value: Fixture): void {
	rmSync(value.root, { recursive: true, force: true });
}

function refusal() {
	return { block: true, reason: "path outside worktree" };
}

describe("SDK seat confinement", () => {
	it("vetoes absolute, traversal, symlink, and normalized escapes for every guarded tool", () => {
		const value = fixture();
		try {
			const guard = createConfinementGuard({ worktree: value.worktree });
			for (const [toolName, input] of [
				["read", { path: path.join(value.outside, "outside.txt") }],
				["grep", { path: "../outside/outside.txt" }],
				["find", { path: "escape" }],
				["ls", { path: "escape/outside.txt" }],
				["read", { path: "normalized\u00a0link/outside.txt" }],
				["grep", { path: "normalized\u00a0link/outside.txt" }],
				["find", { path: "normalized\u00a0link" }],
				["ls", { path: "normalized\u00a0link" }],
				["git_diff", { path: "escape/outside.txt" }],
			] as const) {
				expect(guard({ toolName, input })).toEqual(refusal());
			}
		} finally {
			removeFixture(value);
		}
	});

	it("confines Pi 1.11 readCandidates fallbacks across read, grep, find and ls, including file URLs and dangling symlinks", () => {
		const value = fixture();
		try {
			symlinkSync(
				path.join(value.outside, "missing-target"),
				path.join(value.worktree, "dangling\u2019"),
			);
			const guard = createConfinementGuard({ worktree: value.worktree });
			for (const toolName of ["read", "grep", "find", "ls"] as const) {
				for (const candidate of [
					"screenshot PM.",
					"café",
					"escape'",
					"café's",
					"dangling'",
					`file://${path.join(value.worktree, "escape'")}`,
					`file://${path.join(value.worktree, "normalized\u00a0link", "outside.txt")}`,
				]) {
					expect(guard({ toolName, input: { path: candidate } })).toEqual(
						refusal(),
					);
				}
			}
			// These two spellings are distinct on the supported host volume, so
			// they prove Pi's AM/PM and curly-quote fallback order is guarded.
			expect(existsSync(path.join(value.worktree, "screenshot PM."))).toBe(
				false,
			);
			expect(existsSync(path.join(value.worktree, "escape'"))).toBe(false);
			// git_diff passes the path as written to git, without Pi's spelling fallbacks.
			expect(
				guard({ toolName: "git_diff", input: { path: "escape'" } }),
			).toBeUndefined();
		} finally {
			removeFixture(value);
		}
	});

	it("prefers an existing literal Unicode-space path inside the worktree over a folded-space escape, as Pi 1.11 does", () => {
		const value = fixture();
		try {
			writeFileSync(path.join(value.worktree, "normalized\u00a0link"), "ok\n");
			const guard = createConfinementGuard({ worktree: value.worktree });
			expect(
				guard({ toolName: "read", input: { path: "normalized\u00a0link" } }),
			).toBeUndefined();
		} finally {
			removeFixture(value);
		}
	});

	it("confines relative dangling symlinks reached through a directory symlink (G-1)", () => {
		const value = fixture();
		try {
			const sub = path.join(value.outside, "sub");
			mkdirSync(sub);
			// worktree/escape-sub -> outside/sub; outside/sub/dangling -> ../missing
			// Lexical resolution against un-canonicalized dirname(ancestor) would turn
			// worktree/escape-sub/../missing into worktree/missing (bypass).
			symlinkSync(sub, path.join(value.worktree, "escape-sub"));
			symlinkSync("../missing", path.join(sub, "dangling"));
			symlinkSync("../missing", path.join(sub, "dangling\u2019"));
			// Inside alias to nested dir whose dangling link escapes with ../../outside
			symlinkSync(
				"../../outside/missing",
				path.join(value.worktree, "nested", "dangling-out"),
			);
			const guard = createConfinementGuard({ worktree: value.worktree });
			for (const toolName of ["read", "grep", "find", "ls"] as const) {
				expect(
					guard({ toolName, input: { path: "escape-sub/dangling" } }),
				).toEqual(refusal());
				expect(
					guard({ toolName, input: { path: "escape-sub/dangling'" } }),
				).toEqual(refusal());
				expect(
					guard({ toolName, input: { path: "inside-link/dangling-out" } }),
				).toEqual(refusal());
			}
			// A relative dangling symlink that stays inside the worktree is allowed.
			symlinkSync(
				"../nested/still-missing",
				path.join(value.worktree, "nested", "dangling-in"),
			);
			expect(
				guard({ toolName: "read", input: { path: "inside-link/dangling-in" } }),
			).toBeUndefined();
		} finally {
			removeFixture(value);
		}
	});

	it("follows intermediate symlinks inside a dangling symlink target before applying .. (V1-R1)", () => {
		const value = fixture();
		try {
			const deep = path.join(value.worktree, "sub", "deep");
			mkdirSync(deep, { recursive: true });
			// jump -> sub (one level up), so jump/../../../missing resolves to
			// <root>/../missing (outside worktree), whereas lexical path.resolve on
			// sub/deep + jump/../../../missing cancels jump/.. and lands inside worktree.
			symlinkSync(path.join(value.worktree, "sub"), path.join(deep, "jump"));
			symlinkSync("jump/../../../missing", path.join(deep, "broken"));
			symlinkSync("sub/deep", path.join(value.worktree, "alias"));
			// Symlink target that steps into a nonexistent outside path then tries
			// to traverse back inside with `..` must also be refused.
			symlinkSync(
				"../../missing-dir/../worktree/nested/inside.txt",
				path.join(value.worktree, "nested", "bounce"),
			);
			const guard = createConfinementGuard({ worktree: value.worktree });
			for (const toolName of ["read", "grep", "find", "ls"] as const) {
				expect(guard({ toolName, input: { path: "alias/broken" } })).toEqual(
					refusal(),
				);
				expect(guard({ toolName, input: { path: "sub/deep/broken" } })).toEqual(
					refusal(),
				);
				expect(guard({ toolName, input: { path: "nested/bounce" } })).toEqual(
					refusal(),
				);
			}
		} finally {
			removeFixture(value);
		}
	});

	it("refuses real files and dangling symlinks behind over-long symlinked directories (V2-F1)", () => {
		const value = fixture();
		try {
			// Build a real directory just under PATH_MAX via short relative hops:
			// `h0` -> deep (~940 chars), `s` -> h0/sub (~1020+ chars when fully
			// expanded with realpath). On macOS (PATH_MAX = 1024), `s/evil` is
			// readable by the kernel while expanding `s` hits ENAMETOOLONG on lstat.
			const seg = "d".repeat(120);
			const targetLen = 920;
			const levels = Math.max(
				1,
				Math.floor((targetLen - value.worktree.length) / (seg.length + 1)),
			);
			const relDeep = path.join(...Array(levels).fill(seg));
			const deep1 = path.join(value.worktree, relDeep);
			mkdirSync(deep1, { recursive: true });
			const h0 = path.join(value.worktree, "h0");
			symlinkSync(relDeep, h0);
			const padLen = Math.max(
				10,
				1026 - path.join(value.worktree, relDeep).length,
			);
			const pad = "e".repeat(Math.min(padLen, 200));
			const leafDir = path.join(h0, pad);
			mkdirSync(leafDir);
			symlinkSync(
				path.join(value.outside, "outside.txt"),
				path.join(leafDir, "evil"),
			);
			symlinkSync(
				path.join(value.outside, "missing.txt"),
				path.join(leafDir, "dangling-evil"),
			);
			symlinkSync(path.join("h0", pad), path.join(value.worktree, "s"));

			const guard = createConfinementGuard({ worktree: value.worktree });
			for (const toolName of ["read", "grep", "find", "ls"] as const) {
				expect(guard({ toolName, input: { path: "s/evil" } })).toEqual(
					refusal(),
				);
				expect(guard({ toolName, input: { path: "s/dangling-evil" } })).toEqual(
					refusal(),
				);
			}
		} finally {
			removeFixture(value);
		}
	});

	it("refuses PATH_MAX ENAMETOOLONG on short segments and invalid-UTF-8 symlink targets (V2-F1, V2-R1)", () => {
		const worktree = "/worktree";
		const outside = "/outside/secret.txt";
		const hostFor = (
			mode: "enametoolong" | "utf8-existing" | "utf8-dangling",
		): GuardHost => ({
			platform: "linux",
			path: path.posix as unknown as typeof path.win32,
			homedir: () => "/home/seat",
			existsSync: (value) => {
				if (value === worktree) return true;
				if (mode === "utf8-existing" && value === `${worktree}/bad/secret`) {
					return true;
				}
				return false;
			},
			lstatSync: (value) => {
				if (value === worktree) return { isSymbolicLink: () => false };
				if (mode === "enametoolong" && value === `${worktree}/s`) {
					return { isSymbolicLink: () => true };
				}
				if (
					mode === "enametoolong" &&
					value.startsWith(`${worktree}/deep`) &&
					!value.endsWith("/evil")
				) {
					return { isSymbolicLink: () => false };
				}
				if (mode === "enametoolong" && value.endsWith("/evil")) {
					const err = new Error("ENAMETOOLONG") as NodeJS.ErrnoException;
					err.code = "ENAMETOOLONG";
					throw err;
				}
				if (
					(mode === "utf8-existing" || mode === "utf8-dangling") &&
					value === `${worktree}/bad`
				) {
					return { isSymbolicLink: () => true };
				}
				const err = new Error(`ENOENT: ${value}`) as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			},
			readlinkSync: (value) => {
				if (mode === "enametoolong" && value === `${worktree}/s`) {
					return `${worktree}/${"deep/".repeat(5)}leaf`;
				}
				if (
					(mode === "utf8-existing" || mode === "utf8-dangling") &&
					value === `${worktree}/bad`
				) {
					// Relative target with U+FFFD (as Node decodes invalid UTF-8 bytes):
					// without realpathSync / U+FFFD rejection, ENOENT lands inside worktree.
					return "sub-\ufffd-dir";
				}
				const err = new Error(`EINVAL: ${value}`) as NodeJS.ErrnoException;
				err.code = "EINVAL";
				throw err;
			},
			realpathSync: (value) => {
				if (mode === "utf8-existing" && value === `${worktree}/bad/secret`) {
					return outside;
				}
				return value;
			},
		});

		expect(
			createConfinementGuard({ worktree, host: hostFor("enametoolong") })({
				toolName: "read",
				input: { path: "s/evil" },
			}),
		).toEqual(refusal());
		expect(
			createConfinementGuard({ worktree, host: hostFor("utf8-existing") })({
				toolName: "read",
				input: { path: "bad/secret" },
			}),
		).toEqual(refusal());
		expect(
			createConfinementGuard({ worktree, host: hostFor("utf8-dangling") })({
				toolName: "read",
				input: { path: "bad/missing" },
			}),
		).toEqual(refusal());
	});

	it.runIf(process.platform === "linux")(
		"refuses a real invalid-UTF-8 symlink with an in-worktree U+FFFD decoy on Linux (V2-R1, V3-F1)",
		() => {
			const value = fixture();
			try {
				// Real dir with raw non-UTF-8 byte 0xff containing an escape symlink to
				// `outside`, paired with an in-worktree decoy matching the U+FFFD name
				// that Node's JS realpathSync produces when decoding 0xff as UTF-8.
				const rawName = Buffer.concat([
					Buffer.from("bad-"),
					Buffer.from([0xff]),
				]);
				const rawDir = Buffer.concat([
					Buffer.from(`${value.worktree}/`),
					rawName,
				]);
				mkdirSync(rawDir);
				symlinkSync(
					value.outside,
					Buffer.concat([rawDir, Buffer.from("/out")]),
				);
				const decoyOut = path.join(value.worktree, "bad-\ufffd", "out");
				mkdirSync(decoyOut, { recursive: true });
				writeFileSync(path.join(decoyOut, "outside.txt"), "decoy\n");
				symlinkSync(rawName, path.join(value.worktree, "link"));

				const guard = createConfinementGuard({ worktree: value.worktree });
				for (const toolName of ["read", "grep", "find", "ls"] as const) {
					expect(
						guard({ toolName, input: { path: "link/out/outside.txt" } }),
					).toEqual(refusal());
				}
			} finally {
				removeFixture(value);
			}
		},
	);

	it("allows in-worktree ENOTDIR and ENAMETOOLONG inputs such as git_diff refs and long grep patterns (G-2)", () => {
		const value = fixture();
		try {
			writeFileSync(path.join(value.worktree, "release"), "note\n");
			symlinkSync(
				path.join(value.outside, "outside.txt"),
				path.join(value.worktree, "escape-file"),
			);
			const guard = createConfinementGuard({ worktree: value.worktree });
			expect(
				guard({ toolName: "git_diff", input: { base: "release/v1" } }),
			).toBeUndefined();
			expect(
				guard({ toolName: "grep", input: { pattern: "a".repeat(300) } }),
			).toBeUndefined();
			expect(
				guard({ toolName: "grep", input: { pattern: "release/foo" } }),
			).toBeUndefined();
			expect(
				guard({ toolName: "read", input: { path: "release/child" } }),
			).toBeUndefined();
			// An ENOTDIR path through a symlink to an outside file is still refused.
			expect(
				guard({ toolName: "read", input: { path: "escape-file/child" } }),
			).toEqual(refusal());
		} finally {
			removeFixture(value);
		}
	});

	it("does not strip a leading @ prefix, matching Pi 1.11 (G-7)", () => {
		const value = fixture();
		try {
			// @escape-at points outside while escape-at is a plain file inside:
			// stripping `@` would misread @escape-at as the safe file and allow it.
			symlinkSync(value.outside, path.join(value.worktree, "@escape-at"));
			writeFileSync(path.join(value.worktree, "escape-at"), "inside\n");
			mkdirSync(path.join(value.worktree, "@scope"), { recursive: true });
			writeFileSync(
				path.join(value.worktree, "@scope", "index.ts"),
				"export {};\n",
			);
			const guard = createConfinementGuard({ worktree: value.worktree });
			expect(
				guard({ toolName: "read", input: { path: "@escape-at/outside.txt" } }),
			).toEqual(refusal());
			expect(
				guard({ toolName: "read", input: { path: "@scope/index.ts" } }),
			).toBeUndefined();
		} finally {
			removeFixture(value);
		}
	});

	it("allows existing and future paths contained by the real worktree", () => {
		const value = fixture();
		try {
			const guard = createConfinementGuard({ worktree: value.worktree });
			for (const [toolName, input] of [
				["read", { path: "nested/inside.txt" }],
				["grep", { path: "inside-link/inside.txt" }],
				["find", { path: "future/nested/file" }],
				["ls", { path: "nested" }],
				["git_diff", { path: "inside-link/inside.txt" }],
				["git_diff", { base: "HEAD" }],
			] as const) {
				expect(guard({ toolName, input })).toBeUndefined();
			}
		} finally {
			removeFixture(value);
		}
	});
});

/**
 * A Windows host on any CI runner: `path.win32` rules, a fake volume, and a
 * process cwd on drive D:, so a drive-less absolute path resolves onto D: as it
 * does for a seat whose worktree is `D:\\a\\repo`.
 */
function windowsHost(platform: NodeJS.Platform = "win32"): GuardHost {
	const existing = new Set(
		[
			"A:\\",
			"A:\\repo",
			"A:\\repo\\x",
			"C:\\",
			"D:\\",
			"D:\\a",
			"D:\\a\\repo",
			"D:\\a\\repo\\x",
			"D:\\ab",
			"D:\\ab\\repo",
			"D:\\d",
			"D:\\d\\a",
			"D:\\d\\a\\repo",
		].map((value) => value.toLowerCase()),
	);
	const exists = (value: string) => existing.has(value.toLowerCase());
	return {
		platform,
		path: path.win32,
		homedir: () => "C:\\Users\\seat",
		existsSync: exists,
		lstatSync: (value) => {
			if (exists(value) === false) {
				const err = new Error(`ENOENT: ${value}`) as NodeJS.ErrnoException;
				err.code = "ENOENT";
				throw err;
			}
			return { isSymbolicLink: () => false };
		},
		readlinkSync: (value) => {
			const err = new Error(`EINVAL: ${value}`) as NodeJS.ErrnoException;
			err.code = "EINVAL";
			throw err;
		},
		realpathSync: (value) => {
			if (exists(value) === false) {
				throw new Error(`ENOENT: ${value}`);
			}
			return value;
		},
	};
}

describe("SDK seat confinement on a Windows host", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function windowsGuard(worktree = "D:\\a\\repo", platform?: NodeJS.Platform) {
		vi.spyOn(process, "cwd").mockReturnValue("D:\\a\\repo");
		return createConfinementGuard({ worktree, host: windowsHost(platform) });
	}

	it("allows native paths inside the worktree and refuses another drive", () => {
		const guard = windowsGuard();
		for (const toolName of ["read", "grep", "find", "ls", "git_diff"]) {
			for (const value of ["x", "D:\\a\\repo\\x", "d:\\A\\Repo\\x"]) {
				expect(guard({ toolName, input: { path: value } })).toBeUndefined();
			}
			expect(guard({ toolName, input: { path: "A:\\repo\\x" } })).toEqual(
				refusal(),
			);
		}
	});

	it("refuses MSYS, WSL and Cygwin drive paths that Pi reads from another drive", () => {
		// The first six pair each input with the worktree where its drive-less
		// reading would land (D: is the cwd drive), so only Pi's rewrite onto A:
		// makes it an escape. The last two are the WSL and Cygwin forms against
		// the D:\a\repo worktree itself.
		for (const [worktree, value] of [
			["D:\\a\\repo", "/a/repo/x"],
			["D:\\a\\repo", "/A/repo/x"],
			["D:\\mnt\\a\\repo", "/mnt/a/repo/x"],
			["D:\\cygdrive\\a\\repo", "/cygdrive/a/repo/x"],
			["D:\\a", "/a"],
			["D:\\a\\repo", "/mnt/a/repo/x"],
			["D:\\a\\repo", "/cygdrive/a/repo/x"],
		] as const) {
			const guard = windowsGuard(worktree);
			for (const toolName of ["read", "grep", "find", "ls", "git_diff"]) {
				expect(guard({ toolName, input: { path: value } })).toEqual(refusal());
			}
		}
	});

	it("allows MSYS, WSL and Cygwin drive paths that Pi reads inside the worktree", () => {
		const guard = windowsGuard();
		for (const toolName of ["read", "grep", "find", "ls", "git_diff"]) {
			for (const value of [
				"/d/a/repo/x",
				"/D/a/repo/x",
				"/mnt/d/a/repo/x",
				"/cygdrive/d/a/repo/x",
			]) {
				expect(guard({ toolName, input: { path: value } })).toBeUndefined();
			}
		}
	});

	it("resolves against the worktree as Pi normalizes it, shell form included", () => {
		const guard = windowsGuard("/d/a/repo");
		expect(
			guard({ toolName: "read", input: { path: "D:\\a\\repo\\x" } }),
		).toBeUndefined();
		expect(guard({ toolName: "read", input: { path: "x" } })).toBeUndefined();
		expect(guard({ toolName: "read", input: { path: "/a/repo/x" } })).toEqual(
			refusal(),
		);
	});

	it("leaves a shell-looking path with a backslash alone, as Pi does", () => {
		// Pi skips the rewrite for any path holding a backslash, so it reads
		// `/d/a/repo\x` as D:\d\a\repo\x, outside the worktree. Rewriting it
		// would land on D:\a\repo\x and wrongly let the read through.
		const guard = windowsGuard();
		for (const toolName of ["read", "grep", "find", "ls", "git_diff"]) {
			for (const value of [
				"/d/a/repo\\x",
				"/mnt/d/a/repo\\x",
				"\\d\\a\\repo\\x",
			]) {
				expect(guard({ toolName, input: { path: value } })).toEqual(refusal());
			}
		}
	});

	it("rewrites only a one-letter drive segment, as Pi does", () => {
		// `/ab/repo/x` has no drive letter, so Pi resolves it on the cwd drive:
		// inside D:\ab\repo.
		const guard = windowsGuard("D:\\ab\\repo");
		expect(
			guard({ toolName: "read", input: { path: "/ab/repo/x" } }),
		).toBeUndefined();
		expect(guard({ toolName: "read", input: { path: "/a/b/repo/x" } })).toEqual(
			refusal(),
		);
		// Pi reads `/xy/z` as D:\xy\z, outside D:\a\repo; a rewrite to `XY:\z`
		// would resolve as relative, inside the worktree.
		expect(
			windowsGuard()({ toolName: "read", input: { path: "/xy/z" } }),
		).toEqual(refusal());
	});

	it("rewrites shell paths only on win32, as Pi does", () => {
		// Same Windows path rules and D: cwd, but a non-win32 platform: Pi leaves
		// `/a/repo/x` alone, so it resolves onto D: inside the worktree.
		const guard = windowsGuard("D:\\a\\repo", "linux");
		expect(
			guard({ toolName: "read", input: { path: "/a/repo/x" } }),
		).toBeUndefined();
	});
});
