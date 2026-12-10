import path from "node:path";

import { SHIPPED_LENSES, SPECIALIST_SEAT_CAP } from "./lenses.js";

/** Key in a `defaults.lensSeats` map for specialist lenses not listed by name. */
export const LENS_SEATS_DEFAULT_KEY = "default";

/**
 * Specialist-lens seat routing: either one list of 1 to SPECIALIST_SEAT_CAP
 * roster ids for every specialist lens, or a non-empty map from shipped
 * specialist lens name (and optional `"default"`) to 1 to SPECIALIST_SEAT_CAP
 * roster ids.
 */
export type LensSeatsConfig = string[] | Record<string, string[]>;

export type RosterRow = {
	id: string;
	provider: string;
	model: string;
	extraExtensionPaths?: string[];
};

export type ConfigDefaults = {
	seats: string[];
	/** Optional always-on specialist extras. Omitted means holistic only. */
	lenses?: string[];
	/**
	 * Optional seat routing for specialist lenses (default extras, caller
	 * extras, and verify --recheck specialist lenses): either 1 to
	 * SPECIALIST_SEAT_CAP unique roster ids for all specialist lenses, or a
	 * map from shipped specialist lens name (plus optional `"default"`) to
	 * 1 to SPECIALIST_SEAT_CAP unique roster ids. Unlisted lenses fall back
	 * to `"default"` if set, otherwise the first SPECIALIST_SEAT_CAP `seats`
	 * entries. A caller's `seats` on `review` still wins.
	 */
	lensSeats?: LensSeatsConfig;
	seatBudgetMs?: number;
	/**
	 * Optional roster ids that run verify, 1 to MAX_VERIFY_SEATS, unique.
	 * Omitted means the first `seats` entry. A caller's `seats` still wins.
	 */
	verifySeats?: string[];
	/**
	 * How review and verify rounds reach the open PR: `"auto"` (the default
	 * when absent) posts each round; `"ownerApproved"` posts a round only when
	 * the call also passes `ownerApproved: true`.
	 */
	prComment?: PrCommentMode;
	/**
	 * Optional roster id of the grouping seat. When set, a review with two or
	 * more findings runs one more seat after the reviewers that only puts
	 * findings describing the same defect in one group. Omitted means no
	 * grouping step and the flat list.
	 */
	consolidator?: string;
};

/** Verify runs at most this many seats, from the caller or the owner config. */
export const MAX_VERIFY_SEATS = 2;

export type PrCommentMode = "auto" | "ownerApproved";

export const PR_COMMENT_MODES: readonly PrCommentMode[] = [
	"auto",
	"ownerApproved",
];

export type Config = {
	roster: RosterRow[];
	defaults: ConfigDefaults;
};

export type ConfigError = {
	row: number;
	field: string;
	message: string;
};

export type ConfigResult =
	| { ok: true; config: Config }
	| { ok: false; errors: ConfigError[] };

const rootFields = new Set(["roster", "defaults"]);
const rosterFields = new Set([
	"id",
	"provider",
	"model",
	"extraExtensionPaths",
]);
const defaultsFields = new Set([
	"seats",
	"lenses",
	"lensSeats",
	"seatBudgetMs",
	"verifySeats",
	"prComment",
	"consolidator",
]);
const lensSeatsKeys = new Set<string>([
	LENS_SEATS_DEFAULT_KEY,
	...SHIPPED_LENSES,
]);

const MAX_SEAT_BUDGET_MS = 2147483647;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isSeatBudget(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 1 &&
		value <= MAX_SEAT_BUDGET_MS
	);
}

function rejectUnknownFields(
	obj: Record<string, unknown>,
	allowed: ReadonlySet<string>,
	row: number,
	errors: ConfigError[],
): void {
	for (const key of Reflect.ownKeys(obj)) {
		if (typeof key !== "string" || !allowed.has(key)) {
			errors.push({ row, field: String(key), message: "is not allowed" });
		}
	}

	for (
		let prototype = Object.getPrototypeOf(obj);
		prototype !== null && prototype !== Object.prototype;
		prototype = Object.getPrototypeOf(prototype)
	) {
		for (const key of Reflect.ownKeys(prototype)) {
			if (typeof key !== "string" || !allowed.has(key)) {
				errors.push({ row, field: String(key), message: "is not allowed" });
			}
		}
	}
}

function validateStringList(
	defaults: Record<string, unknown>,
	key: "seats" | "lenses",
	errors: ConfigError[],
): void {
	const field = `defaults.${key}`;
	if (!Object.hasOwn(defaults, key)) {
		errors.push({ row: -1, field, message: "is required" });
		return;
	}

	const value = defaults[key];
	if (!Array.isArray(value) || value.length === 0) {
		errors.push({
			row: -1,
			field,
			message: "must be a non-empty array of non-empty strings",
		});
		return;
	}

	const seen = new Set<string>();
	for (const [index, item] of value.entries()) {
		if (!isNonEmptyString(item)) {
			errors.push({
				row: index,
				field: `${field}[${index}]`,
				message: "must be a non-empty string",
			});
		} else if (seen.has(item)) {
			errors.push({
				row: index,
				field: `${field}[${index}]`,
				message: "must not repeat an earlier name",
			});
		} else {
			seen.add(item);
		}
	}
}

function validateCappedSeatList(
	field: string,
	value: unknown,
	max: number,
	rosterIds: ReadonlySet<string>,
	errors: ConfigError[],
): void {
	if (!Array.isArray(value) || value.length === 0 || value.length > max) {
		errors.push({
			row: -1,
			field,
			message: `must be an array of 1 to ${max} roster ids`,
		});
		return;
	}

	const seen = new Set<string>();
	for (const [index, item] of value.entries()) {
		const itemField = `${field}[${index}]`;
		if (!isNonEmptyString(item)) {
			errors.push({
				row: index,
				field: itemField,
				message: "must be a non-empty string",
			});
		} else if (seen.has(item)) {
			errors.push({
				row: index,
				field: itemField,
				message: "must not repeat an earlier roster id",
			});
		} else {
			seen.add(item);
			if (!rosterIds.has(item)) {
				errors.push({
					row: index,
					field: itemField,
					message: "must name a roster id",
				});
			}
		}
	}
}

function validateLensSeats(
	value: unknown,
	rosterIds: ReadonlySet<string>,
	errors: ConfigError[],
): void {
	const field = "defaults.lensSeats";
	if (Array.isArray(value)) {
		validateCappedSeatList(
			field,
			value,
			SPECIALIST_SEAT_CAP,
			rosterIds,
			errors,
		);
		return;
	}
	if (!isObject(value)) {
		errors.push({
			row: -1,
			field,
			message: `must be an array of 1 to ${SPECIALIST_SEAT_CAP} roster ids or a non-empty map of lens names to 1 to ${SPECIALIST_SEAT_CAP} roster ids`,
		});
		return;
	}

	const beforeUnknown = errors.length;
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string" || !lensSeatsKeys.has(key)) {
			errors.push({
				row: -1,
				field: `${field}.${String(key)}`,
				message: 'must be "default" or a shipped specialist lens',
			});
		}
	}
	for (
		let prototype = Object.getPrototypeOf(value);
		prototype !== null && prototype !== Object.prototype;
		prototype = Object.getPrototypeOf(prototype)
	) {
		for (const key of Reflect.ownKeys(prototype)) {
			if (typeof key !== "string" || !lensSeatsKeys.has(key)) {
				errors.push({
					row: -1,
					field: `${field}.${String(key)}`,
					message: 'must be "default" or a shipped specialist lens',
				});
			}
		}
	}

	let validKeyCount = 0;
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key === "string" && lensSeatsKeys.has(key)) {
			validKeyCount += 1;
			validateCappedSeatList(
				`${field}.${key}`,
				value[key],
				SPECIALIST_SEAT_CAP,
				rosterIds,
				errors,
			);
		}
	}
	if (validKeyCount === 0 && errors.length === beforeUnknown) {
		errors.push({
			row: -1,
			field,
			message: `must be an array of 1 to ${SPECIALIST_SEAT_CAP} roster ids or a non-empty map of lens names to 1 to ${SPECIALIST_SEAT_CAP} roster ids`,
		});
	}
}

export function validateConfig(document: unknown): ConfigResult {
	if (!isObject(document)) {
		return {
			ok: false,
			errors: [{ row: -1, field: "config", message: "must be an object" }],
		};
	}

	const errors: ConfigError[] = [];
	rejectUnknownFields(document, rootFields, -1, errors);
	const seenIds = new Set<string>();

	if (!Object.hasOwn(document, "roster")) {
		errors.push({ row: -1, field: "roster", message: "is required" });
	} else if (!Array.isArray(document.roster) || document.roster.length === 0) {
		errors.push({
			row: -1,
			field: "roster",
			message: "must be a non-empty array of roster rows",
		});
	} else {
		for (const [rowIndex, row] of document.roster.entries()) {
			if (!isObject(row)) {
				errors.push({
					row: rowIndex,
					field: `roster[${rowIndex}]`,
					message: "must be an object",
				});
				continue;
			}

			rejectUnknownFields(row, rosterFields, rowIndex, errors);

			const id = Object.hasOwn(row, "id") ? row.id : undefined;
			const provider = Object.hasOwn(row, "provider")
				? row.provider
				: undefined;
			const model = Object.hasOwn(row, "model") ? row.model : undefined;
			const extraExtensionPaths = Object.hasOwn(row, "extraExtensionPaths")
				? row.extraExtensionPaths
				: undefined;

			if (!isNonEmptyString(id)) {
				errors.push({
					row: rowIndex,
					field: `roster[${rowIndex}].id`,
					message: "must be a non-empty string",
				});
			} else if (seenIds.has(id)) {
				errors.push({
					row: rowIndex,
					field: `roster[${rowIndex}].id`,
					message: `must be unique across the roster (duplicated id: "${id}")`,
				});
			} else {
				seenIds.add(id);
			}

			if (!isNonEmptyString(provider)) {
				errors.push({
					row: rowIndex,
					field: `roster[${rowIndex}].provider`,
					message: "must be a non-empty string",
				});
			}

			if (!isNonEmptyString(model)) {
				errors.push({
					row: rowIndex,
					field: `roster[${rowIndex}].model`,
					message: "must be a non-empty string",
				});
			}

			if (Object.hasOwn(row, "extraExtensionPaths")) {
				if (!Array.isArray(extraExtensionPaths)) {
					errors.push({
						row: rowIndex,
						field: `roster[${rowIndex}].extraExtensionPaths`,
						message: "must be an array of absolute paths",
					});
				} else {
					for (const [pathIndex, item] of extraExtensionPaths.entries()) {
						if (!isNonEmptyString(item) || !path.isAbsolute(item)) {
							errors.push({
								row: rowIndex,
								field: `roster[${rowIndex}].extraExtensionPaths[${pathIndex}]`,
								message: "must be a non-empty absolute path",
							});
						}
					}
				}
			}
		}
	}

	const rosterValid = errors.length === 0;
	if (!Object.hasOwn(document, "defaults")) {
		errors.push({ row: -1, field: "defaults", message: "is required" });
	} else if (!isObject(document.defaults)) {
		errors.push({ row: -1, field: "defaults", message: "must be an object" });
	} else {
		const defaults = document.defaults;
		rejectUnknownFields(defaults, defaultsFields, -1, errors);
		validateStringList(defaults, "seats", errors);
		// Only against a roster that is itself valid: a broken roster already
		// has its own error, and every seat would repeat it.
		if (rosterValid && Array.isArray(defaults.seats)) {
			defaults.seats.forEach((id, index) => {
				if (isNonEmptyString(id) && !seenIds.has(id)) {
					errors.push({
						row: -1,
						field: `defaults.seats[${index}]`,
						message: "must name a roster id",
					});
				}
			});
		}
		if (Object.hasOwn(defaults, "lenses")) {
			validateStringList(defaults, "lenses", errors);
		}

		if (Object.hasOwn(defaults, "lensSeats")) {
			validateLensSeats(defaults.lensSeats, seenIds, errors);
		}

		if (Object.hasOwn(defaults, "seatBudgetMs")) {
			if (!isSeatBudget(defaults.seatBudgetMs)) {
				errors.push({
					row: -1,
					field: "defaults.seatBudgetMs",
					message: "must be an integer from 1 through 2147483647",
				});
			}
		}

		if (Object.hasOwn(defaults, "verifySeats")) {
			validateCappedSeatList(
				"defaults.verifySeats",
				defaults.verifySeats,
				MAX_VERIFY_SEATS,
				seenIds,
				errors,
			);
		}

		if (Object.hasOwn(defaults, "consolidator")) {
			if (!isNonEmptyString(defaults.consolidator)) {
				errors.push({
					row: -1,
					field: "defaults.consolidator",
					message: "must be a non-empty string",
				});
			} else if (!seenIds.has(defaults.consolidator)) {
				errors.push({
					row: -1,
					field: "defaults.consolidator",
					message: "must name a roster id",
				});
			}
		}

		if (
			Object.hasOwn(defaults, "prComment") &&
			!PR_COMMENT_MODES.includes(defaults.prComment as PrCommentMode)
		) {
			errors.push({
				row: -1,
				field: "defaults.prComment",
				message: 'must be "auto" or "ownerApproved"',
			});
		}
	}

	if (errors.length > 0) {
		return { ok: false, errors };
	}

	const defaultsRecord = document.defaults as Record<string, unknown>;
	const configDefaults: ConfigDefaults = {
		seats: defaultsRecord.seats as string[],
	};
	if (Object.hasOwn(defaultsRecord, "lenses")) {
		configDefaults.lenses = defaultsRecord.lenses as string[];
	}
	if (Object.hasOwn(defaultsRecord, "lensSeats")) {
		const rawLensSeats = defaultsRecord.lensSeats;
		if (Array.isArray(rawLensSeats)) {
			configDefaults.lensSeats = [...(rawLensSeats as string[])];
		} else {
			const map = rawLensSeats as Record<string, string[]>;
			const copy: Record<string, string[]> = {};
			for (const key of Object.getOwnPropertyNames(map)) {
				copy[key] = [...(map[key] as string[])];
			}
			configDefaults.lensSeats = copy;
		}
	}
	if (Object.hasOwn(defaultsRecord, "seatBudgetMs")) {
		configDefaults.seatBudgetMs = defaultsRecord.seatBudgetMs as number;
	}
	if (Object.hasOwn(defaultsRecord, "verifySeats")) {
		configDefaults.verifySeats = defaultsRecord.verifySeats as string[];
	}
	if (Object.hasOwn(defaultsRecord, "prComment")) {
		configDefaults.prComment = defaultsRecord.prComment as PrCommentMode;
	}
	if (Object.hasOwn(defaultsRecord, "consolidator")) {
		configDefaults.consolidator = defaultsRecord.consolidator as string;
	}

	const config: Config = {
		roster: (document.roster as unknown[]).map((row) => {
			const rosterRow = row as Record<string, unknown>;
			const result: RosterRow = {
				id: rosterRow.id as string,
				provider: rosterRow.provider as string,
				model: rosterRow.model as string,
			};
			if (Object.hasOwn(rosterRow, "extraExtensionPaths")) {
				result.extraExtensionPaths = rosterRow.extraExtensionPaths as string[];
			}
			return result;
		}),
		defaults: configDefaults,
	};

	return { ok: true, config };
}
