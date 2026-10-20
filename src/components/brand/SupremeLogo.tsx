"use client";

import Image from "next/image";
import type { ThemeId } from "@/lib/settings";
import { cn } from "@/lib/utils";

interface SupremeLogoProps {
  /** Decides which colourway is loaded, so only one file is ever fetched. */
  theme: ThemeId;
  /** Rendered height in pixels; the artwork keeps its own square proportion. */
  size?: number;
  className?: string;
  /** Preloads the image so the logo does not flash in late. */
  preload?: boolean;
}

/**
 * The Supreme AI mark, using the artwork supplied by the project owner.
 *
 * The source image was a black ink drawing on textured paper. The paper was
 * removed to transparency and the artwork itself was left exactly as drawn;
 * only a white colourway was derived from the same silhouette so the mark
 * stays legible on the dark theme. Nothing was redrawn.
 *
 * Two colourways live in /public/brand. Choosing the source from the active
 * theme (rather than hiding one with CSS) means only one image is downloaded.
 */
export function SupremeLogo({
  theme,
  size = 28,
  className,
  preload = false,
}: SupremeLogoProps) {
  const src = theme === "dark" ? "/brand/logo-white.png" : "/brand/logo-black.png";

  return (
    <Image
      src={src}
      alt="Supreme AI"
      width={size}
      height={size}
      preload={preload}
      className={cn("shrink-0", className)}
    />
  );
}