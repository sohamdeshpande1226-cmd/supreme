import { InfoIcon, PaperclipIcon } from "@/components/icons";
import { formatFileSize } from "@/lib/attachments";
import type { ChatMessage } from "@/lib/chat/types";
import { cn, formatTime } from "@/lib/utils";
import { MarkdownMessage } from "./MarkdownMessage";
import { MessageActions } from "./MessageActions";

interface MessageBubbleProps {
  message: ChatMessage;
  actions: {
    copied: boolean;
    onCopy: () => void;
    speech: {
      isSupported: boolean;
      isSpeakingThis: boolean;
      onToggleSpeech: () => void;
    };
    onRegenerate?: () => void;
    isRegenerating?: boolean;
    /** Offered on the newest failure notice only, while retry is possible. */
    onRetry?: () => void;
    /** True while any reply is in flight, which disables the button. */
    isRetrying?: boolean;
  };
}

export function MessageBubble({ message, actions }: MessageBubbleProps) {
  // Informational notes from our own app, not AI replies.
  if (message.role === "notice") {
    return (
      <div className="mx-auto w-full max-w-2xl animate-fade px-4">
        <div className="flex items-start gap-2.5 rounded-xl border border-line bg-elevated/50 px-4 py-3">
          <InfoIcon width={15} height={15} className="mt-0.5 shrink-0 text-muted/90" />
          <div className="min-w-0 flex-1">
            <p className="text-[13px] leading-relaxed text-muted">{message.content}</p>

            {actions.onRetry && (
              <button
                type="button"
                onClick={actions.onRetry}
                disabled={actions.isRetrying}
                aria-label="Retry the failed request"
                className="mt-2.5 rounded-lg bg-ink px-3 py-1.5 text-[12px] font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {actions.isRetrying ? "Retrying…" : "Retry"}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const isUser = message.role === "user";

  return (
    <div className={cn("animate-rise flex w-full px-4", isUser ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "flex max-w-[92%] flex-col gap-1.5 sm:max-w-[80%]",
          isUser && "items-end",
        )}
      >
        {message.attachment && (
          <span
            className={cn(
              "flex max-w-full items-center gap-2 rounded-xl border px-3 py-2 text-[12px]",
              isUser
                ? "border-accent/30 bg-accent/12 text-ink"
                : "border-line bg-elevated text-muted",
            )}
          >
            <PaperclipIcon width={14} height={14} className="shrink-0 opacity-80" />
            <span className="min-w-0 truncate">{message.attachment.name}</span>
            {message.attachment.size > 0 && (
              <span className="shrink-0 opacity-70">{formatFileSize(message.attachment.size)}</span>
            )}
          </span>
        )}

        {isUser ? (
          /* A tinted surface rather than a solid accent fill: solid accent with
             white text only reached 3.9:1, and cyan/amber were worse still. */
          <div className="rounded-2xl rounded-br-md border border-accent/30 bg-accent/12 px-4 py-2.5 text-[15px] leading-relaxed break-words whitespace-pre-wrap text-ink">
            {message.content}
          </div>
        ) : (
          <div className="rounded-2xl rounded-bl-md border border-line bg-surface px-4 py-3 text-ink">
            <MarkdownMessage content={message.content} />
          </div>
        )}

        <div className="flex items-center gap-1 px-1">
          <span className="text-[11px] text-muted/90">{formatTime(message.createdAt)}</span>
          <MessageActions
            text={message.content}
            copied={actions.copied}
            onCopy={actions.onCopy}
            speech={{
              isSupported: actions.speech.isSupported,
              isSpeaking: actions.speech.isSpeakingThis,
              onToggleSpeech: actions.speech.onToggleSpeech,
            }}
            onRegenerate={actions.onRegenerate}
            isRegenerating={actions.isRegenerating}
          />
        </div>
      </div>
    </div>
  );
}