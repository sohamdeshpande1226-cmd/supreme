/**
 * Server-only video analysis for the Video Analyzer tool.
 *
 * SECURITY: like chat and the Thumbnail Maker, the API key never leaves this
 * process - the module is guarded by `server-only`, so importing it from any
 * client component fails the build. The browser receives analysis text only,
 * never a model id or a file reference.
 *
 * Uses the SAME installed SDK the rest of the app uses, through
 * generateContent with a classic video content part. Every video goes
 * through the service's Files API (temp file on disk, upload, wait for
 * processing, reference by `fileData`) - measured during live verification:
 * the inline `inlineData` path rejected a screen-recorded MP4 with a bare
 * 400 while the Files pipeline processed the very same file successfully
 * (state ACTIVE). The friendly `{ type: "video" }` helper shape was also
 * measured to NOT serialize correctly, which is why the classic shapes are
 * used here. Small files are cheap to upload, so one reliable path beats
 * two fragile ones.
 *
 * HONESTY: quota rejections become VideoQuotaError and files the service
 * cannot process become VideoUnsupportedError, each with a plain-language
 * explanation - never a stand-in analysis.
 */

import "server-only";

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Part } from "@google/genai";

import {
  GeminiConfigurationError,
  GeminiUpstreamError,
  getSharedClient,
} from "./gemini";
import { DEFAULT_MODEL_ID } from "./models";
import {
  VIDEO_QUOTA_MESSAGE,
  VIDEO_UNSUPPORTED_MESSAGE,
  isUnsupportedDetail,
  isVideoQuotaDetail,
  videoExtension,
} from "@/components/studio/videoLogic";

/** Analysis of a real video is slower than a chat turn; keep below the browser deadline. */
const ANALYSIS_TIMEOUT_MS = 120_000;

/** Waiting for the service to finish processing an uploaded file. */
const PROCESSING_POLL_MS = 2_500;
const PROCESSING_MAX_ATTEMPTS = 24; // ~60s in total

/** The account is rate-limited or its request quota is exhausted. */
export class VideoQuotaError extends Error {}

/** The service refused to process THIS file (encoding it cannot read). */
export class VideoUnsupportedError extends Error {}

export interface VideoAnalysisInput {
  /** Plain file name, used only to pick a temp extension for the upload. */
  fileName: string;
  /** Base64 payload exactly as validated by validateVideoRequest. */
  videoBase64: string;
  mimeType: string;
  /** Decoded size computed server-side from the payload. */
  sizeBytes: number;
  /** Focus ids from the shared allowlist. */
  focus: string[];
  /** Prompt assembled by the shared pure builder. */
  prompt: string;
}

/** Maps an upstream failure to the shared honest error set. */
function classifyUpstream(error: unknown): never {
  const detail = error instanceof Error ? error.message : String(error);

  if (isVideoQuotaDetail(detail)) {
    throw new VideoQuotaError(VIDEO_QUOTA_MESSAGE);
  }

  if (isUnsupportedDetail(detail)) {
    throw new VideoUnsupportedError(VIDEO_UNSUPPORTED_MESSAGE);
  }

  throw new GeminiUpstreamError(
    "The analysis service could not read that video right now. Please try again in a moment.",
  );
}

/**
 * Builds the content part for the model call via the Files API (see the
 * module header for why the inline path was dropped).
 */
async function resolveContentPart(input: VideoAnalysisInput): Promise<Part> {
  const client = getSharedClient();

  // The verified upload path takes a real file, so the payload is written to
  // a private temp directory and removed afterwards either way.
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "supreme-video-"));
  const extension = videoExtension(input.fileName ?? "clip.mp4") || ".mp4";
  const tempPath = path.join(tempDir, `upload${extension}`);

  try {
    await fs.writeFile(tempPath, Buffer.from(input.videoBase64, "base64"));

    let file: Awaited<ReturnType<typeof client.files.upload>>;

    try {
      // NOTE: no httpOptions here, unlike the generateContent call. Measured
      // on this SDK version: config-level httpOptions on files.upload breaks
      // the resumable upload URL (the service answers 404 instantly), while
      // the client's default options upload fine.
      file = await client.files.upload({
        file: tempPath,
        config: { mimeType: input.mimeType },
      });
    } catch (error) {
      if (error instanceof GeminiConfigurationError) throw error;
      console.error("[Supreme AI] Video file upload failed:", error);
      classifyUpstream(error);
    }

    // Wait for the service to finish processing before referencing the file.
    let state = file?.state ?? "UNKNOWN";

    for (let attempt = 0; attempt < PROCESSING_MAX_ATTEMPTS; attempt += 1) {
      if (state === "ACTIVE") break;
      if (state === "FAILED") {
        throw new VideoUnsupportedError(VIDEO_UNSUPPORTED_MESSAGE);
      }

      await new Promise((resolve) => setTimeout(resolve, PROCESSING_POLL_MS));

      if (!file?.name) break;

      try {
        file = await client.files.get({ name: file.name });
        state = file?.state ?? state;
      } catch {
        break; // one last chance: reference it anyway and let generation judge
      }
    }

    if (state === "FAILED") {
      throw new VideoUnsupportedError(VIDEO_UNSUPPORTED_MESSAGE);
    }

    if (state !== "ACTIVE" || !file?.uri) {
      throw new GeminiUpstreamError(
        "The service is still processing that video. Please try again in a minute.",
      );
    }

    return { fileData: { fileUri: file.uri, mimeType: input.mimeType } };
  } finally {
    // Temp files never outlive this request.
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function extractText(response: {
  text?: string;
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
}): string {
  try {
    if (typeof response?.text === "string" && response.text.trim()) {
      return response.text.trim();
    }
  } catch {
    // Mixed-part responses can throw on .text; the parts walk below covers it.
  }

  const parts = response?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("")
    .trim();
}

/**
 * Analyses one video and returns the analysis text, or throws one of the
 * shared error types:
 *  - GeminiConfigurationError: the server has no key (route maps it to 503)
 *  - VideoQuotaError: rate limit / quota exhausted (route: 429)
 *  - VideoUnsupportedError: this file was rejected (route: 422)
 *  - GeminiUpstreamError: anything else upstream (route: 502)
 */
export async function analyseVideo(input: VideoAnalysisInput): Promise<string> {
  const client = getSharedClient();
  const part = await resolveContentPart(input);

  let response;

  try {
    response = await client.models.generateContent({
      model: DEFAULT_MODEL_ID,
      // One user turn carrying both the video and the instructions: the
      // shared builder's prompt is what demands the requested sections,
      // mm:ss timestamps and honest "no speech" answers.
      contents: [{ role: "user", parts: [part, { text: input.prompt }] }],
      config: { httpOptions: { timeout: ANALYSIS_TIMEOUT_MS } },
    });
  } catch (error) {
    // Our own configuration error passes through untouched.
    if (error instanceof GeminiConfigurationError) throw error;
    if (error instanceof VideoQuotaError || error instanceof VideoUnsupportedError) throw error;

    // The raw SDK error can embed request details. It is logged on the server
    // only and never forwarded to the browser.
    console.error("[Supreme AI] Video analysis request failed:", error);
    classifyUpstream(error);
  }

  const text = extractText(response);

  if (!text) {
    throw new GeminiUpstreamError(
      "The analysis service returned no analysis for that video. Please try again.",
    );
  }

  return text;
}
