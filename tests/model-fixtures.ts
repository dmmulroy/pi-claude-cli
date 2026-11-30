/** Shared fixtures for the model list's tests: a small catalogue and an account. */

import type { CatalogueModel, CliAccountModel } from "../src/account-models";

export const cost = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
export const catalogueModel = (
  id: string,
  overrides: Partial<CatalogueModel> = {},
): CatalogueModel => ({
  id,
  name: id.toUpperCase(),
  reasoning: true,
  input: ["text", "image"],
  cost,
  contextWindow: 200_000,
  maxTokens: 64_000,
  ...overrides,
});

export const catalogue: CatalogueModel[] = [
  catalogueModel("claude-haiku-4-5"),
  catalogueModel("claude-haiku-4-5-20251001"),
  catalogueModel("claude-opus-4-5"),
  catalogueModel("claude-opus-5-5", {
    contextWindow: 1_000_000,
    thinkingLevelMap: { minimal: "low", xhigh: "xhigh" },
    compat: { forceAdaptiveThinking: true },
  }),
  catalogueModel("claude-sonnet-5"),
];

/** The shape Claude Code 2.1.292 answers `initialize` with. */
export const account: CliAccountModel[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-5",
    displayName: "Default (recommended)",
    supportsEffort: true,
  },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus" },
  {
    value: "haiku",
    resolvedModel: "claude-haiku-4-5-20251001",
    displayName: "Haiku",
  },
  {
    value: "claude-sonnet-5",
    resolvedModel: "claude-sonnet-5",
    displayName: "Sonnet 5",
  },
];

/** The ids of a model list, in order. */
export const ids = (models: ReadonlyArray<{ id: string }> | undefined) =>
  models?.map((model) => model.id);
