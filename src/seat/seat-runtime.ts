/**
 * One place that decides whether a seat's exact `provider/model` is usable.
 * Readiness and the seat run both call it, so the two cannot disagree again.
 *
 * A Pi extension's `registerProvider` does not touch any model runtime. The
 * resource loader queues the registration, and Pi's public
 * `createAgentSessionServices` loads the extensions and then drains every
 * queue (by name, native, and virtual models where the SDK has them) into the
 * runtime. Only after that can the model and its auth be resolved.
 */

/** Bounded wait when refreshing a provider's remote model catalog from pi.dev. */
export const MODEL_CATALOG_REFRESH_TIMEOUT_MS = 5_000;

export type SeatModelRuntime = {
	getModel: (provider: string, model: string) => unknown;
	/** The registered provider, used to see whether it has its own check. */
	getProvider?: (
		provider: string,
	) => { auth?: { apiKey?: { check?: unknown } } } | undefined;
	/**
	 * The providers that extensions registered into this runtime. The runtime
	 * is fresh per call, so these are exactly the row's own extensions'.
	 */
	getRegisteredProviderIds?: () => readonly string[];
	/**
	 * Runs the provider's own auth `check` when it defines one. It reads the
	 * process environment only: Pi gives it no environment override.
	 */
	checkAuth: (provider: string) => Promise<unknown>;
	getAuth: (
		providerOrModel: unknown,
		overrides?: { env: Record<string, string> },
	) => Promise<unknown>;
	/** Refreshes provider catalogs (respecting `PI_OFFLINE` when `allowNetwork` is omitted). */
	refresh?: (options?: {
		providers?: readonly string[];
		allowNetwork?: boolean;
		force?: boolean;
		signal?: AbortSignal;
	}) => Promise<unknown>;
	settleCredentialWrites?: () => Promise<void>;
};

export type SeatResourceLoader = {
	getExtensions: () => { errors: Array<{ path: string; error: string }> };
};

export type SeatServices = {
	modelRuntime: SeatModelRuntime;
	resourceLoader: SeatResourceLoader;
	settingsManager: unknown;
	diagnostics: Array<{ type: string; message: string }>;
};

export type SeatServicesSdk = {
	SettingsManager: { inMemory: (settings?: unknown) => unknown };
	createAgentSessionServices: (options: {
		cwd: string;
		agentDir: string;
		settingsManager: unknown;
		resourceLoaderOptions: Record<string, unknown>;
		modelRuntime?: unknown;
	}) => Promise<SeatServices>;
};

/** Every ambient resource is suppressed; only named extensions load. */
export const ISOLATED_LOADER_OPTIONS = {
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
} as const;

/** An extension that failed to load or to register what it declared. */
export type ExtensionFailure = { extension: string; message: string };

export type SeatRuntimeInput = {
	sdk: SeatServicesSdk;
	cwd: string;
	agentDir: string;
	provider: string;
	model: string;
	extensionPaths: readonly string[];
	/** Seat-only loader options, such as the system prompt and the guard. */
	loaderOptions?: Record<string, unknown>;
	/** Environment overrides for request-auth resolution. */
	authEnv?: Record<string, string>;
};

export type SeatRuntime = {
	services: SeatServices;
	/** The resolved Pi model, or undefined when the runtime has none. */
	model: unknown;
	/** True only when the provider's own check and request auth both pass. */
	authenticated: boolean;
	/** Why auth could not be decided, when the check or resolution threw. */
	authError?: string;
	extensionFailures: ExtensionFailure[];
};

const REGISTRATION_ERROR = /^Extension "(.+)" error: ([\s\S]*)$/;

export function extensionFailures(services: SeatServices): ExtensionFailure[] {
	const failures: ExtensionFailure[] = services.resourceLoader
		.getExtensions()
		.errors.map((entry) => ({ extension: entry.path, message: entry.error }));
	for (const diagnostic of services.diagnostics) {
		if (diagnostic.type !== "error") {
			continue;
		}
		const match = REGISTRATION_ERROR.exec(diagnostic.message);
		failures.push(
			match
				? { extension: match[1], message: match[2] }
				: { extension: "<unknown>", message: diagnostic.message },
		);
	}
	return failures;
}

/**
 * A fresh runtime and loader with every ambient resource suppressed and
 * exactly `extensionPaths` loaded, with every provider they registered
 * applied. A seat, readiness and `review-panel models` all load extensions
 * through this one call.
 */
export function createIsolatedServices(input: {
	sdk: SeatServicesSdk;
	cwd: string;
	agentDir: string;
	extensionPaths: readonly string[];
	loaderOptions?: Record<string, unknown>;
	/** A runtime the caller made; by default the SDK makes one. */
	modelRuntime?: unknown;
}): Promise<SeatServices> {
	return input.sdk.createAgentSessionServices({
		...(input.modelRuntime === undefined
			? {}
			: { modelRuntime: input.modelRuntime }),
		cwd: input.cwd,
		agentDir: input.agentDir,
		settingsManager: input.sdk.SettingsManager.inMemory({}),
		resourceLoaderOptions: {
			...input.loaderOptions,
			...ISOLATED_LOADER_OPTIONS,
			additionalExtensionPaths: [...input.extensionPaths],
		},
	});
}

/**
 * Creates a fresh runtime and loader, loads exactly `extensionPaths`, applies
 * every provider those extensions registered, and only then resolves the
 * model and auth. Each call is independent, so one row's extension can never
 * make another row's provider visible.
 */
export async function resolveSeatRuntime(
	input: SeatRuntimeInput,
): Promise<SeatRuntime> {
	const services = await createIsolatedServices(input);
	const runtime = services.modelRuntime;
	let model = runtime.getModel(input.provider, input.model);
	if (
		model === undefined &&
		runtime.refresh !== undefined &&
		(runtime.getProvider === undefined ||
			runtime.getProvider(input.provider) !== undefined)
	) {
		try {
			// Cache miss: ask pi.dev for this provider's latest catalog (respecting
			// PI_OFFLINE and persisting to <agentDir>/models-store.json), so newly
			// published models work without reinstalling the package.
			await runtime.refresh({
				providers: [input.provider],
				force: true,
				signal: AbortSignal.timeout(MODEL_CATALOG_REFRESH_TIMEOUT_MS),
			});
			await runtime.settleCredentialWrites?.();
		} catch {
			// A failed or timed-out catalog refresh leaves model undefined for
			// the normal remediation path.
		}
		model = runtime.getModel(input.provider, input.model);
	}
	let authenticated = false;
	let authError: string | undefined;
	try {
		authenticated =
			(await providerCheckPasses(runtime, input.provider)) &&
			(await runtime.getAuth(
				model ?? input.provider,
				input.authEnv === undefined ? undefined : { env: input.authEnv },
			)) !== undefined;
	} catch (error) {
		// A check or resolution that throws (for example a provider CLI that is
		// missing) is an auth failure; the model and the extension failures
		// found by this load still stand.
		authError = error instanceof Error ? error.message : String(error);
	}
	return {
		services,
		model,
		authenticated,
		...(authError === undefined ? {} : { authError }),
		extensionFailures: extensionFailures(services),
	};
}

/**
 * `getAuth` resolves request credentials but never runs a provider's own
 * `check` (for example "is the Claude Code CLI logged in"), so a provider
 * that one of the row's own extensions registered must also pass `checkAuth`
 * when it defines a check. Every other provider, including a built-in that no
 * row extension re-registered, is decided by `getAuth` alone, which honours
 * the caller's environment overrides. Such a built-in must not go through
 * `checkAuth`: Pi gives it a composed check as soon as `models.json` has any
 * entry for it, and that check reads only the process environment. A built-in
 * that a row extension re-registers by name (an auth extension, for example)
 * counts as an extension provider and does go through `checkAuth`, so its
 * readiness reads the process environment, not `input.authEnv`; production
 * passes the process environment. When the runtime cannot show
 * which provider extensions registered or whether it has a check,
 * `checkAuth` runs.
 */
async function providerCheckPasses(
	runtime: SeatModelRuntime,
	provider: string,
): Promise<boolean> {
	if (
		runtime.getRegisteredProviderIds !== undefined &&
		!runtime.getRegisteredProviderIds().includes(provider)
	) {
		return true;
	}
	if (
		runtime.getProvider !== undefined &&
		typeof runtime.getProvider(provider)?.auth?.apiKey?.check !== "function"
	) {
		return true;
	}
	return (await runtime.checkAuth(provider)) !== undefined;
}
