import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";
import {
  accountModelIds,
  providerModelsForAccount,
  providerModelsFromStore,
} from "../src/account-models";
import { accountModelsFromLine, initializeRequestLine, probeEnvironment } from "../src/model-probe";
import { account, catalogue, catalogueModel, cost, ids } from "./model-fixtures";

describe("accountModelIds", () => {
  it("resolves aliases to model ids, once each, in the CLI's order", () => {
    expect(accountModelIds(account)).toEqual([
      "claude-opus-5-5",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-5",
    ]);
  });

  it("drops Claude Code's context-window marker", () => {
    expect(
      accountModelIds([
        { value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1" },
        { value: "claude-fable-5[1m]" },
      ]),
    ).toEqual(["claude-fable-5-1", "claude-fable-5"]);
  });

  it("ignores an alias the CLI did not resolve", () => {
    expect(accountModelIds([{ value: "opus" }, { value: "default" }])).toEqual([]);
  });
});

describe("providerModelsForAccount", () => {
  it("keeps the catalogue models the account offers, with pi's metadata", () => {
    const models = providerModelsForAccount(catalogue, account);
    expect(ids(models)).toEqual([
      "claude-haiku-4-5",
      "claude-haiku-4-5-20251001",
      "claude-opus-5-5",
      "claude-sonnet-5",
    ]);
    const opus = models?.find((model) => model.id === "claude-opus-5-5");
    expect(opus?.contextWindow).toBe(1_000_000);
    expect(opus?.cost).toEqual(cost);
    // An adaptive model loses `minimal`, as in the built-in list.
    expect(opus?.thinkingLevelMap).toEqual({
      minimal: null,
      xhigh: "xhigh",
    });
  });

  it("leaves out catalogue models the account does not offer", () => {
    expect(ids(providerModelsForAccount(catalogue, account))).not.toContain("claude-opus-4-5");
  });

  it("matches a dated snapshot in either direction", () => {
    expect(
      ids(
        providerModelsForAccount(catalogue, [
          { value: "claude-haiku-4-5", resolvedModel: "claude-haiku-4-5" },
        ]),
      ),
    ).toEqual(["claude-haiku-4-5", "claude-haiku-4-5-20251001"]);
  });

  it("adds an account model pi's catalogue does not know yet", () => {
    const models = providerModelsForAccount(catalogue, [
      ...account,
      {
        value: "claude-nova-9[1m]",
        resolvedModel: "claude-nova-9[1m]",
        displayName: "Nova 9",
        supportsAdaptiveThinking: true,
      },
      { value: "newest", resolvedModel: "claude-zeta-1" },
    ]);
    expect(models?.slice(-2)).toEqual([
      {
        id: "claude-nova-9",
        name: "Nova 9",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 32_000,
      },
      {
        id: "claude-zeta-1",
        // An alias's display name describes the alias, not the model.
        name: "claude-zeta-1",
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 32_000,
      },
    ]);
  });

  it("returns nothing for an account list that names no model", () => {
    expect(providerModelsForAccount(catalogue, [])).toBeUndefined();
    expect(providerModelsForAccount(catalogue, [{ value: "default" }])).toBeUndefined();
  });

  it("covers the real catalogue: every account model there is found", () => {
    const builtin = getBuiltinModels("anthropic");
    const models = providerModelsForAccount(builtin, [
      { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" },
    ]);
    expect(ids(models)).toContain("claude-haiku-4-5");
    expect(models!.length).toBeLessThan(builtin.length);
  });
});

describe("providerModelsFromStore", () => {
  it("rebuilds stored ids from today's catalogue", () => {
    const stored = {
      models: [
        // Stale limits: the catalogue's win.
        {
          ...catalogueModel("claude-sonnet-5"),
          contextWindow: 1,
          maxTokens: 1,
        },
      ],
    };
    expect(providerModelsFromStore(catalogue, stored)).toEqual([
      {
        id: "claude-sonnet-5",
        name: "CLAUDE-SONNET-5",
        reasoning: true,
        input: ["text", "image"],
        cost,
        contextWindow: 200_000,
        maxTokens: 64_000,
      },
    ]);
  });

  it("keeps a stored model the catalogue does not list, when complete", () => {
    const unknown = catalogueModel("claude-nova-9");
    expect(ids(providerModelsFromStore(catalogue, { models: [unknown] }))).toEqual([
      "claude-nova-9",
    ]);
  });

  it("drops entries that are not models", () => {
    expect(
      providerModelsFromStore(catalogue, {
        models: [
          null,
          "claude-sonnet-5",
          { id: "claude-nova-9" },
          { ...catalogueModel("claude-nova-8"), input: ["audio"] },
          { ...catalogueModel("claude-nova-7"), cost: { input: "1" } },
        ],
      }),
    ).toBeUndefined();
    expect(providerModelsFromStore(catalogue, undefined)).toBeUndefined();
    expect(providerModelsFromStore(catalogue, { models: [] })).toBeUndefined();
  });
});

describe("the model probe's protocol", () => {
  it("asks with one initialize control request", () => {
    expect(JSON.parse(initializeRequestLine())).toEqual({
      type: "control_request",
      request_id: "pcc-models",
      request: { subtype: "initialize" },
    });
    expect(initializeRequestLine().endsWith("\n")).toBe(true);
  });

  it("reads the models from the matching response", () => {
    const line = JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "pcc-models",
        response: {
          account: { subscriptionType: "Claude Max" },
          models: [
            {
              value: "default",
              resolvedModel: "claude-opus-5-5",
              displayName: "Default (recommended)",
              supportsEffort: true,
              supportedEffortLevels: ["low", "high"],
            },
          ],
        },
      },
    });
    expect(Option.getOrThrow(accountModelsFromLine(line))).toEqual([
      {
        value: "default",
        resolvedModel: "claude-opus-5-5",
        displayName: "Default (recommended)",
        supportsEffort: true,
      },
    ]);
  });

  it("ignores every other line", () => {
    const other = (response: object) => JSON.stringify({ type: "control_response", response });
    expect(Option.isNone(accountModelsFromLine("not json"))).toBe(true);
    expect(Option.isNone(accountModelsFromLine('{"type":"system","subtype":"init"}'))).toBe(true);
    expect(
      Option.isNone(
        accountModelsFromLine(other({ subtype: "success", request_id: "someone-else" })),
      ),
    ).toBe(true);
  });

  it("reads a refusal or a response without models as no models", () => {
    const refused = JSON.stringify({
      type: "control_response",
      response: { subtype: "error", request_id: "pcc-models", error: "no" },
    });
    const bare = JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: "pcc-models", response: {} },
    });
    expect(Option.getOrThrow(accountModelsFromLine(refused))).toEqual([]);
    expect(Option.getOrThrow(accountModelsFromLine(bare))).toEqual([]);
  });

  it("keeps the subscription login and leaves feature flags on", () => {
    const env = probeEnvironment();
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
      expect(name in env).toBe(true);
      expect(env[name]).toBeUndefined();
    }
    expect("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" in env).toBe(false);
  });
});
