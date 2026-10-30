/**
 * Server-only image generation for the AI Thumbnail Maker.
 *
 * SECURITY: like chat, the API key never leaves this process - the module is
 * guarded by `server-only`, so importing it from any client component fails
 * the build. The browser receives image bytes only, never a model id.
 *
 * Uses the SAME installed SDK the chat already uses, through
 * generateContent with an image-output model. The model id is fixed here on
 * the server and is deliberately NOT part of the request contract, so a
 * caller cannot aim the app at a different (more expensive) image model.
 *
 * HONESTY: when the account behind the key has image generation switched off
 * (free tier, no billing), the service rejects with a quota error. That case
 * is surfaced as ImageQuotaError with a clear billing explanation - never a
 * placeholder or stock image standing in for a real generation.
 */

import "server-only";

import { GeminiConfigurationError, GeminiUpstreamError, getSharedClient } from "./gemini";
import { IMAGE_QUOTA_MESSAGE, isQuotaDetail } from "@/components/studio/thumbnailLogic";

/**
 * The image model this app is allowed to use.
 *
 * A fast, cheap tier of the image-capable line, matching the cost-conscious
 * default the chat uses for text. Server-side only: never sent to the
 * browser, so the provider stays unnamed in public UI.
 */
const THUMBNAIL_MODEL_ID = "gemini-3.1-flash-lite-image";

/**
 * Protects the app from hanging on a slow generation.
 * Kept below the browser's 90 s timeout so the server returns a clean,
 * readable error before the browser gives up first.
 */
const REQUEST_TIMEOUT_MS = 75_000;

/** Thrown when the account has image generation disabled (no billing). */
export class ImageQuotaError extends Error {}

export interface GeneratedThumbnail {
  /** Raw base64 of the generated image, exactly as the service returned it. */
  imageBase64: string;
  /** MIME type reported by the service (e.g. image/png, image/jpeg). */
  mimeType: string;
}

/**
 * Requests one thumbnail for an already-assembled prompt.
 *
 * Returns the real image bytes or throws one of the shared error types:
 *  - GeminiConfigurationError: the server has no key (route maps it to 503)
 *  - ImageQuotaError: billing/image generation not enabled (route: 429)
 *  - GeminiUpstreamError: anything else upstream (route: 502)
 */
export async function generateThumbnailImage(prompt: string): Promise<GeneratedThumbnail> {
  const client = getSharedClient();

  let response: Awaited<ReturnType<typeof client.models.generateContent>>;

  try {
    response = await client.models.generateContent({
      model: THUMBNAIL_MODEL_ID,
      contents: prompt,
      // TEXT is allowed alongside IMAGE: safety filters and refusals reply
      // with words, and that path is reported honestly below instead of
      // being mistaken for a missing image.
      config: {
        responseModalities: ["text", "image"],
        // Single-call timeout lives in httpOptions (this SDK's generateContent
        // takes one argument), kept below the browser's own deadline.
        httpOptions: { timeout: REQUEST_TIMEOUT_MS },
      },
    });
  } catch (error) {
    // Our own error types pass through untouched (checked by the route first,
    // but the configuration error can also surface from inside the call).
    if (error instanceof GeminiConfigurationError) throw error;

    // The raw SDK error can embed request details. It is logged on the server
    // only and never forwarded to the browser.
    console.error("[Supreme AI] Image generation request failed:", error);

    const detail = error instanceof Error ? error.message : String(error);

    if (isQuotaDetail(detail)) {
      throw new ImageQuotaError(IMAGE_QUOTA_MESSAGE);
    }

    throw new GeminiUpstreamError(
      "The image service could not create a thumbnail right now. Please try again in a moment.",
    );
  }

  const parts = response?.candidates?.[0]?.content?.parts ?? [];
  const imagePart = parts.find((part) => typeof part?.inlineData?.data === "string");

  if (imagePart?.inlineData?.data) {
    return {
      imageBase64: imagePart.inlineData.data,
      mimeType: imagePart.inlineData.mimeType || "image/png",
    };
  }

  // No image came back. The reply text is intentionally NOT forwarded: it is
  // model output that could name the provider or refuse in unpredictable
  // ways, so the browser gets a neutral, actionable sentence instead.
  const hadTextReply = parts.some((part) => typeof part?.text === "string" && part.text.trim());

  if (hadTextReply) {
    throw new GeminiUpstreamError(
      "The image service replied with words instead of an image. Try describing your thumbnail differently.",
    );
  }

  throw new GeminiUpstreamError(
    "The image service returned no image for that description. Please try again.",
  );
}
