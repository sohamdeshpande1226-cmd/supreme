"use client";

import { SupremeLogo } from "@/components/brand/SupremeLogo";
import type { ThemeId } from "@/lib/settings";

interface WelcomeScreenProps {
  /** Picks the logo colourway that stays legible in the active theme. */
  theme: ThemeId;
}

export function WelcomeScreen({ theme }: WelcomeScreenProps) {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center px-4 py-10 text-center">
      {/* Brand: the supplied mark sits directly above the Supreme AI name. */}
      <div className="relative mb-7 flex flex-col items-center gap-3">
        <div
          aria-hidden="true"
          className="absolute top-1/2 left-1/2 -z-10 size-28 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent/20 blur-2xl"
        />
        <div className="animate-rise flex size-24 items-center justify-center rounded-2xl border border-line bg-surface/60 shadow-xl shadow-accent/10">
          <SupremeLogo theme={theme} size={52} preload />
        </div>
        <span className="text-[11px] font-semibold tracking-[0.22em] text-muted/90 uppercase">
          Supreme AI
        </span>
      </div>

      <h1 className="animate-rise text-3xl font-semibold tracking-tight text-ink sm:text-4xl">
        What can I help you with?
      </h1>
      <p className="animate-fade mt-3 text-sm text-muted">Ask anything. Create anything.</p>
    </div>
  );
}