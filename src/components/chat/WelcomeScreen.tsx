"use client";

import { ArrowRightIcon, SparkIcon } from "@/components/icons";

interface WelcomeScreenProps {
  onPickSuggestion: (text: string) => void;
  showSuggestions: boolean;
}

const SUGGESTIONS = [
  {
    title: "Write anything",
    description: "Emails, posts, stories, bios",
    prompt: "Write a short professional email asking my manager for feedback on a project.",
  },
  {
    title: "Learn something",
    description: "Explain any topic simply",
    prompt: "Explain how a computer's memory works in simple terms a beginner can follow.",
  },
  {
    title: "Build with code",
    description: "Debug, review, or scaffold",
    prompt: "Show me a clean React component with a button that counts clicks.",
  },
  {
    title: "Explore ideas",
    description: "Brainstorm and compare",
    prompt: "Give me five ideas for a beginner web project I could build this weekend.",
  },
];

export function WelcomeScreen({ onPickSuggestion, showSuggestions }: WelcomeScreenProps) {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center px-4 py-10 text-center">
      <div className="relative mb-7">
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-10 scale-[1.6] rounded-full bg-accent/20 blur-2xl"
        />
        <div className="animate-rise flex size-14 items-center justify-center rounded-2xl bg-linear-to-br from-accent to-accent/40 text-white shadow-xl shadow-accent/25">
          <SparkIcon width={26} height={26} />
        </div>
      </div>

      <h1 className="animate-rise text-3xl font-semibold tracking-tight text-ink sm:text-4xl">
        What can I help you with?
      </h1>
      <p className="animate-fade mt-3 text-sm text-muted">Ask anything. Create anything.</p>

      {showSuggestions && (
        <div className="mt-9 grid w-full gap-3 sm:grid-cols-2">
          {SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion.title}
              type="button"
              onClick={() => onPickSuggestion(suggestion.prompt)}
              className="group flex items-start justify-between gap-3 rounded-2xl border border-line bg-surface/60 px-4 py-3.5 text-left transition-all duration-200 hover:-translate-y-0.5 hover:border-accent/40 hover:bg-elevated hover:shadow-lg hover:shadow-accent/5"
            >
              <span className="min-w-0">
                <span className="block text-sm font-medium text-ink">{suggestion.title}</span>
                <span className="mt-0.5 block text-[12px] text-muted/90">
                  {suggestion.description}
                </span>
              </span>
              <ArrowRightIcon
                width={15}
                height={15}
                className="mt-0.5 shrink-0 -translate-x-1 text-muted opacity-0 transition-all duration-200 group-hover:translate-x-0 group-hover:opacity-70"
              />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}