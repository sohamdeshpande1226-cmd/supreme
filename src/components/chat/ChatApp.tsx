"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getAttachmentKind } from "@/lib/attachments";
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
  const [draft, setDraft] = useState("");
  const [isSidebarOpen, setSidebarOpen] = useState(false);
  const [isSettingsOpen, setSettingsOpen] = useState(false);
  const [isPluginsOpen, setPluginsOpen] = useState(false);
  const [isGenerating, setGenerating] = useState(false);
  const [isVoiceModeOpen, setVoiceModeOpen] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  /** Lets the composer's stop button cancel a reply that is in flight. */
  const abortRef = useRef<AbortController | null>(null);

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

  const sortedChats = useMemo(
    () => [...chats].sort((a, b) => b.updatedAt - a.updatedAt),
    [chats],
  );

  const activeChatId =
    selectedChatId === undefined ? (sortedChats[0]?.id ?? null) : selectedChatId;

  const activeChat: Chat | null =
    sortedChats.find((chat) => chat.id === activeChatId) ?? null;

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
    setDraft("");
    setSearchQuery("");
    inputRef.current?.focus();
  }

  function handleDeleteChat(chatId: string) {
    deleteChatFromStore(chatId);
    setSelectedChatId(undefined);
  }

  function handlePickSuggestion(text: string) {
    setDraft(text);
    inputRef.current?.focus();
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

  function handleModelChange(modelId: string) {
    updateSettings({ model: modelId });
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

  /** Sends a prepared turn, used by both Send and Regenerate. */
  const runTurn = useCallback(
    async (
      chatId: string,
      history: Chat["messages"],
      attachment: AttachmentUpload | null,
    ) => {
      const controller = new AbortController();
      abortRef.current = controller;
      setGenerating(true);

      try {
        const { reply } = await requestAssistantReply(
          history,
          attachment,
          settings.model,
          controller.signal,
        );
        appendMessage(chatId, reply);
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
    [settings.model],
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
    setDraft("");
    // Stop any reply that is still being read aloud.
    speechOut.stop();

    await runTurn(chat.id, history, attachment);
  }

  /**
   * Regenerates the newest AI reply by asking again with the same history,
   * minus the previous answer.
   */
  async function handleRegenerate(chatId: string) {
    if (!activeChat || isGenerating) return;

    const messages = activeChat.messages;
    const lastReplyIndex = messages.findLastIndex((message) => message.role === "assistant");
    if (lastReplyIndex <= 0) return;

    const history = messages.slice(0, lastReplyIndex);

    saveChat({ ...activeChat, messages: history, updatedAt: nowTimestamp() });
    speechOut.stop();

    await runTurn(chatId, history, null);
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

  const showRegenerateOn = (messageId: string) =>
    activeChat?.messages[activeChat.messages.length - 1]?.id === messageId;

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-canvas text-ink">
      <Sidebar
        chats={sortedChats}
        activeChatId={activeChatId}
        isOpen={isSidebarOpen}
        isCollapsed={settings.sidebarCollapsed}
        onClose={() => setSidebarOpen(false)}
        onToggleCollapse={handleToggleCollapse}
        onOpenSettings={handleOpenSettings}
        onNewChat={handleNewChat}
        onSelectChat={handleSelectChat}
        onDeleteChat={handleDeleteChat}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
      />

      <div className="flex min-w-0 flex-1 flex-col">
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
          model={settings.model}
          onModelChange={handleModelChange}
          theme={settings.theme}
          onToggleTheme={handleToggleTheme}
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
                      message.role === "assistant" && showRegenerateOn(message.id)
                        ? () => handleRegenerate(activeChat.id)
                        : undefined,
                    isRegenerating: isGenerating,
                  }}
                />
              ))}

              {isGenerating && (
                <div className="animate-fade flex justify-start px-4">
                  <div className="flex items-center gap-3 rounded-2xl rounded-bl-md border border-line bg-surface px-4 py-3">
                    <span className="flex gap-1" aria-hidden="true">
                      {[0, 1, 2].map((index) => (
                        <span
                          key={index}
                          className="shimmer size-1.5 rounded-full"
                          style={{ animationDelay: `${index * 160}ms` }}
                        />
                      ))}
                    </span>
                    <span className="text-[13px] text-muted">Supreme AI is thinking</span>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <WelcomeScreen
              onPickSuggestion={handlePickSuggestion}
              showSuggestions={settings.showSuggestions}
            />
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
        onSpeakReply={() => speechOut.speak(latestReply, `replay-${latestReply.length}`)}
        onToggleHandsFree={handleToggleHandsFree}
        onToggleAutoSpeak={handleToggleAutoSpeak}
        onClose={handleCloseVoiceMode}
        onSend={() => {
          handleCloseVoiceMode();
          void handleSend(null);
        }}
      />

      <SettingsPanel
        isOpen={isSettingsOpen}
        settings={settings}
        onClose={handleCloseSettings}
      />

      <PluginsPanel isOpen={isPluginsOpen} onClose={() => setPluginsOpen(false)} />
    </div>
  );
}