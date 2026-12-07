/**
 * Shared message for the AI endpoints while no AI backend is connected.
 *
 * The previous AI provider integration was removed in full. No replacement provider is
 * wired yet, so the chat, thumbnail and video-analysis routes answer 503
 * with this single honest sentence instead of pretending a reply, image or
 * analysis succeeded.
 */
export const AI_UNAVAILABLE_MESSAGE =
  "AI features are temporarily unavailable while the AI backend is being upgraded. Please try again later.";
