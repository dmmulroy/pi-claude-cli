/**
 * Keeping the provider's model list: when the CLI is asked again, and what a
 * new answer may change.
 *
 * Claude Code builds the list it reports from caches it refreshes in the
 * background: its served model catalogue, keyed per account, and per-version
 * client data. An answer given before those caches are filled is Claude
 * Code's compiled-in picker: 4 models where the account has 14 (2.1.329
 * right after `claude update`). A process that is killed before its
 * background fetch lands leaves the caches as they were, so the next answer
 * is short too. And after a failed fetch Claude Code holds off fetching again
 * for up to an hour.
 *
 * So a refresh asks a second time whenever the first answer could be one of
 * those: on a new CLI version, without a stored list, or when the answer
 * changes the list. The probe lets each process exit on its own, so the
 * second process answers from what the first one fetched. A model the CLI
 * leaves out stays listed for {@link MISSING_MODEL_GRACE_MILLIS} after it
 * was first left out, and the list is asked for again once that has passed;
 * only an answer that still leaves it out then removes it. A model the CLI
 * adds is listed at once.
 *
 * Pure and free of Effect imports: `index.ts` loads this at pi start.
 */

import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  builtinProviderModels,
  type CatalogueModel,
  type CliAccountModel,
  type ProviderModel,
  providerModelsForAccount,
  providerModelsFromStore,
} from "./account-models.ts";

/** How long a list the CLI reported is served before the CLI is asked again. */
export const ACCOUNT_MODELS_TTL_MILLIS = 24 * 60 * 60 * 1000;

/**
 * How long a model the CLI stops reporting stays listed.
 *
 * Longer than Claude Code's own wait before it fetches a failed model
 * catalogue again (at most an hour) and than the time its cached catalogue
 * is served (an hour), so a model is removed only once the CLI has had the
 * chance to fetch the account's list afresh.
 */
export const MISSING_MODEL_GRACE_MILLIS = 2 * 60 * 60 * 1000;

/**
 * What the stored list's tag records, in the store's `etag` field: the CLI
 * version that produced the list, and since when each model the CLI has
 * stopped reporting has been missing from its answers.
 */
export interface ModelListTag {
  readonly cliVersion: string;
  /** Model id to the first time an answer left it out, in epoch milliseconds. */
  readonly missingSince: ReadonlyMap<string, number>;
}

const TAG_PREFIX = "claude-code/";
const MISSING_FIELD = " missing=";

/**
 * The store's tag for a list: `claude-code/<version>`, followed by
 * ` missing=<id>@<since>,…` while models the CLI left out are kept.
 */
export function formatModelListTag(tag: ModelListTag): string {
  const missing = [...tag.missingSince].map(([id, since]) => `${encodeURIComponent(id)}@${since}`);
  return `${TAG_PREFIX}${tag.cliVersion}${missing.length > 0 ? `${MISSING_FIELD}${missing.join(",")}` : ""}`;
}

/**
 * Read a stored list's tag.
 *
 * @returns undefined for a tag this provider did not write, or one it can no
 *   longer read: the list is then treated as produced by an unknown CLI
 *   version (so it is asked for again), with no model kept as missing.
 */
export function parseModelListTag(etag: string | undefined): ModelListTag | undefined {
  if (etag === undefined || !etag.startsWith(TAG_PREFIX)) return undefined;
  const [cliVersion, missingField, ...rest] = etag.slice(TAG_PREFIX.length).split(MISSING_FIELD);
  if (cliVersion === undefined || cliVersion.length === 0 || /\s/.test(cliVersion))
    return undefined;
  if (rest.length > 0) return undefined;
  const missingSince = new Map<string, number>();
  for (const entry of missingField === undefined ? [] : missingField.split(",")) {
    const match = /^([^@\s]+)@(\d+)$/.exec(entry);
    if (match === null) return undefined;
    let id: string;
    try {
      id = decodeURIComponent(match[1]);
    } catch {
      return undefined;
    }
    missingSince.set(id, Number(match[2]));
  }
  return { cliVersion, missingSince };
}

/** The provider's models, with the ones kept while the CLI leaves them out. */
export interface AccountModelList {
  readonly models: ProviderModel[];
  /** Listed models the CLI's latest answer left out, to when it first did. */
  readonly missingSince: ReadonlyMap<string, number>;
}

/**
 * The list after the CLI's latest answer: every model it reported, then
 * every earlier model it left out for less than
 * {@link MISSING_MODEL_GRACE_MILLIS}. A model it reports again is no longer
 * missing.
 */
export function reconcileAccountModels(
  previous: AccountModelList | undefined,
  answered: ReadonlyArray<ProviderModel>,
  nowMillis: number,
): AccountModelList {
  const reported = new Set(answered.map((model) => model.id));
  const missingSince = new Map<string, number>();
  const kept = (previous?.models ?? []).filter((model) => {
    if (reported.has(model.id)) return false;
    const since = previous?.missingSince.get(model.id) ?? nowMillis;
    // A time in the future is not evidence of anything: start counting now.
    const from = since > nowMillis ? nowMillis : since;
    if (nowMillis - from >= MISSING_MODEL_GRACE_MILLIS) return false;
    missingSince.set(model.id, from);
    return true;
  });
  return { models: [...answered, ...kept], missingSince };
}

/** The list pi persisted for the provider, as a refresh reads it. */
interface StoredModelList extends AccountModelList {
  readonly checkedAt: number | undefined;
  readonly cliVersion: string | undefined;
}

function storedModelList(
  catalogue: ReadonlyArray<CatalogueModel>,
  stored: ModelRefreshContext["stored"],
): StoredModelList | undefined {
  const models = providerModelsFromStore(catalogue, stored);
  if (models === undefined) return undefined;
  const tag = parseModelListTag(stored?.etag);
  const listed = new Set(models.map((model) => model.id));
  return {
    models,
    missingSince: new Map([...(tag?.missingSince ?? [])].filter(([id]) => listed.has(id))),
    checkedAt: stored?.checkedAt,
    cliVersion: tag?.cliVersion,
  };
}

/**
 * True while a stored list may be served without asking the CLI: the
 * installed CLI produced it, less than a day ago, and no model it kept as
 * missing has reached the end of its grace.
 */
export function isStoredModelListFresh(
  stored: {
    readonly checkedAt: number | undefined;
    readonly cliVersion: string | undefined;
    readonly missingSince: ReadonlyMap<string, number>;
  },
  cliVersion: string,
  nowMillis: number,
): boolean {
  const { checkedAt } = stored;
  return (
    stored.cliVersion === cliVersion &&
    typeof checkedAt === "number" &&
    nowMillis >= checkedAt &&
    nowMillis - checkedAt < ACCOUNT_MODELS_TTL_MILLIS &&
    [...stored.missingSince.values()].every(
      (since) => nowMillis - since < MISSING_MODEL_GRACE_MILLIS,
    )
  );
}

const sameModelIds = (a: ReadonlyArray<ProviderModel>, b: ReadonlyArray<ProviderModel>) => {
  const ids = new Set(a.map((model) => model.id));
  return ids.size === new Set(b.map((model) => model.id)).size && b.every((m) => ids.has(m.id));
};

/** The provider, api and base-url id the persisted models are recorded under. */
const PROVIDER_ID = "pi-claude-cli";

/** What a model refresh needs from pi; a subset, so tests can supply it. */
export type ModelRefreshContext = Pick<
  RefreshModelsContext,
  "allowNetwork" | "force" | "signal" | "stored" | "publish"
>;

/** What a refresh asks the installed CLI. */
export interface AccountModelsProbe {
  /** The CLI's version, or undefined when there is no usable CLI. */
  readonly version: (signal: AbortSignal) => Promise<string | undefined>;
  /**
   * The models the account offers, as one CLI process reports them. The
   * process has ended when the promise settles.
   */
  readonly models: (signal: AbortSignal) => Promise<ReadonlyArray<CliAccountModel>>;
}

/** A refresh's list, and where it came from. */
export interface ModelRefreshResult extends AccountModelList {
  /**
   * `cli` when the CLI was just asked; `stored` for the list an earlier
   * refresh persisted (still fresh, or the CLI could not be asked); `builtin`
   * for pi's whole Anthropic catalogue, when there is neither.
   */
  readonly source: "cli" | "stored" | "builtin";
}

/**
 * How long an unforced network refresh waits before it probes the CLI.
 *
 * pi starts that refresh without awaiting it, right as it starts (RPC) or has
 * drawn its UI (interactive). The probe's first step loads Effect through
 * pi's TypeScript loader, which blocks pi's event loop for ~120ms, so probing
 * at once delayed pi's first RPC reply and its first keystrokes. Waiting keeps
 * the refresh pending, so its `publish` stays valid: pi aborts a refresh's
 * signal once the refresh settles, and drops a later publish. pi's 15s refresh
 * timeout leaves room for the wait and two probes.
 */
export const NETWORK_REFRESH_DELAY_MS = 2_000;

/** Resolves after `ms`, or as soon as `signal` aborts. Never rejects. */
export function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Build the provider's `refreshModels` for pi 1.x.
 *
 * The list is the account's, as the CLI reports it, joined with pi's
 * catalogue. pi persists it, so a session starts from the stored list
 * without launching anything. The CLI is asked again once the stored list is
 * a day old, the installed CLI is not the version that produced it, a model
 * kept as missing reaches the end of its grace, or pi forces a refresh.
 * Whenever the CLI cannot be asked or names no model, the stored list is
 * kept, and without one the whole built-in catalogue is.
 */
export function createModelRefresh(
  catalogue: ReadonlyArray<CatalogueModel>,
  probe: AccountModelsProbe,
  now: () => number = Date.now,
  delay: (signal: AbortSignal) => Promise<void> = async () => {},
): (context: ModelRefreshContext) => Promise<ModelRefreshResult> {
  return async (context) => {
    const stored = storedModelList(catalogue, context.stored);
    const fallback: ModelRefreshResult =
      stored === undefined
        ? { models: builtinProviderModels(catalogue), missingSince: new Map(), source: "builtin" }
        : { models: stored.models, missingSince: stored.missingSince, source: "stored" };
    if (!context.allowNetwork) return fallback;
    // Only pi's own refreshes wait; one the user asked for probes at once.
    if (context.force !== true) {
      await delay(context.signal);
      if (context.signal.aborted) return fallback;
    }
    try {
      const cliVersion = await probe.version(context.signal);
      // No CLI to ask; a call would report the missing CLI itself.
      if (cliVersion === undefined) return fallback;
      if (
        stored !== undefined &&
        context.force !== true &&
        isStoredModelListFresh(stored, cliVersion, now())
      )
        return fallback;
      const ask = async () =>
        providerModelsForAccount(catalogue, await probe.models(context.signal));
      const first = await ask();
      if (first === undefined) return fallback;
      // An answer that may predate the CLI's background fetch is asked for
      // again, from a new process that starts from what the first fetched.
      const confirmed =
        stored !== undefined &&
        stored.cliVersion === cliVersion &&
        sameModelIds(first, stored.models);
      const answered = confirmed ? first : ((await ask()) ?? first);
      const list = reconcileAccountModels(stored, answered, now());
      await context.publish({
        persist: {
          models: list.models.map((model) => ({
            ...model,
            api: PROVIDER_ID,
            provider: PROVIDER_ID,
            baseUrl: PROVIDER_ID,
          })),
          checkedAt: now(),
          etag: formatModelListTag({ cliVersion, missingSince: list.missingSince }),
        },
      });
      return { ...list, source: "cli" };
    } catch {
      return fallback;
    }
  };
}

/**
 * What `/pi-claude-cli-models` tells the user about the refresh it ran.
 *
 * @param result - The list the refresh published; undefined when it
 *   published none.
 * @param error - What pi reported for the provider's refresh, if it failed.
 */
export function describeModelRefresh(
  result: ModelRefreshResult | undefined,
  error: Error | undefined,
): { readonly level: "info" | "warning" | "error"; readonly message: string } {
  if (error !== undefined)
    return {
      level: "error",
      message: `The pi-claude-cli model list was not refreshed: ${error.message}`,
    };
  if (result === undefined || result.source !== "cli")
    return {
      level: "warning",
      message:
        "Claude Code could not be asked for your account's models; pi-claude-cli keeps the list it had. `/pi-claude-cli-status` shows what it finds.",
    };
  const missing = [...result.missingSince.keys()];
  const reported = result.models.length - missing.length;
  const summary = `pi-claude-cli lists ${reported} ${reported === 1 ? "model" : "models"} from Claude Code.`;
  if (missing.length === 0) return { level: "info", message: summary };
  const hours = MISSING_MODEL_GRACE_MILLIS / (60 * 60 * 1000);
  return {
    level: "info",
    message: `${summary} Claude Code left out ${missing.join(", ")}, which ${missing.length === 1 ? "stays" : "stay"} listed until ${missing.length === 1 ? "it has" : "they have"} been missing for ${hours} hours.`,
  };
}
