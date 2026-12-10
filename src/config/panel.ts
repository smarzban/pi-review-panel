import type { PlannedSeat } from "../run/types.js";
import {
	HOLISTIC_LENS,
	SHIPPED_LENSES,
	SPECIALIST_SEAT_CAP,
} from "./lenses.js";
import {
	type Config,
	LENS_SEATS_DEFAULT_KEY,
	type LensSeatsConfig,
	type RosterRow,
} from "./schema.js";

/**
 * Hard panel cap: the fully expanded panel is 1 through MAX_REVIEW_SEATS seats.
 * Defined here so the Panel Resolver owns the bound.
 */
export const MAX_REVIEW_SEATS = 16;

export type ResolvePanelInput = {
	/** Already shape-validated; this module does the semantic resolution. */
	config: Config;
	/** The package-owned lens table (loadLensTable output). */
	lensTable: Map<string, string>;
	/** Optional caller seat-alias selection; replaces only the seats dimension. */
	seats?: string[];
	/** Optional caller specialist extras; added to config always-on extras. */
	lenses?: string[];
};

const SHIPPED_LENS_SET = new Set<string>(SHIPPED_LENSES);

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validate a supplied dimension: non-empty array of non-empty strings.
 * Empty supplied arrays refuse.
 */
function assertSupplied(
	values: readonly string[],
	label: "Seats" | "Lenses",
): void {
	if (values.length === 0) {
		throw new Error(
			`Supplied ${label.toLowerCase()} must be a non-empty array of non-empty strings`,
		);
	}
}

/**
 * Resolve one seat dimension against the roster. Every alias must be a real
 * roster id, looked up through a Map (prototype-safe), and no alias may repeat.
 */
function resolveSeatAliases(
	aliases: readonly string[],
	rosterById: Map<string, RosterRow>,
): string[] {
	for (const [index, alias] of aliases.entries()) {
		if (!isNonEmptyString(alias)) {
			throw new Error(
				`Seat alias at index ${index} must be a non-empty string`,
			);
		}
	}

	const seen = new Set<string>();
	for (const alias of aliases) {
		if (seen.has(alias)) {
			throw new Error(`Duplicate seat alias "${alias}"`);
		}
		seen.add(alias);
		if (!rosterById.has(alias)) {
			throw new Error(`Unknown seat alias "${alias}"`);
		}
	}

	return [...aliases];
}

const LENS_SEAT_MAP_KEYS = new Set<string>([
	LENS_SEATS_DEFAULT_KEY,
	...SHIPPED_LENSES,
]);

function resolveCappedSeatList(
	aliases: unknown,
	label: string,
	rosterById: Map<string, RosterRow>,
): string[] {
	if (
		!Array.isArray(aliases) ||
		aliases.length === 0 ||
		aliases.length > SPECIALIST_SEAT_CAP
	) {
		const count = Array.isArray(aliases)
			? `${aliases.length} seats`
			: "non-array";
		throw new Error(
			`${label} selects ${count}; expected 1 to ${SPECIALIST_SEAT_CAP}`,
		);
	}
	return resolveSeatAliases(aliases as readonly string[], rosterById);
}

/**
 * Resolve optional `defaults.lensSeats` (an array of 1..SPECIALIST_SEAT_CAP
 * roster ids, or a non-empty map from shipped specialist lens / `"default"` to
 * 1..SPECIALIST_SEAT_CAP roster ids) into a prototype-safe lookup.
 */
export function resolveLensSeatPlan(
	lensSeats: LensSeatsConfig,
	rosterById: Map<string, RosterRow>,
): (lens: string, fallback: readonly string[]) => string[] {
	if (Array.isArray(lensSeats)) {
		const resolved = resolveCappedSeatList(
			lensSeats,
			"defaults.lensSeats",
			rosterById,
		);
		return () => resolved;
	}
	if (typeof lensSeats !== "object" || lensSeats === null) {
		throw new Error(
			"defaults.lensSeats must be an array or map of lens names to seats",
		);
	}
	for (const key of Reflect.ownKeys(lensSeats)) {
		if (typeof key !== "string" || !LENS_SEAT_MAP_KEYS.has(key)) {
			throw new Error(`Unknown lens "${String(key)}" in defaults.lensSeats`);
		}
	}
	for (
		let prototype = Object.getPrototypeOf(lensSeats);
		prototype !== null && prototype !== Object.prototype;
		prototype = Object.getPrototypeOf(prototype)
	) {
		for (const key of Reflect.ownKeys(prototype)) {
			if (typeof key !== "string" || !LENS_SEAT_MAP_KEYS.has(key)) {
				throw new Error(`Unknown lens "${String(key)}" in defaults.lensSeats`);
			}
		}
	}
	const ownKeys = Reflect.ownKeys(lensSeats).filter(
		(key): key is string => typeof key === "string",
	);
	if (ownKeys.length === 0) {
		throw new Error(
			`defaults.lensSeats must list at least one lens or "${LENS_SEATS_DEFAULT_KEY}"`,
		);
	}
	const byLens = new Map<string, string[]>();
	for (const key of ownKeys) {
		byLens.set(
			key,
			resolveCappedSeatList(
				lensSeats[key],
				`defaults.lensSeats.${key}`,
				rosterById,
			),
		);
	}
	const defaultOverride = byLens.get(LENS_SEATS_DEFAULT_KEY);
	return (lens, fallback) =>
		byLens.get(lens) ?? defaultOverride ?? [...fallback];
}

/**
 * Resolve specialist extra names. Holistic is implicit and refused here.
 * An empty list is allowed for omitted config extras.
 */
function resolveExtraLensNames(
	names: readonly string[],
	lensTable: Map<string, string>,
): string[] {
	for (const [index, name] of names.entries()) {
		if (!isNonEmptyString(name)) {
			throw new Error(`Lens name at index ${index} must be a non-empty string`);
		}
	}

	const seen = new Set<string>();
	for (const name of names) {
		if (seen.has(name)) {
			throw new Error(`Duplicate lens "${name}"`);
		}
		seen.add(name);
		if (name === HOLISTIC_LENS) {
			throw new Error(
				`Lens "${name}" is implicit on every review and cannot be selected as an extra`,
			);
		}
		if (!lensTable.has(name)) {
			throw new Error(`Unknown lens "${name}"`);
		}
		if (!SHIPPED_LENS_SET.has(name)) {
			throw new Error(`Lens "${name}" is not a shipped specialist extra`);
		}
	}

	return [...names];
}

function planSeat(
	row: RosterRow,
	lens: string,
	lensPrompt: string,
): PlannedSeat {
	const seat: PlannedSeat = {
		rosterId: row.id,
		provider: row.provider,
		model: row.model,
		lens,
		lensPrompt,
	};
	if (row.extraExtensionPaths !== undefined) {
		seat.extraExtensionPaths = row.extraExtensionPaths;
	}
	return seat;
}

function requireRow(
	rosterById: Map<string, RosterRow>,
	alias: string,
): RosterRow {
	const row = rosterById.get(alias);
	if (row === undefined) {
		throw new Error(`Unknown seat alias "${alias}"`);
	}
	return row;
}

function requirePrompt(lensTable: Map<string, string>, lens: string): string {
	const prompt = lensTable.get(lens);
	if (prompt === undefined) {
		throw new Error(`Unknown lens "${lens}"`);
	}
	return prompt;
}

/**
 * Resolve the discovery panel.
 *
 * Holistic × selected seats is always planned first. Config `defaults.lenses`
 * and caller `lenses` are specialist extras only. Without a caller `seats`
 * override, each extra runs on `defaults.lensSeats` when set, otherwise on at
 * most SPECIALIST_SEAT_CAP default seats (the first N). When a caller supplies
 * `seats`, it wins for both holistic and specialist extras (capped at the first
 * SPECIALIST_SEAT_CAP). Caller extras add to config extras; a repeated name is
 * kept once, in first-seen order.
 *
 * All default dimensions are resolved before any caller override so a caller
 * override cannot hide an invalid default.
 */
export function resolvePanel({
	config,
	lensTable,
	seats,
	lenses,
}: ResolvePanelInput): PlannedSeat[] {
	const rosterById = new Map<string, RosterRow>();
	for (const row of config.roster) {
		rosterById.set(row.id, row);
	}

	const defaultSeats = resolveSeatAliases(config.defaults.seats, rosterById);
	const pickDefaultLensSeats =
		config.defaults.lensSeats === undefined
			? undefined
			: resolveLensSeatPlan(config.defaults.lensSeats, rosterById);
	const defaultExtras = resolveExtraLensNames(
		config.defaults.lenses ?? [],
		lensTable,
	);

	let selectedSeats = defaultSeats;
	if (seats !== undefined) {
		assertSupplied(seats, "Seats");
		selectedSeats = resolveSeatAliases(seats, rosterById);
	}

	let callerExtras: string[] = [];
	if (lenses !== undefined) {
		assertSupplied(lenses, "Lenses");
		callerExtras = resolveExtraLensNames(lenses, lensTable);
	}

	const extras: string[] = [];
	const seenExtra = new Set<string>();
	for (const name of [...defaultExtras, ...callerExtras]) {
		if (seenExtra.has(name)) {
			continue;
		}
		seenExtra.add(name);
		extras.push(name);
	}

	const holisticPrompt = requirePrompt(lensTable, HOLISTIC_LENS);
	const panel: PlannedSeat[] = [];
	for (const alias of selectedSeats) {
		panel.push(
			planSeat(requireRow(rosterById, alias), HOLISTIC_LENS, holisticPrompt),
		);
	}

	const fallbackSpecialistSeats = selectedSeats.slice(0, SPECIALIST_SEAT_CAP);
	for (const lens of extras) {
		const prompt = requirePrompt(lensTable, lens);
		const specialistSeats =
			seats !== undefined || pickDefaultLensSeats === undefined
				? fallbackSpecialistSeats
				: pickDefaultLensSeats(lens, fallbackSpecialistSeats);
		for (const alias of specialistSeats) {
			panel.push(planSeat(requireRow(rosterById, alias), lens, prompt));
		}
	}

	if (panel.length < 1 || panel.length > MAX_REVIEW_SEATS) {
		throw new Error(
			`Panel expands to ${panel.length} seats; expected between 1 and ${MAX_REVIEW_SEATS}`,
		);
	}

	const seenIdentities = new Set<string>();
	for (const seat of panel) {
		const identity = JSON.stringify([seat.provider, seat.model, seat.lens]);
		if (seenIdentities.has(identity)) {
			throw new Error(
				`Duplicate seat identity: provider "${seat.provider}", model "${seat.model}", lens "${seat.lens}"`,
			);
		}
		seenIdentities.add(identity);
	}

	return panel;
}
