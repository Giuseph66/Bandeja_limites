import { fetchClaude } from "./claude.mjs";
import { fetchCodex } from "./codex.mjs";

export const providers = [
  { id: "codex", fetch: fetchCodex },
  { id: "claude", fetch: fetchClaude },
];

export async function fetchProviders(providerId = null) {
  const selected = providerId ? providers.filter((provider) => provider.id === providerId) : providers;
  return Promise.all(selected.map((provider) => provider.fetch()));
}
