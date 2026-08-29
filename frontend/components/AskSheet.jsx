"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "@/lib/api";
import { askStream } from "@/lib/api";
import { ASK_SEED } from "@/data/mock";
import { splitAnswer } from "@/lib/chartSpec";
import { usePaise } from "@/lib/store";
import { useSheetDrag } from "@/lib/useSheetDrag";
import ChatChart from "./ChatChart";
import TrendCard from "./TrendCard";

// Bottom sheet for "Ask Paise". Opens on the design's seeded exchange;
// anything typed goes to POST /api/ask and is appended below it.
//
// On phone the sheet is draggable: up from the handle to fill the screen,
// down to put it back, down again to dismiss. Above 900px it's a right
// slide-over and the gesture is off.
const EXIT_MS = 220;
// The seeded thread arrives as a short cascade rather than all at once.
const SEED_STEP = 45;

// Which conversation to reopen on. The messages themselves are the account's
// and live on the server; this is only the bookmark, and it is per-device on
// purpose — the chat you were reading on a laptop is not necessarily the one
// you want when you pick up your phone.
const ACTIVE_CHAT_KEY = "paise.chat.active";

function readActiveChat() {
  if (typeof window === "undefined") return null;
  try {
    return localStorage.getItem(ACTIVE_CHAT_KEY);
  } catch {
    return null;
  }
}

function writeActiveChat(id) {
  try {
    if (id) localStorage.setItem(ACTIVE_CHAT_KEY, id);
    else localStorage.removeItem(ACTIVE_CHAT_KEY);
  } catch {
    // Private mode, or storage disabled. The conversation still loads; it just
    // reopens on the most recent one instead of the one you last read.
  }
}

// "2026-08-29T…" → "just now" / "14m" / "3h" / "26 Aug"
function whenLabel(iso) {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h`;
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

export default function AskSheet() {
  const { closeAsk, userData } = usePaise();
  // The category palette, so a chart the assistant asks for paints "Food &
  // delivery" the colour it is on every other screen.
  const categories = userData?.categories;
  // Live turns only. The design's seeded exchange is rendered above them while
  // the conversation is still empty (`showSeed`), rather than being copied into
  // this array — it is not the account's writing and never gets stored.
  const [thread, setThread] = useState([]);
  const [chatId, setChatId] = useState(null);
  const [chats, setChats] = useState([]);
  // The design's seeded exchange is a first-run demo — it shows once, to an
  // account that has never asked anything, and never again. Pinned rather than
  // derived from `thread.length` so it does not vanish mid-answer the moment
  // the first real turn lands.
  const [showSeed, setShowSeed] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [entering, setEntering] = useState(true);
  const [closing, setClosing] = useState(false);
  const [isPhone, setIsPhone] = useState(false);
  const threadRef = useRef(null);
  const inputRef = useRef(null);
  const panelRef = useRef(null);
  const exitTimer = useRef(null);
  // Closing the sheet aborts the request, which makes the backend abort its
  // own call to Ollama — an answer nobody will read stops being generated.
  const askAbort = useRef(null);

  // Play the sheet out, then unmount it. Everything that closes the panel
  // goes through here so the exit reads the same from any trigger.
  const dismiss = useCallback(() => {
    if (exitTimer.current) return;
    const instant = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (instant) {
      closeAsk();
      return;
    }
    setClosing(true);
    exitTimer.current = setTimeout(closeAsk, EXIT_MS);
  }, [closeAsk]);

  const { sheetRef, detent, dragging, handleProps, threadProps, toggle, expand, collapse } =
    useSheetDrag({ enabled: isPhone, onDismiss: dismiss });

  useEffect(
    () => () => {
      clearTimeout(exitTimer.current);
      askAbort.current?.abort();
    },
    []
  );

  // Open on the conversation this device was last reading, falling back to the
  // account's most recent one. A chat that was deleted elsewhere, or a request
  // that fails, both land on a fresh thread rather than an error — the sheet's
  // job is to answer a question, not to report on its own bookkeeping.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const { chats: list, latestId } = await api.listChats();
        if (cancelled) return;
        setChats(list);

        const bookmarked = readActiveChat();
        const wanted = list.some((c) => c.id === bookmarked) ? bookmarked : latestId;
        if (!wanted) {
          // Nothing has ever been asked on this account. This is the one time
          // the seeded exchange is the right thing to show.
          setShowSeed(true);
          return;
        }

        const { chat } = await api.getChat(wanted);
        if (cancelled) return;
        adoptChat(chat, list);
      } catch {
        if (!cancelled) writeActiveChat(null);
      } finally {
        if (!cancelled) setRestoring(false);
      }
    })();

    return () => {
      cancelled = true;
    };
    // Once, when the sheet opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Stored turns carry no ids, so they get one here — the thread is keyed by
  // id and React needs those stable across the streamed rows that follow.
  // True only for an account that has never asked anything, opening a
  // conversation that is still empty. `list` is passed in during the initial
  // restore, where `chats` state has not landed yet.
  function firstRun(chat, list = chats) {
    return chat.messages.length === 0 && !list.some((c) => c.messageCount > 0);
  }

  function adoptChat(chat, list) {
    setChatId(chat.id);
    writeActiveChat(chat.id);
    setThread(
      chat.messages.map((m, i) => ({ id: `${chat.id}-${i}`, role: m.role, text: m.text }))
    );
    setShowSeed(firstRun(chat, list));
    setHistoryOpen(false);
  }

  async function startNewChat() {
    askAbort.current?.abort();
    setHistoryOpen(false);
    setThread([]);
    // A new chat is empty, not a demo — unless nothing has ever been asked on
    // this account, in which case the seeded exchange is still the first run.
    setShowSeed(!chats.some((c) => c.messageCount > 0));
    setPending(false);
    // The id is claimed eagerly so the first question of the new chat cannot
    // race its way into the old one.
    try {
      const { chat } = await api.createChat();
      setChatId(chat.id);
      writeActiveChat(chat.id);
      setChats((list) => [chat, ...list]);
    } catch {
      // No id means the next question opens a conversation server-side and
      // tells us which — which is the same outcome, one round trip later.
      setChatId(null);
      writeActiveChat(null);
    }
    inputRef.current?.focus();
  }

  async function openChat(id) {
    if (id === chatId) {
      setHistoryOpen(false);
      return;
    }
    askAbort.current?.abort();
    try {
      const { chat } = await api.getChat(id);
      adoptChat(chat);
    } catch {
      setHistoryOpen(false);
    }
  }

  async function removeChat(id) {
    try {
      const { chats: list } = await api.deleteChat(id);
      setChats(list);
      if (id === chatId) {
        setChatId(null);
        writeActiveChat(null);
        setThread([]);
        setShowSeed(!list.some((c) => c.messageCount > 0));
      }
    } catch {
      // Leave the row where it is rather than pretending it went.
    }
  }

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 899px)");
    const sync = () => setIsPhone(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // The sheet covers the page, so the page behind it shouldn't scroll under
  // the gesture.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  // The panel is a dialog on both shells: Escape closes it, Tab stays inside
  // it, and focus goes back where it came from on close.
  useEffect(() => {
    const opener = document.activeElement;
    inputRef.current?.focus();

    const onKey = (e) => {
      if (e.key === "Escape") {
        dismiss();
        return;
      }
      if (e.key !== "Tab") return;

      const focusables = panelRef.current?.querySelectorAll(
        'button:not([disabled]), input, [href], [tabindex]:not([tabindex="-1"])'
      );
      if (!focusables || focusables.length === 0) return;

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener instanceof HTMLElement) opener.focus();
    };
  }, [dismiss]);

  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread, pending]);

  // The answer streams. An 8B model on CPU needs tens of seconds to finish a
  // paragraph and about a second to start one, so the first tokens replace the
  // pending row and the rest land in place — the wait becomes reading time
  // instead of a spinner.
  async function send(question) {
    const text = question.trim();
    if (!text || pending) return;

    setThread((t) => [...t, { id: `ask-${Date.now()}`, role: "user", text }]);
    setDraft("");
    setPending(true);

    const controller = new AbortController();
    askAbort.current = controller;

    // The streamed answer is addressed by id, and the text it is set to is
    // accumulated out here rather than read back off the previous state.
    //
    // It used to capture the row's index inside the state updater and mutate
    // that captured variable — which is exactly the impurity StrictMode's
    // double-invoke exists to surface: the second call saw a slot the first
    // had already claimed, indexed a row that did not exist yet in the base
    // array, and threw on the first token of every answer.
    const id = `answer-${Date.now()}`;
    let full = "";

    const appendToken = (token) => {
      full += token;
      setThread((t) => {
        const at = t.findIndex((m) => m.id === id);
        const row = { id, role: "paise", text: full, streaming: true };
        if (at === -1) return [...t, row];
        const next = [...t];
        next[at] = row;
        return next;
      });
      // The pending row goes away on the first token, not at the end.
      setPending(false);
    };

    // A first question in a brand-new conversation carries no id; the server
    // opens one and names it back in the stream's first frame.
    const adoptId = (serverChatId) => {
      setChatId((current) => {
        if (current === serverChatId) return current;
        writeActiveChat(serverChatId);
        return serverChatId;
      });
    };

    try {
      const answer = await askStream(text, {
        chatId,
        onToken: appendToken,
        onChat: adoptId,
        signal: controller.signal,
      });
      const finished = { id, role: "paise", text: answer || full };
      setThread((t) => {
        const at = t.findIndex((m) => m.id === id);
        if (at === -1) return [...t, finished];
        const next = [...t];
        next[at] = finished;
        return next;
      });
    } catch (err) {
      if (err.name === "AbortError") return;
      setThread((t) => [
        ...t,
        { id: `${id}-error`, role: "paise", text: `Couldn't reach Paise just now — ${err.message}` },
      ]);
    } finally {
      askAbort.current = null;
      setPending(false);
      // The list carries the title, which the server derives from the first
      // question — so it is only right after the turn has been stored.
      api
        .listChats()
        .then(({ chats: list }) => setChats(list))
        .catch(() => {});
    }
  }

  function onGrabberKey(e) {
    if (e.key === "ArrowUp") {
      e.preventDefault();
      expand();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (detent === "full") collapse();
      else dismiss();
    }
  }

  const sheetClass = [
    "sheet",
    entering && !closing ? "is-entering" : "",
    dragging ? "is-dragging" : "",
    closing ? "is-closing" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <>
      <button
        type="button"
        className={`sheet-scrim${detent === "full" ? " is-full" : ""}${
          closing ? " is-closing" : ""
        }`}
        aria-label="Close Ask Paise"
        onClick={dismiss}
      />
      <section
        className={sheetClass}
        data-detent={detent}
        role="dialog"
        aria-modal="true"
        aria-label="Ask Paise"
        ref={(node) => {
          panelRef.current = node;
          sheetRef.current = node;
        }}
        onAnimationEnd={(e) => {
          if (e.target === e.currentTarget) setEntering(false);
        }}
      >
        <div className="sheet__handle" {...handleProps}>
          <button
            type="button"
            className="sheet__grabber"
            aria-label={detent === "full" ? "Collapse Ask Paise" : "Expand Ask Paise"}
            aria-expanded={detent === "full"}
            onClick={toggle}
            onKeyDown={onGrabberKey}
          />
          <div className="sheet__head">
            <span className="card__dot" />
            <span className="eyebrow eyebrow--dark">Ask Paise</span>
            <span className="spacer" />
            <button
              type="button"
              className={`sheet__icon${historyOpen ? " is-on" : ""}`}
              aria-label={historyOpen ? "Hide past conversations" : "Past conversations"}
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen((open) => !open)}
            >
              <HistoryMark />
            </button>
            <button
              type="button"
              className="sheet__icon"
              aria-label="New chat"
              onClick={startNewChat}
            >
              <PlusMark />
            </button>
            <button type="button" className="sheet__close" aria-label="Close" onClick={dismiss}>
              ×
            </button>
          </div>
        </div>

        {historyOpen ? (
          <ChatHistory
            chats={chats}
            activeId={chatId}
            restoring={restoring}
            onOpen={openChat}
            onDelete={removeChat}
            onNew={startNewChat}
            onClose={() => setHistoryOpen(false)}
          />
        ) : (
        <div className="sheet__thread" ref={threadRef} {...threadProps}>
          {!restoring && !showSeed && thread.length === 0 && (
            <EmptyThread onPick={send} />
          )}
          {showSeed &&
            ASK_SEED.map((item, i) => (
              <Message
                key={`seed-${i}`}
                item={item}
                delay={90 + i * SEED_STEP}
                categories={categories}
                onSuggestion={send}
              />
            ))}
          {thread.map((item) => (
            <Message
              key={item.id}
              item={item}
              delay={0}
              categories={categories}
              onSuggestion={send}
            />
          ))}
          {pending && (
            <div className="msg-paise msg-paise--pending">
              <span className="pending-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              Reading your accounts…
            </div>
          )}
        </div>
        )}

        <form
          className="sheet__composer"
          hidden={historyOpen}
          onSubmit={(e) => {
            e.preventDefault();
            send(draft);
          }}
        >
          <input
            ref={inputRef}
            className="sheet__input"
            placeholder="Ask about your money…"
            value={draft}
            maxLength={500}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="Ask about your money"
          />
          <button
            type="submit"
            className="sheet__send"
            aria-label="Send"
            disabled={pending || !draft.trim()}
          >
            <span />
          </button>
        </form>
      </section>
    </>
  );
}

// What a new conversation opens on once the first-run exchange has had its
// turn. Openers rather than a blank panel — the hardest question to ask an
// assistant is the first one, and these are all answerable from the snapshot.
const OPENERS = [
  "Where is my money going?",
  "What can I cut this month?",
  "Am I on track with my budget?",
];

function EmptyThread({ onPick }) {
  return (
    <div className="ask-empty">
      <p className="ask-empty__lead">
        Ask anything about your money. Paise reads your accounts, not the internet.
      </p>
      <div className="ask-empty__openers">
        {OPENERS.map((text) => (
          <button key={text} type="button" className="pill-soft" onClick={() => onPick(text)}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

// Two hairline marks rather than an icon font: the header is 30px of circle
// and anything heavier reads as a toolbar.
function HistoryMark() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <g stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <line x1="3" y1="4.5" x2="13" y2="4.5" />
        <line x1="3" y1="8" x2="13" y2="8" />
        <line x1="3" y1="11.5" x2="9" y2="11.5" />
      </g>
    </svg>
  );
}

function PlusMark() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <g stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <line x1="8" y1="3" x2="8" y2="13" />
        <line x1="3" y1="8" x2="13" y2="8" />
      </g>
    </svg>
  );
}

// Past conversations, newest first. It covers the thread rather than sitting
// beside it — on a phone the sheet has no room for a second column, and the
// list is a detour you take and come back from, not a place you stay.
function ChatHistory({ chats, activeId, restoring, onOpen, onDelete, onNew, onClose }) {
  const real = chats.filter((c) => c.messageCount > 0);

  return (
    <div className="chat-history">
      <div className="chat-history__head">
        <span className="eyebrow">past conversations</span>
        <span className="spacer" />
        <button type="button" className="pill-soft pill-soft--sm" onClick={onClose}>
          Done
        </button>
      </div>

      <div className="chat-history__list">
        {restoring && <p className="chat-history__empty">Loading…</p>}

        {!restoring && real.length === 0 && (
          <p className="chat-history__empty">
            Nothing here yet. Ask a question and it will be waiting the next time you open
            this.
          </p>
        )}

        {real.map((chat) => (
          <div
            key={chat.id}
            className={`chat-history__row${chat.id === activeId ? " is-active" : ""}`}
          >
            <button
              type="button"
              className="chat-history__open"
              onClick={() => onOpen(chat.id)}
            >
              <span className="chat-history__title">{chat.title || "New conversation"}</span>
              <span className="chat-history__meta">
                {whenLabel(chat.updatedAt)} · {chat.messageCount} message
                {chat.messageCount === 1 ? "" : "s"}
              </span>
            </button>
            <button
              type="button"
              className="chat-history__delete"
              aria-label={`Delete "${chat.title || "New conversation"}"`}
              onClick={() => onDelete(chat.id)}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      <div className="chat-history__foot">
        <button type="button" className="pill-soft" onClick={onNew}>
          New chat
        </button>
      </div>
    </div>
  );
}

function Message({ item, delay, categories, onSuggestion }) {
  const style = { "--msg-delay": `${delay}ms` };

  if (item.role === "user")
    return (
      <div className="msg-user msg-in" style={style}>
        {item.text}
      </div>
    );

  if (item.role === "trend") {
    return (
      <div className="msg-in" style={style}>
        <TrendCard category={item.category} title="food & delivery · last 3 months" />
      </div>
    );
  }

  if (item.role === "suggestions") {
    return (
      <div className="card__actions msg-in" style={{ ...style, paddingBottom: 4 }}>
        {item.items.map((label) => (
          <button
            key={label}
            type="button"
            className="pill-soft"
            onClick={() => onSuggestion(label)}
          >
            {label}
          </button>
        ))}
      </div>
    );
  }

  // The design's own seeded turns, which colour their own amounts.
  if (item.segments) {
    return (
      <div className="msg-paise msg-in" style={style}>
        {item.segments.map((seg, i) =>
          seg.accent ? (
            <span key={i} style={{ color: "var(--rust)", fontWeight: 500 }}>
              {seg.text}
            </span>
          ) : (
            <span key={i}>{seg.text}</span>
          )
        )}
      </div>
    );
  }

  return (
    <AnswerBody
      text={item.text}
      streaming={item.streaming}
      categories={categories}
      style={style}
    />
  );
}

// A live answer is prose with charts in it. splitAnswer() keeps the two apart
// while the text is still arriving, so an unfinished ```paise-chart block is
// never shown as raw JSON — it holds a placeholder until the closing fence
// lands, and then becomes a chart in place.
function AnswerBody({ text, streaming, categories, style }) {
  const segments = useMemo(() => splitAnswer(text), [text]);

  return (
    <div className="msg-answer" style={style}>
      {segments.map((segment, i) => {
        if (segment.kind === "chart") {
          return (
            <div className="msg-answer__chart" key={`chart-${i}`}>
              <ChatChart spec={segment.spec} categories={categories} />
            </div>
          );
        }
        if (segment.kind === "pending") {
          return (
            <div className="msg-answer__chart chart chart--drawing" key={`drawing-${i}`}>
              <span className="chart__drawing-label">drawing chart…</span>
            </div>
          );
        }
        const last = i === segments.length - 1;
        // No entrance animation on the paragraphs: the wrapper already plays
        // one, and re-adding it when `streaming` flips false would replay the
        // rise the moment the answer finishes.
        return (
          <p className="msg-paise" key={`text-${i}`}>
            <Prose text={segment.text} />
            {streaming && last && <span className="msg-caret" aria-hidden="true" />}
          </p>
        );
      })}
    </div>
  );
}

// Amounts are the load-bearing part of any answer here, so they are given the
// same rust the design gives them in the seeded thread. `**bold**` is the one
// piece of markdown the prompt allows, and it is the only one honoured — the
// rest is left as written rather than half-rendered.
const RUPEES_SPLIT = /(₹\s?[\d,]+(?:\.\d+)?\s?(?:L|Cr|k)?)/g;
// A separate, non-global copy: `test()` on a /g regex carries lastIndex
// between calls and starts skipping matches.
const RUPEES_TEST = /^₹\s?[\d,]+/;

function Prose({ text }) {
  const parts = String(text).split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={i} className="msg-strong">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return part.split(RUPEES_SPLIT).map((chunk, j) =>
      RUPEES_TEST.test(chunk) ? (
        <span key={`${i}-${j}`} className="msg-amount">
          {chunk}
        </span>
      ) : (
        <span key={`${i}-${j}`}>{chunk}</span>
      )
    );
  });
}
