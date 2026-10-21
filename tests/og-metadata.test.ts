/**
 * Contract test: the Open Graph metadata must declare the dimensions the
 * image file actually has.
 *
 * Bug: layout.tsx advertised the OG image as 1200x1200 while the shipped
 * PNG is 512x512 (its IHDR chunk), so every share preview carried wrong
 * dimension hints. This test reads the real bytes of the PNG and compares
 * them with the metadata, so the two can never drift apart again - whether
 * someone edits the metadata or replaces the image.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const PNG_URL = new URL("../public/og-supreme-ai.png", import.meta.url);
const LAYOUT_URL = new URL("../src/app/layout.tsx", import.meta.url);

/** Reads width/height from the PNG's IHDR chunk (big-endian, offset 16/20). */
function readPngDimensions(): { width: number; height: number } {
  const bytes = readFileSync(PNG_URL);

  // PNG signature: 137 80 78 71 13 10 26 10.
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "file must be a PNG");
  assert.equal(bytes.toString("ascii", 12, 16), "IHDR", "IHDR must be the first chunk");

  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

test("og image: the shipped PNG is a real 512x512 image", () => {
  const { width, height } = readPngDimensions();

  assert.equal(width, 512);
  assert.equal(height, 512);
});

test("og image: layout metadata declares the PNG's true dimensions", () => {
  const actual = readPngDimensions();
  const layout = readFileSync(LAYOUT_URL, "utf8");

  const match = layout.match(/url: "\/og-supreme-ai\.png", width: (\d+), height: (\d+)/);

  assert.ok(match, "expected the openGraph image entry for og-supreme-ai.png");

  assert.equal(
    Number(match[1]),
    actual.width,
    `metadata width must match the file (${actual.width}px)`,
  );
  assert.equal(
    Number(match[2]),
    actual.height,
    `metadata height must match the file (${actual.height}px)`,
  );
});
