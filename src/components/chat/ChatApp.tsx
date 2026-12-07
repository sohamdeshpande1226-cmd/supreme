"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getAttachmentKind } from "@/lib/attachments";
import {
  NEW_CHAT_DRAFT_KEY,
  draftKeyFor,
  dropDraft,
  nextChatAfterDelete,
  performRetry,
  planRegeneration,
  planRetry,
  regenerateLastReply,
  writeDraft,
  type RetryPlan,
} from "@/lib/chat/integrity";
import { createMessage } from "@/lib/chat/messages";
import {
  appendMessage,
  deleteChat as deleteChatFromStore,
  getChatsServerSnapshot,
  getChatsSnapshot,
  saveChat,
  subscribeToChats,
} from "@/lib/chat/storage";
import type { Chat } from "@/lib/chat/types";
import { ChatApiError, ChatCancelledError, requestAssistantReply } from "@/lib/chat/api";
import { useSpeechSynthesisUtterance } from "@/lib/hooks/useSpeechFromText";
import { useSpeechToText } from "@/lib/hooks/useSpeechToText";
import {
  getAccentHex,
  getSettingsServerSnapshot,
  getSettingsSnapshot,
  subscribeToSettings,
  updateSettings,
} from "@/lib/settings";
import { createChatTitle, createId, nowTimestamp } from "@/lib/utils";
import { SettingsPanel } from "@/components/settings/SettingsPanel";
import { CreatorStudio } from "@/components/studio/CreatorStudio";
import { AppHeader } from "./AppHeader";
import { Composer, type AttachmentUpload } from "./Composer";
import { MessageBubble } from "./MessageBubble";
import { PluginsPanel } from "./PluginsPanel";
import { Sidebar } from "./Sidebar";
import { VoiceMode, type VoiceModeState } from "./VoiceMode";
import { WelcomeScreen } from "./WelcomeScreen";

const COPY_FEEDBACK_MS = 1600;

export function ChatApp() {
  const chats = useSyncExternalStore(subscribeToChats, getChatsSnapshot, getChatsServerSnapshot);
  const settings = useSyncExternalStore(
    subscribeToSettings,
    getSettingsSnapshot,
    getSettingsServerSnapshot,
  );

  const [selectedChatId, setSelectedChatId] = useState<string | null | undefined>(undefined);
  /** Untyped composer text, one bucket per chat (see the note by `draftKey`). */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [isSidebarOpen, setSidebarOpen] = useState(false);
  const [isSettingsOpen, setSettingsOpen] = useState(false);
  const [isPluginsOpen, setPluginsOpen] = useState(false);
  const [isCreatorStudioOpen, setCreatorStudioOpen] = useState(false);
  const [isGenerating, setGenerating] = useState(false);
  const [isVoiceModeOpen, setVoiceModeOpen] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  /** Hamburger in the header: the drawer's focus target when it closes. */
  const sidebarButtonRef = useRef<HTMLButtonElement>(null);
  /** Logo menu button: the studio's focus target when it closes. */
  const studioButtonRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  /** Lets the composer's stop button cancel a reply that is in flight. */
  const abortRef = useRef<AbortController | null>(null);

  const sortedChats = useMemo(
    () => [...chats].sort((a, b) => b.updatedAt - a.updatedAt),
    [chats],
  );

  const activeChatId =
    selectedChatId === undefined ? (sortedChats[0]?.id ?? null) : selectedChatId;

  const activeChat: Chat | null =
    sortedChats.find((chat) => chat.id === activeChatId) ?? null;

  /*
   * Drafts are held per chat.
   *
   * The bucket follows the ACTIVE chat, so switching chats swaps the text
   * along with it instead of carrying one chat's typing into another. The key
   * also lives in a ref because the speech hook keeps its callback: with a
   * stable setDraft the recogniser may keep running across a switch and still
   * write into the chat that is now open.
   */
  const draftKey = draftKeyFor(activeChatId);
  const draft = drafts[draftKey] ?? "";

  const draftKeyRef = useRef(draftKey);

  useEffect(() => {
    draftKeyRef.current = draftKey;
  }, [draftKey]);

  /** Writes the draft belonging to whichever chat is open right now. */
  const setDraft = useCallback((value: string) => {
    const key = draftKeyRef.current;
    setDrafts((current) => writeDraft(current, key, value));
  }, []);

  /** Forgets the open chat's draft, once its text has actually been sent. */
  const clearDraft = useCallback(() => {
    const key = draftKeyRef.current;
    setDrafts((current) => writeDraft(current, key, ""));
  }, []);

  // Reading replies aloud. One at a time, so audio never overlaps.
  const speechOut = useSpeechSynthesisUtterance({ voiceURI: settings.speechVoiceURI });

  // Lets the speech callback above reach the current speech object without
  // rebuilding the recognition hook on every speaking state change.
  const speechOutRef = useRef(speechOut);
  useEffect(() => {
    speechOutRef.current = speechOut;
  }, [speechOut]);

  // Speech input writes into the same draft the keyboard uses.
  const speechIn = useSpeechToText({
    value: draft,
    onChange: setDraft,
    language: settings.speechInputLanguage,
    disabled: isGenerating,
    continuous: handsFree,
    onSpeechDetected: () => {
      // Tap-free interruption: if the user starts talking over the reply,
      // stop reading it so they can be heard.
      if (speechOutRef.current?.isSpeaking) {
        speechOutRef.current.stop();
      }
    },
  });

  const latestReply = useMemo(() => {
    if (!activeChat) return "";
    const last = activeChat.messages[activeChat.messages.length - 1];
    return last?.role === "assistant" ? last.content : "";
  }, [activeChat]);

  // Apply appearance settings to the page (CSS variables and data attributes).
  useEffect(() => {
    const root = document.documentElement;

    root.style.setProperty("--color-accent", getAccentHex(settings.accent));
    root.setAttribute("data-theme", settings.theme);

    if (settings.reduceMotion) {
      root.setAttribute("data-reduce-motion", "true");
    } else {
      root.removeAttribute("data-reduce-motion");
    }
  }, [settings.accent, settings.theme, settings.reduceMotion]);

  // Keep the newest message in view.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, [activeChat?.messages.length, isGenerating]);

  /*
   * Focus restoration for the Creator Studio (Task 27).
   *
   * The studio takes focus when it opens; when it closes, focus goes back
   * to the logo menu button that opened it. This runs in an effect rather
   * than in the close handler because the header column is `inert` while
   * the studio is open - focus cannot move into it until after the close
   * has been committed to the DOM. The `was open` flag keeps the very first
   * render (studio never opened) from stealing focus on page load.
   */
  const studioWasOpenRef = useRef(false);

  useEffect(() => {
    if (isCreatorStudioOpen) {
      studioWasOpenRef.current = true;
      return;
    }
    if (!studioWasOpenRef.current) return;
    studioWasOpenRef.current = false;
    studioButtonRef.current?.focus();
  }, [isCreatorStudioOpen]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleSelectChat = useCallback((id: string) => setSelectedChatId(id), []);

  function handleNewChat() {
    // Release the microphone so speech does not land in the fresh chat.
    speechIn.stop();
    speechOut.stop();
    setSelectedChatId(null);
    // Only the new-chat bucket is cleared. Text still sitting in an existing
    // chat's draft must survive a fresh chat being started.
    setDrafts((current) => writeDraft(current, NEW_CHAT_DRAFT_KEY, ""));
    setSearchQuery("");
    inputRef.current?.focus();
  }

  function handleDeleteChat(chatId: string) {
    deleteChatFromStore(chatId);
    // A deleted chat has no draft to come back to.
    setDrafts((current) => dropDraft(current, chatId));
    // Land on the neighbour in the list instead of jumping to whatever chat
    // happens to be newest.
    setSelectedChatId(nextChatAfterDelete(sortedChats.map((chat) => chat.id), chatId));
  }

  function handleToggleCollapse() {
    updateSettings({ sidebarCollapsed: !settings.sidebarCollapsed });
  }

  function handleOpenSettings() {
    setSettingsOpen(true);
  }

  function handleCloseSettings() {
    setSettingsOpen(false);
    settingsButtonRef.current?.focus();
  }

  function handleToggleTheme() {
    updateSettings({ theme: settings.theme === "dark" ? "light" : "dark" });
  }

  /**
   * Leaving voice mode must release the microphone. The hook lives in this
   * component, which never unmounts, so its own cleanup never runs and the
   * recognition would otherwise stay hot with no visible UI.
   */
  function handleCloseVoiceMode() {
    speechIn.stop();
    speechOut.stop();
    setVoiceModeOpen(false);
  }

  function handleToggleHandsFree() {
    setHandsFree((current) => {
      const next = !current;

      // Restart recognition so the new setting takes effect straight away
      // instead of waiting for the current session to end.
      if (speechIn.isListening) {
        speechIn.stop();
        window.setTimeout(() => {
          if (next) speechIn.start();
        }, 120);
      }

      return next;
    });
  }

  function handleToggleAutoSpeak() {
    setAutoSpeak((current) => {
      if (current) speechOut.stop();
      return !current;
    });
  }

  /** Cancels the reply currently being generated. */
  function handleStop() {
    abortRef.current?.abort();
  }

  async function handleCopy(text: string, messageId: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(messageId);

      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId(null);
        copyTimerRef.current = null;
      }, COPY_FEEDBACK_MS);
    } catch {
      // Clipboard blocked by the browser: leave the button unpressed.
    }
  }

  /**
   * Sends a prepared turn, used by Send, Regenerate and Retry.
   *
   * - No `mode`: a fresh Send. `history` includes the new user message, which
   *   is already stored, and the reply is appended once it exists.
   * - `regenerate`: the reply takes the place of the old one, and nothing is
   *   written to the store before that moment, so stopping, timing out or
   *   failing leaves the previous answer untouched.
   * - `retry`: resends a failed attempt's `plan.history`; nothing is written
   *   before the reply exists either, so a failed or stopped retry leaves the
   *   question and its failure notice exactly where they were.
   *
   * Regenerate and Retry derive their own request history from `mode`, which
   * is why `history` only drives a fresh Send.
   */
  const runTurn = useCallback(
    async (
      chatId: string,
      history: Chat["messages"],
      attachment: AttachmentUpload | null,
      mode?:
        | { kind: "regenerate"; chat: Chat }
        | { kind: "retry"; chat: Chat; plan: RetryPlan },
    ) => {
      const controller = new AbortController();
      abortRef.current = controller;
      setGenerating(true);

      try {
        if (mode?.kind === "regenerate") {
          await regenerateLastReply({
            messages: mode.chat.messages,
            request: async (previous) => {
              const { reply } = await requestAssistantReply(
                previous,
                attachment,
                controller.signal,
              );
              return reply;
            },
            commit: (messages) =>
              saveChat({ ...mode.chat, messages, updatedAt: nowTimestamp() }),
          });
        } else if (mode?.kind === "retry") {
          await performRetry({
            plan: mode.plan,
            messages: mode.chat.messages,
            request: async (previous) => {
              const { reply } = await requestAssistantReply(
                previous,
                attachment,
                controller.signal,
              );
              return reply;
            },
            commit: (messages) =>
              saveChat({ ...mode.chat, messages, updatedAt: nowTimestamp() }),
          });
        } else {
          const { reply } = await requestAssistantReply(
            history,
            attachment,
            controller.signal,
          );
          appendMessage(chatId, reply);
        }
      } catch (error) {
        // A cancelled reply is a normal outcome, not something to apologise for.
        if (!(error instanceof ChatCancelledError)) {
          const reason =
            error instanceof ChatApiError
              ? error.message
              : "Something went wrong while talking to Supreme AI.";

          appendMessage(chatId, createMessage("notice", reason));
        }
      } finally {
        abortRef.current = null;
        setGenerating(false);
      }
    },
    [],
  );

  async function handleSend(attachment: AttachmentUpload | null) {
    const content = draft.trim();
    if ((!content && !attachment) || isGenerating) return;

    // Only metadata is stored; the file bytes live for this one request.
    const userMessage = createMessage(
      "user",
      content || "Please look at this file.",
      attachment
        ? {
            name: attachment.name,
            mimeType: attachment.mimeType,
            size: attachment.size,
            kind: getAttachmentKind(attachment.mimeType) ?? "document",
          }
        : undefined,
    );

    const history = [...(activeChat?.messages ?? []), userMessage];
    const chat: Chat = {
      id: activeChat?.id ?? createId(),
      title: activeChat?.title ?? createChatTitle(content || attachment?.name || "New chat"),
      createdAt: activeChat?.createdAt ?? userMessage.createdAt,
      updatedAt: userMessage.createdAt,
      messages: history,
    };

    saveChat(chat);
    setSelectedChatId(chat.id);
    clearDraft();
    // Stop any reply that is still being read aloud.
    speechOut.stop();

    await runTurn(chat.id, history, attachment);
  }

  /**
   * Regenerates the newest AI reply.
   *
   * The old answer is deliberately NOT removed here. It stays on screen and in
   * storage until the replacement actually arrives, so Stop, a timeout or a
   * failed request leaves the chat exactly as the user last saw it.
   */
  async function handleRegenerate(chatId: string) {
    if (!activeChat || isGenerating) return;

    // Nothing to replace means nothing may be saved or requested.
    if (!planRegeneration(activeChat.messages)) return;

    speechOut.stop();

    await runTurn(chatId, activeChat.messages, null, {
      kind: "regenerate",
      chat: activeChat,
    });
  }

  /**
   * Resends the request that failed, with the same conversation context.
   *
   * The user's message is never appended again - it is already in the chat -
   * so a retry can only ever add the reply it was missing. If it fails again
   * the notice stack simply grows, and pressing Stop mid-retry commits
   * nothing, so the button becomes available once more.
   */
  async function handleRetry(chatId: string) {
    if (!activeChat || isGenerating) return;

    const plan = planRetry(activeChat.messages);
    if (!plan) return;

    speechOut.stop();

    await runTurn(chatId, plan.history, null, {
      kind: "retry",
      chat: activeChat,
      plan,
    });
  }

  const voiceModeState: VoiceModeState = speechIn.isListening
    ? "listening"
    : isGenerating
      ? "processing"
      : speechOut.isSpeaking
        ? "speaking"
        : speechIn.error
          ? "error"
          : "idle";

  /**
   * Reads a finished reply aloud while voice mode is open.
   *
   * The id of the last spoken reply is remembered in a ref so a re-render
   * never replays the same audio, and a cancelled generation never speaks.
   */
  const lastSpokenIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isVoiceModeOpen || !autoSpeak || isGenerating) return;

    const last = activeChat?.messages[activeChat.messages.length - 1];

    if (!last || last.role !== "assistant") return;
    if (last.id === lastSpokenIdRef.current) return;

    lastSpokenIdRef.current = last.id;
    speechOut.speak(last.id, last.content);
  }, [activeChat, autoSpeak, isGenerating, isVoiceModeOpen, speechOut]);

  /** True only for the newest message in the open chat. */
  const isLastMessage = (messageId: string) =>
    activeChat?.messages[activeChat.messages.length - 1]?.id === messageId;

  /**
   * Non-null while the chat is sitting on an unanswered failure notice, i.e.
   * the state where a Retry button is meaningful. Recomputed every render so
   * it can never outlive the failure it describes.
   */
  const retryPlan = activeChat ? planRetry(activeChat.messages) : null;

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-canvas text-ink">
      <Sidebar
        chats={sortedChats}
        activeChatId={activeChatId}
        isOpen={isSidebarOpen}
        isCollapsed={settings.sidebarCollapsed}
        theme={settings.theme}
        triggerRef={sidebarButtonRef}
        forceInert={isCreatorStudioOpen}
        onClose={() => setSidebarOpen(false)}
        onToggleCollapse={handleToggleCollapse}
        onOpenSettings={handleOpenSettings}
        onNewChat={handleNewChat}
        onSelectChat={handleSelectChat}
        onDeleteChat={handleDeleteChat}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />

      {/*
        While the Creator Studio dialog is open this whole column - header,
        conversation and composer - is inert: background content must not
        answer Tab or clicks under an aria-modal dialog. The studio itself
        renders as a sibling, so it stays interactive.
      */}
      <div className="flex min-w-0 flex-1 flex-col" inert={isCreatorStudioOpen}>
        <AppHeader
          onOpenSidebar={() => {
            // On a wide screen the sidebar can be collapsed, which the menu
            // button then reopens instead of showing a drawer.
            if (settings.sidebarCollapsed) {
              updateSettings({ sidebarCollapsed: false });
            } else {
              setSidebarOpen(true);
            }
          }}
          onOpenPlugins={() => setPluginsOpen(true)}
          onOpenSettings={handleOpenSettings}
          settingsButtonRef={settingsButtonRef}
          sidebarButtonRef={sidebarButtonRef}
          studioButtonRef={studioButtonRef}
          theme={settings.theme}
          onToggleTheme={handleToggleTheme}
          onOpenCreatorStudio={() => setCreatorStudioOpen(true)}
        />

        {/* The scrolling conversation is the page's main landmark. */}
        <main ref={scrollRef} className="scroll-area flex-1 overflow-y-auto">
          {activeChat && activeChat.messages.length > 0 ? (
            <div className="mx-auto w-full max-w-3xl space-y-6 py-6">
              {activeChat.messages.map((message) => (
                <MessageBubble
                  key={message.id}
                  message={message}
                  actions={{
                    copied: copiedId === message.id,
                    onCopy: () => handleCopy(message.content, message.id),
                    speech: {
                      isSupported: speechOut.isSupported,
                      isSpeakingThis: speechOut.speakingId === message.id,
                      onToggleSpeech: () => speechOut.toggle(message.id, message.content),
                    },
                    onRegenerate:
                      message.role === "assistant" && isLastMessage(message.id)
                        ? () => handleRegenerate(activeChat.id)
                        : undefined,
                    isRegenerating: isGenerating,
                    // Only the newest failure notice offers a retry, so a
                    // stack of old notices never shows several buttons.
                    onRetry:
                      retryPlan && message.role === "notice" && isLastMessage(message.id)
                        ? () => handleRetry(activeChat.id)
                        : undefined,
                    isRetrying: isGenerating,
                  }}
                />
              ))}

              {isGenerating && (
                <div className="animate-fade flex justify-start px-4">
                  {/*
                    Animated dots only. The accessible name lives on the status
                    element so screen readers still announce the wait.
                  */}
                  <div
                    role="status"
                    aria-label="Supreme AI is thinking"
                    className="flex items-center gap-2 rounded-2xl rounded-bl-md border border-line bg-surface px-4 py-3"
                  >
                    <span className="flex items-center gap-1.5" aria-hidden="true">
                      {[0, 1, 2].map((index) => (
                        <span
                          key={index}
                          className="typing-dot size-1.5 rounded-full"
                          style={{ animationDelay: `${index * 200}ms` }}
                        />
                      ))}
                    </span>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <WelcomeScreen theme={settings.theme} />
          )}
        </main>

        <Composer
          value={draft}
          isBusy={isGenerating}
          speech={{
            isListening: speechIn.isListening,
            isSupported: speechIn.isSupported,
            isInsecure: speechIn.isInsecure,
            error: speechIn.error,
            onToggle: speechIn.toggle,
          }}
          isVoiceModeOpen={isVoiceModeOpen}
          onOpenVoiceMode={() => setVoiceModeOpen(true)}
          onStop={handleStop}
          onChange={setDraft}
          onSubmit={handleSend}
          inputRef={inputRef}
        />
      </div>

      <VoiceMode
        isOpen={isVoiceModeOpen}
        state={voiceModeState}
        error={speechIn.error}
        transcript={draft}
        replyText={latestReply}
        isSpeechInputSupported={speechIn.isSupported}
        isSpeechOutputSupported={speechOut.isSupported}
        isInsecure={speechIn.isInsecure}
        handsFree={handsFree}
        autoSpeak={autoSpeak}
        unavailableReason={speechOut.unavailableReason}
        onToggleListening={speechIn.toggle}
        onStopSpeaking={speechOut.stop}
        // speak(id, text): the reply is the TEXT, the replay marker is only
        // an id for tracking which utterance is active.
        onSpeakReply={() => speechOut.speak(`replay-${latestReply.length}`, latestReply)}
        onToggleHandsFree={handleToggleHandsFree}
        onToggleAutoSpeak={handleToggleAutoSpeak}
        onClose={handleCloseVoiceMode}
        // Sending must NOT leave voice mode: the hands-free conversation
        // lives in this panel, and the reply is read aloud right here.
        // The microphone is still released (as closing always did) so a
        // still-open recognition session cannot write the already-sent
        // text back into the cleared draft. Stopping any speech being read
        // is handled inside handleSend.
        onSend={() => {
          speechIn.stop();
          void handleSend(null);
        }}
      />

      <SettingsPanel
        isOpen={isSettingsOpen}
        settings={settings}
        onClose={handleCloseSettings}
      />

      <PluginsPanel isOpen={isPluginsOpen} onClose={() => setPluginsOpen(false)} />

      <CreatorStudio
        isOpen={isCreatorStudioOpen}
        onClose={() => setCreatorStudioOpen(false)}
        theme={settings.theme}
      />
    </div>
  );
}