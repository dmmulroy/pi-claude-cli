import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  builtinProviderModels,
  type CliAccountModel,
  providerModelsForAccount,
} from "../src/account-models";
import {
  ACCOUNT_MODELS_TTL_MILLIS,
  createModelRefresh,
  describeModelRefresh,
  formatModelListTag,
  isStoredModelListFresh,
  MISSING_MODEL_GRACE_MILLIS,
  type ModelRefreshContext,
  parseModelListTag,
  reconcileAccountModels,
  waitUnlessAborted,
} from "../src/model-refresh";
import { account, catalogue, catalogueModel, ids } from "./model-fixtures";

const now = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const VERSION = "2.1.299";
const builtinIds = ids(builtinProviderModels(catalogue));
const accountModels = providerModelsForAccount(catalogue, account)!;
const accountIds = ids(accountModels);

const tag = (cliVersion: string, missingSince: Record<string, number> = {}) =>
  formatModelListTag({ cliVersion, missingSince: new Map(Object.entries(missingSince)) });

/** What pi persists for a list: the provider's models, tagged. */
const persisted = (models: ReadonlyArray<{ id: string }>): Model<Api>[] =>
  builtinProviderModels(models.map((model) => catalogueModel(model.id))).map((model) => ({
    ...model,
    api: "pi-claude-cli",
    provider: "pi-claude-cli",
    baseUrl: "pi-claude-cli",
  }));

/** A stored entry as an earlier refresh left it; by default the account's list. */
const storedEntry = (
  checkedAt: number,
  version = VERSION,
  models: ReadonlyArray<{ id: string }> = accountModels,
  missingSince: Record<string, number> = {},
) => ({ checkedAt, etag: tag(version, missingSince), models: persisted(models) });

/** A CLI of `version` reporting `models`; both calls are spies. */
const cli = (
  models: () => Promise<ReadonlyArray<CliAccountModel>> = async () => account,
  version: string | undefined = VERSION,
) => ({
  version: vi.fn(async () => version),
  models: vi.fn(models),
});

/** A CLI that gives `answers` in turn, then repeats the last. */
const answering = (...answers: ReadonlyArray<ReadonlyArray<CliAccountModel>>) => {
  const queue = [...answers];
  return cli(async () => (queue.length > 1 ? queue.shift()! : queue[0]));
};

const context = (overrides: Partial<ModelRefreshContext> = {}) => {
  const publish = vi.fn<ModelRefreshContext["publish"]>(async () => true);
  const ctx: ModelRefreshContext = {
    allowNetwork: true,
    signal: new AbortController().signal,
    publish,
    ...overrides,
  };
  return Object.assign(ctx, { publish });
};

/** Claude Code's compiled-in picker, as 2.1.329 answered right after an update. */
const compiledPicker: CliAccountModel[] = [
  { value: "default", resolvedModel: "claude-opus-5-5" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5" },
];

describe("the stored list's tag", () => {
  it("records the CLI version, and the models kept as missing", () => {
    expect(tag("2.1.299")).toBe("claude-code/2.1.299");
    const written = tag("2.1.329", { "claude-fable-5-1": now, "claude-opus-4-8": now - 1 });
    expect(written).toBe(
      `claude-code/2.1.329 missing=claude-fable-5-1@${now},claude-opus-4-8@${now - 1}`,
    );
    expect(parseModelListTag(written)).toEqual({
      cliVersion: "2.1.329",
      missingSince: new Map([
        ["claude-fable-5-1", now],
        ["claude-opus-4-8", now - 1],
      ]),
    });
  });

  it("reads a tag written before models were kept as missing", () => {
    expect(parseModelListTag("claude-code/2.1.299")).toEqual({
      cliVersion: "2.1.299",
      missingSince: new Map(),
    });
  });

  it("escapes an id that would break the tag", () => {
    const odd = "claude odd@1,2 missing=x";
    const written = tag("2.1.299", { [odd]: 5 });
    expect(parseModelListTag(written)?.missingSince).toEqual(new Map([[odd, 5]]));
  });

  it("is unreadable when someone else wrote it, or it is damaged", () => {
    for (const etag of [
      undefined,
      "",
      '"abc123"',
      "claude-code/",
      "claude-code/2.1 .299",
      "claude-code/2.1.299 missing=",
      "claude-code/2.1.299 missing=claude-x",
      "claude-code/2.1.299 missing=claude-x@soon",
      "claude-code/2.1.299 missing=%E0%A4%A@1",
      "claude-code/2.1.299 missing=a@1 missing=b@2",
    ])
      expect(parseModelListTag(etag), String(etag)).toBeUndefined();
  });
});

describe("reconcileAccountModels", () => {
  const models = (...names: string[]) =>
    builtinProviderModels(names.map((id) => catalogueModel(id)));
  const missing = (entries: Record<string, number>) => new Map(Object.entries(entries));

  it("is the answer when there was no list", () => {
    expect(reconcileAccountModels(undefined, models("claude-a"), now)).toEqual({
      models: models("claude-a"),
      missingSince: new Map(),
    });
  });

  it("keeps a model the answer leaves out, from the time it first did", () => {
    const first = reconcileAccountModels(
      { models: models("claude-a", "claude-b"), missingSince: new Map() },
      models("claude-a"),
      now,
    );
    expect(ids(first.models)).toEqual(["claude-a", "claude-b"]);
    expect(first.missingSince).toEqual(missing({ "claude-b": now }));

    const later = reconcileAccountModels(first, models("claude-a"), now + HOUR);
    expect(ids(later.models)).toEqual(["claude-a", "claude-b"]);
    expect(later.missingSince).toEqual(missing({ "claude-b": now }));
  });

  it("removes it once it has been missing for the grace", () => {
    const list = {
      models: models("claude-a", "claude-b"),
      missingSince: missing({ "claude-b": now - MISSING_MODEL_GRACE_MILLIS }),
    };
    expect(reconcileAccountModels(list, models("claude-a"), now)).toEqual({
      models: models("claude-a"),
      missingSince: new Map(),
    });
  });

  it("forgets that a model was missing once the CLI reports it again", () => {
    const list = {
      models: models("claude-a", "claude-b"),
      missingSince: missing({ "claude-b": now - HOUR }),
    };
    expect(reconcileAccountModels(list, models("claude-b", "claude-c"), now)).toEqual({
      models: models("claude-b", "claude-c", "claude-a"),
      missingSince: missing({ "claude-a": now }),
    });
  });

  it("counts from now for a time in the future", () => {
    const list = {
      models: models("claude-a", "claude-b"),
      missingSince: missing({ "claude-b": now + 10 * MISSING_MODEL_GRACE_MILLIS }),
    };
    expect(reconcileAccountModels(list, models("claude-a"), now).missingSince).toEqual(
      missing({ "claude-b": now }),
    );
  });
});

describe("isStoredModelListFresh", () => {
  const list = (checkedAt: number | undefined, missingSince: Record<string, number> = {}) => ({
    checkedAt,
    cliVersion: VERSION,
    missingSince: new Map(Object.entries(missingSince)),
  });

  it("is fresh within a day of the last check, from the same CLI", () => {
    expect(isStoredModelListFresh(list(now - 1000), VERSION, now)).toBe(true);
    expect(isStoredModelListFresh(list(now - ACCOUNT_MODELS_TTL_MILLIS), VERSION, now)).toBe(false);
    expect(isStoredModelListFresh(list(now - 1000), "2.1.300", now)).toBe(false);
  });

  it("is stale without a check time, or with one from the future", () => {
    expect(isStoredModelListFresh(list(undefined), VERSION, now)).toBe(false);
    expect(isStoredModelListFresh(list(now + 60_000), VERSION, now)).toBe(false);
  });

  it("is stale once a model kept as missing reaches the end of its grace", () => {
    const since = now - MISSING_MODEL_GRACE_MILLIS;
    expect(isStoredModelListFresh(list(now - 1000, { "claude-a": since + 1 }), VERSION, now)).toBe(
      true,
    );
    expect(isStoredModelListFresh(list(now - 1000, { "claude-a": since }), VERSION, now)).toBe(
      false,
    );
  });
});

describe("createModelRefresh", () => {
  it("asks the CLI, persists the account's models and returns them", async () => {
    const probe = cli();
    const ctx = context();
    const result = await createModelRefresh(catalogue, probe, () => now)(ctx);

    expect(result.source).toBe("cli");
    expect(ids(result.models)).toEqual(accountIds);
    expect(probe.models).toHaveBeenCalledWith(ctx.signal);
    expect(ctx.publish).toHaveBeenCalledTimes(1);
    const persist = ctx.publish.mock.calls[0][0].persist;
    expect(persist?.checkedAt).toBe(now);
    expect(persist?.etag).toBe("claude-code/2.1.299");
    expect(ids(persist?.models)).toEqual(accountIds);
    expect(persist?.models[0]).toMatchObject({
      api: "pi-claude-cli",
      provider: "pi-claude-cli",
    });
  });

  it("never launches the CLI when pi forbids network access", async () => {
    const probe = cli();
    const refresh = createModelRefresh(catalogue, probe, () => now);

    const offline = await refresh(context({ allowNetwork: false }));
    expect(offline.source).toBe("builtin");
    expect(ids(offline.models)).toEqual(builtinIds);
    const stored = await refresh(context({ allowNetwork: false, stored: storedEntry(now - 1) }));
    expect(stored.source).toBe("stored");
    expect(ids(stored.models)).toEqual(accountIds);
    expect(probe.version).not.toHaveBeenCalled();
    expect(probe.models).not.toHaveBeenCalled();
  });

  it("serves a fresh stored list from the same CLI without asking for models", async () => {
    const probe = cli();
    const ctx = context({
      stored: storedEntry(now - 60_000, VERSION, [{ id: "claude-sonnet-5" }]),
    });
    const result = await createModelRefresh(catalogue, probe, () => now)(ctx);

    expect(result.source).toBe("stored");
    expect(ids(result.models)).toEqual(["claude-sonnet-5"]);
    expect(probe.models).not.toHaveBeenCalled();
    expect(ctx.publish).not.toHaveBeenCalled();
  });

  it("asks once when the answer is the stored list, from the same CLI", async () => {
    const probe = cli();
    const ctx = context({ stored: storedEntry(now - 1), force: true });
    await createModelRefresh(catalogue, probe, () => now)(ctx);
    expect(probe.models).toHaveBeenCalledTimes(1);
    expect(ctx.publish.mock.calls[0][0].persist?.etag).toBe("claude-code/2.1.299");
  });

  it("asks again when the stored list is a day old, or pi forces it", async () => {
    const probe = cli();
    const refresh = createModelRefresh(catalogue, probe, () => now);

    await refresh(context({ stored: storedEntry(now - ACCOUNT_MODELS_TTL_MILLIS - 1) }));
    await refresh(context({ stored: storedEntry(now - 1), force: true }));
    // An unchanged list from the same CLI: one answer each.
    expect(probe.models).toHaveBeenCalledTimes(2);
  });

  it("asks twice when the CLI was updated, even within the day", async () => {
    // The list from 2.1.292 lacks Haiku 5.5; 2.1.299 has it.
    const probe = cli();
    const ctx = context({ stored: storedEntry(now - 60_000, "2.1.292") });
    await createModelRefresh(catalogue, probe, () => now)(ctx);
    expect(probe.models).toHaveBeenCalledTimes(2);
    expect(ctx.publish.mock.calls[0][0].persist?.etag).toBe("claude-code/2.1.299");
  });

  it("asks twice without a stored list, or for one stored without a CLI version", async () => {
    const first = cli();
    await createModelRefresh(catalogue, first, () => now)(context());
    expect(first.models).toHaveBeenCalledTimes(2);

    const second = cli();
    const { etag: _, ...unversioned } = storedEntry(now - 60_000);
    await createModelRefresh(catalogue, second, () => now)(context({ stored: unversioned }));
    expect(second.models).toHaveBeenCalledTimes(2);
  });

  it("keeps a new CLI version's second answer: its first lacks the newest models", async () => {
    // 2.1.326 right after `claude update`: Fable 5.2 only once the flags are in.
    const first: CliAccountModel[] = [{ value: "claude-fable-5-1" }];
    const second: CliAccountModel[] = [
      ...first,
      { value: "fable", resolvedModel: "claude-fable-5-2" },
    ];
    const probe = answering(first, second);
    const ctx = context({ stored: storedEntry(now - 60_000, "2.1.312") });
    const result = await createModelRefresh(catalogue, probe, () => now)(ctx);
    expect(ids(result.models)).toContain("claude-fable-5-2");
    expect(ids(ctx.publish.mock.calls[0][0].persist?.models)).toContain("claude-fable-5-2");
  });

  it("asks twice when the answer changes the list, and keeps the second", async () => {
    const probe = answering([...account, { value: "claude-nova-9" }], account);
    const ctx = context({ stored: storedEntry(now - 1), force: true });
    const result = await createModelRefresh(catalogue, probe, () => now)(ctx);
    expect(probe.models).toHaveBeenCalledTimes(2);
    expect(ids(result.models)).toEqual(accountIds);
  });

  it("lists a model the CLI adds at once", async () => {
    const probe = cli(async () => [...account, { value: "claude-nova-9" }]);
    const result = await createModelRefresh(
      catalogue,
      probe,
      () => now,
    )(context({ stored: storedEntry(now - 1), force: true }));
    expect(ids(result.models)).toEqual([...accountIds!, "claude-nova-9"]);
    expect(result.missingSince).toEqual(new Map());
  });

  describe("when the CLI's answers leave out models it listed before", () => {
    // Issue #3: after an update both immediate answers were Claude Code's
    // compiled-in picker; a refresh hours later had the whole list again.
    const shortIds = ids(providerModelsForAccount(catalogue, compiledPicker))!;
    const leftOut = accountIds!.filter((id) => !shortIds.includes(id));

    const refreshAt = async (
      at: number,
      stored: ModelRefreshContext["stored"] | null,
      answers: ReadonlyArray<ReadonlyArray<CliAccountModel>>,
      force = false,
    ) => {
      const probe = answering(...answers);
      const ctx = context({ stored: stored ?? undefined, force });
      const result = await createModelRefresh(catalogue, probe, () => at)(ctx);
      return { probe, result, persist: ctx.publish.mock.calls[0]?.[0].persist };
    };

    it("keeps them listed, and records since when they are missing", async () => {
      const { probe, result, persist } = await refreshAt(
        now,
        storedEntry(now - 60_000, "2.1.328"),
        [compiledPicker, compiledPicker],
      );
      expect(probe.models).toHaveBeenCalledTimes(2);
      expect(result.source).toBe("cli");
      expect(new Set(ids(result.models))).toEqual(new Set(accountIds));
      expect([...result.missingSince.keys()]).toEqual(leftOut);
      expect(new Set(ids(persist?.models))).toEqual(new Set(accountIds));
      expect(parseModelListTag(persist?.etag)).toEqual({
        cliVersion: VERSION,
        missingSince: new Map(leftOut.map((id) => [id, now])),
      });
    });

    it("asks again once the grace has passed, and lists them when the CLI does", async () => {
      const { persist: short } = await refreshAt(now, storedEntry(now - 60_000, "2.1.328"), [
        compiledPicker,
      ]);

      // Within the grace the stored list is served as it is.
      const within = await refreshAt(now + HOUR, short, [account]);
      expect(within.probe.models).not.toHaveBeenCalled();
      expect(within.result.source).toBe("stored");
      expect([...within.result.missingSince.keys()]).toEqual(leftOut);

      // Then the CLI is asked, and the whole list is back: the list it had,
      // from the same CLI, so one answer is enough.
      const after = await refreshAt(now + MISSING_MODEL_GRACE_MILLIS, short, [account]);
      expect(after.probe.models).toHaveBeenCalledTimes(1);
      expect(ids(after.result.models)).toEqual(accountIds);
      expect(after.result.missingSince).toEqual(new Map());
      expect(after.persist?.etag).toBe("claude-code/2.1.299");
    });

    it("removes them when the CLI still leaves them out after the grace", async () => {
      const { persist: short } = await refreshAt(now, storedEntry(now - 60_000, "2.1.328"), [
        compiledPicker,
      ]);
      // A forced refresh within the grace removes nothing.
      const forced = await refreshAt(now + HOUR, short, [compiledPicker], true);
      expect(new Set(ids(forced.result.models))).toEqual(new Set(accountIds));
      expect(parseModelListTag(forced.persist?.etag)?.missingSince).toEqual(
        new Map(leftOut.map((id) => [id, now])),
      );

      const after = await refreshAt(now + MISSING_MODEL_GRACE_MILLIS, forced.persist, [
        compiledPicker,
      ]);
      expect(ids(after.result.models)).toEqual(shortIds);
      expect(after.result.missingSince).toEqual(new Map());
      expect(after.persist?.etag).toBe("claude-code/2.1.299");
    });

    it("ignores a missing time for a model the stored list does not hold", async () => {
      const stored = storedEntry(now - 60_000, VERSION, accountModels, {
        "claude-gone-1": now - MISSING_MODEL_GRACE_MILLIS,
      });
      const { probe, result } = await refreshAt(now, stored, [account]);
      expect(probe.models).not.toHaveBeenCalled();
      expect(result.missingSince).toEqual(new Map());
    });
  });

  it("falls back to the built-in catalogue when the CLI cannot be asked", async () => {
    const missing = { ...cli(), version: vi.fn(async () => undefined) };
    const failing = cli(async () => {
      throw new Error("spawn claude ENOENT");
    });
    const empty = cli(async () => []);

    for (const probe of [missing, failing, empty]) {
      const ctx = context();
      const refresh = createModelRefresh(catalogue, probe, () => now);
      const result = await refresh(ctx);
      expect(result.source).toBe("builtin");
      expect(ids(result.models)).toEqual(builtinIds);
      expect(ctx.publish).not.toHaveBeenCalled();
    }
    expect(missing.models).not.toHaveBeenCalled();
  });

  it("prefers a stale stored list to the catalogue when the CLI fails", async () => {
    const refresh = createModelRefresh(
      catalogue,
      cli(async () => []),
      () => now,
    );
    const result = await refresh(
      context({ stored: storedEntry(1, VERSION, [{ id: "claude-sonnet-5" }]) }),
    );
    expect(result.source).toBe("stored");
    expect(ids(result.models)).toEqual(["claude-sonnet-5"]);
  });

  it("keeps the first answer when the second names no model", async () => {
    const probe = answering(account, []);
    const result = await createModelRefresh(catalogue, probe, () => now)(context());
    expect(probe.models).toHaveBeenCalledTimes(2);
    expect(ids(result.models)).toEqual(accountIds);
  });

  it("keeps a stored model pi's catalogue does not list", async () => {
    const stored = {
      ...storedEntry(now - 1),
      models: persisted([...accountModels, { id: "claude-nova-9" }]),
    };
    const result = await createModelRefresh(catalogue, cli(), () => now)(context({ stored }));
    expect(ids(result.models)).toEqual([...accountIds!, "claude-nova-9"]);
  });
});

describe("createModelRefresh's wait before an unforced network refresh", () => {
  const probeOf = () => ({
    version: vi.fn(async () => "2.1.299"),
    models: vi.fn(async (): Promise<ReadonlyArray<CliAccountModel>> => account),
  });
  const contextOf = (overrides: Partial<ModelRefreshContext> = {}): ModelRefreshContext => ({
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async () => true,
    ...overrides,
  });
  /** A delay that resolves only when the test says so. */
  const gate = () => {
    let open: () => void = () => {};
    const delay = vi.fn(
      (_signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          open = resolve;
        }),
    );
    return { delay, open: () => open() };
  };

  it("probes only after the delay, which gets the refresh's signal", async () => {
    const probe = probeOf();
    const { delay, open } = gate();
    const ctx = contextOf();
    const refreshing = createModelRefresh(catalogue, probe, () => 0, delay)(ctx);

    await Promise.resolve();
    expect(delay).toHaveBeenCalledWith(ctx.signal);
    expect(probe.version).not.toHaveBeenCalled();

    open();
    expect(ids((await refreshing).models)).toEqual(accountIds);
    expect(probe.version).toHaveBeenCalledTimes(1);
  });

  it("does not wait for a forced refresh or an offline one", async () => {
    const probe = probeOf();
    const { delay } = gate();
    const refresh = createModelRefresh(catalogue, probe, () => 0, delay);

    await refresh(contextOf({ force: true }));
    await refresh(contextOf({ allowNetwork: false }));

    expect(delay).not.toHaveBeenCalled();
    expect(probe.version).toHaveBeenCalledTimes(1);
  });

  it("returns the fallback without probing when the refresh aborts during the delay", async () => {
    const probe = probeOf();
    const controller = new AbortController();
    const refresh = createModelRefresh(
      catalogue,
      probe,
      () => 0,
      async () => controller.abort(),
    );

    const result = await refresh(contextOf({ signal: controller.signal }));

    expect(ids(result.models)).toEqual(builtinIds);
    expect(probe.version).not.toHaveBeenCalled();
  });
});

describe("describeModelRefresh", () => {
  const result = (source: "cli" | "stored" | "builtin", missing: string[] = []) => ({
    models: builtinProviderModels(
      ["claude-a", "claude-b", ...missing].map((id) => catalogueModel(id)),
    ),
    missingSince: new Map(missing.map((id) => [id, now])),
    source,
  });

  it("counts the models the CLI reported", () => {
    expect(describeModelRefresh(result("cli"), undefined)).toEqual({
      level: "info",
      message: "pi-claude-cli lists 2 models from Claude Code.",
    });
  });

  it("names the models kept while the CLI leaves them out", () => {
    expect(describeModelRefresh(result("cli", ["claude-c"]), undefined).message).toBe(
      "pi-claude-cli lists 2 models from Claude Code. Claude Code left out claude-c, which stays listed until it has been missing for 2 hours.",
    );
    expect(
      describeModelRefresh(result("cli", ["claude-c", "claude-d"]), undefined).message,
    ).toContain("left out claude-c, claude-d, which stay listed until they have been missing");
  });

  it("warns when the CLI could not be asked, and reports a failed refresh", () => {
    for (const unasked of [undefined, result("stored"), result("builtin")])
      expect(describeModelRefresh(unasked, undefined).level).toBe("warning");
    expect(describeModelRefresh(undefined, new Error("timed out"))).toEqual({
      level: "error",
      message: "The pi-claude-cli model list was not refreshed: timed out",
    });
  });
});

describe("waitUnlessAborted", () => {
  it("resolves after the delay", async () => {
    vi.useFakeTimers();
    try {
      let resolved = false;
      const waiting = waitUnlessAborted(2_000, new AbortController().signal).then(() => {
        resolved = true;
      });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(resolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves as soon as the signal aborts, and at once when it already has", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const waiting = waitUnlessAborted(60_000, controller.signal);
      controller.abort();
      await waiting;
      expect(vi.getTimerCount()).toBe(0);
      await waitUnlessAborted(60_000, controller.signal);
    } finally {
      vi.useRealTimers();
    }
  });
});
