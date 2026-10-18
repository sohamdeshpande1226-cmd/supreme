/**
 * The models this app is allowed to use.
 *
 * This module is imported by BOTH the browser and the server, so it must stay
 * free of secrets and side effects.
 *
 * Why an allowlist: the browser sends the model name with each request. If the
 * server accepted any string, a caller could aim the app at a more expensive
 * model than intended. Every model below was verified to answer on the current
 * key before being added.
 */

export interface ModelOption {
  /** Real Gemini model id, sent to the API. */
  id: string;
  /** Short label for the picker. */
  label: string;
  /** One-line honest description of the trade-off. */
  hint: string;
}

export const MODELS: readonly ModelOption[] = [
  {
    id: "gemini-3.5-flash-lite",
    label: "Flash Lite",
    hint: "Fastest. Best for everyday questions.",
  },
  {
    id: "gemini-3.1-flash-lite",
    label: "Flash Lite 3.1",
    hint: "Very fast, a little less capable.",
  },
  {
    id: "gemini-3.5-flash",
    label: "Flash",
    hint: "Balanced speed and detail.",
  },
  {
    id: "gemini-3.8-flash",
    label: "Flash 3.8",
    hint: "Most capable, but noticeably slower.",
  },
];

/** Used when the user has not chosen a model, and the fallback server-side. */
export const DEFAULT_MODEL_ID = "gemini-3.5-flash-lite";

/** True only for a model that is on the allowlist. */
export function isSupportedModel(id: string): boolean {
  return MODELS.some((model) => model.id === id);
}

/** Falls back to the default so callers always get a valid id. */
export function getModelLabel(id: string): string {
  return MODELS.find((model) => model.id === id)?.label ?? "Flash Lite";
}