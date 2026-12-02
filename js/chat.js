/* chat.js — "Ask Claude": an in-app chat about one flashcard.
 *
 * This is the ONLY part of the app that talks to a server other than its own
 * static host. It POSTs to api.anthropic.com with the user's own API key, and
 * only when the user taps Send (or a suggested question). Nothing is sent on
 * load, on opening the chat, or in the background, and nothing but the card
 * and the typed messages is sent. The key lives in dd.apiKey.v1 on this device
 * and is never part of the progress export. Chats are kept in memory only.
 */
"use strict";

const Chat = (() => {
  const API_URL = "https://api.anthropic.com/v1/messages";
  const API_VERSION = "2026-10-21";
  const MAX_TOKENS = 16000;
  const MODELS = [
    ["claude-opus-5-5", "Opus 5.5 · best · about 1–3 ¢"],
    ["claude-sonnet-5-5", "Sonnet 5.5 · balanced · about 1 ¢"],
    ["claude-haiku-5-5", "Haiku 5.5 · fastest · under 0.1 ¢"],
  ];
  const DEFAULT_MODEL = MODELS[0][0];

  /* Kept constant for a whole conversation; the card itself travels in the
   * first user message. */
  const SYSTEM = [
    "You are a German tutor inside Deutsch Decks, a flashcard app used by an English-speaking adult who is learning German at A2–B1 level with the YGT course books. The learner asks about the flashcard they are studying right now; the card is given at the start of the conversation.",
    "Answer in English, with German examples. Every German word, form and sentence you write must be correct, natural standard German; if something is regional or colloquial, or you are not sure, say so rather than guess. Keep examples at the learner's level and put the English translation after each German sentence. When grammar is involved (case, preposition, word order, verb position, separable verbs, endings), name the rule and say briefly why it applies in this sentence.",
    "The reader is on a phone in the middle of a study session. Answer the question directly first and keep it short: a few sentences or a short list, unless they ask for more. Write plain paragraphs, use **bold** for the German forms that matter and simple \"- \" lists; no tables, headings or code blocks.",
    "In the card data a \"|\" inside a verb marks the separable prefix (ein|schlafen = einschlafen), and \"sth.\", \"sb.\", \"etw.\", \"jdn.\", \"jdm.\" are the usual dictionary abbreviations.",
  ].join("\n\n");

  const $ = (id) => document.getElementById(id);
  const convos = new Map();   // card id -> { context, msgs: [{role, text}] } (memory only)
  let card = null;
  let convo = null;
  let busy = false;
  let ctrl = null;            // AbortController of the running request

  /* ---------- key + model ---------- */

  function model() {
    const m = Store.getSettings().chatModel;
    return MODELS.some(([id]) => id === m) ? m : DEFAULT_MODEL;
  }

  /* Returns an error text, or "" when the key was saved. */
  function saveKey(raw) {
    const key = String(raw || "").trim();
    if (!key) return "Paste your API key first.";
    if (/^sk-ant-admin/.test(key)) return "This is an Admin key. Create a normal API key in the Claude Console instead.";
    if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key)) return "That does not look like an Anthropic API key (it starts with sk-ant-).";
    return Store.setApiKey(key) ? "" : "Could not save the key on this device.";
  }

  function keyLabel() {
    const key = Store.getApiKey();
    return key ? "Key saved on this device (ends in …" + key.slice(-4) + ")." : "No key saved yet.";
  }

  /* ---------- card -> text ---------- */

  function cardContext(c) {
    const lines = ["Flashcard I am studying:", "German: " + c.de, "English: " + c.en];
    if (c.plural_full) lines.push("Plural: " + c.plural_full);
    else if (c.plural) lines.push("Plural marker: " + c.plural);
    const meta = [c.type, c.topic && "topic: " + c.topic, c.cefr && "level: " + c.cefr, c._lessonLabel].filter(Boolean);
    if (meta.length) lines.push("About: " + meta.join(" · "));
    if (c.s1_de) lines.push("Example 1: " + c.s1_de + (c.s1_en ? " (" + c.s1_en + ")" : ""));
    if (c.s2_de) lines.push("Example 2: " + c.s2_de + (c.s2_en ? " (" + c.s2_en + ")" : ""));
    return lines.join("\n");
  }

  function apiMessages() {
    return convo.msgs.map((m, i) => ({
      role: m.role,
      content: i === 0 ? convo.context + "\n\nMy question: " + m.text : m.text,
    }));
  }

  /* ---------- tiny markdown renderer (text nodes only, no innerHTML) ---------- */

  function inline(parent, text) {
    const parts = text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\s][^*\n]*\*)/);
    for (const p of parts) {
      if (!p) continue;
      let node;
      if (p.length > 4 && p.startsWith("**") && p.endsWith("**")) {
        node = document.createElement("strong"); node.textContent = p.slice(2, -2);
      } else if (p.length > 2 && p.startsWith("`") && p.endsWith("`")) {
        node = document.createElement("strong"); node.textContent = p.slice(1, -1);
      } else if (p.length > 2 && p.startsWith("*") && p.endsWith("*")) {
        node = document.createElement("em"); node.textContent = p.slice(1, -1);
      } else node = document.createTextNode(p);
      parent.appendChild(node);
    }
  }

  function renderMarkdown(host, text) {
    host.textContent = "";
    let list = null, para = null;
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line) { list = null; para = null; continue; }
      const bullet = /^([-*•]|\d+[.)])\s+(.*)$/.exec(line);
      if (bullet) {
        const ordered = /^\d/.test(bullet[1]);
        const tag = ordered ? "OL" : "UL";
        if (!list || list.tagName !== tag) { list = document.createElement(tag); host.appendChild(list); }
        const li = document.createElement("li");
        inline(li, bullet[2]);
        list.appendChild(li);
        para = null;
        continue;
      }
      list = null;
      const heading = /^#{1,6}\s+(.*)$/.exec(line);
      if (heading) {
        const p = document.createElement("p");
        const b = document.createElement("strong");
        inline(b, heading[1]);
        p.appendChild(b);
        host.appendChild(p);
        para = null;
        continue;
      }
      if (para) para.appendChild(document.createElement("br"));
      else { para = document.createElement("p"); host.appendChild(para); }
      inline(para, line.replace(/^>\s?/, ""));
    }
  }

  /* ---------- API ---------- */

  function apiError(status, body) {
    const e = new Error((body && body.message) || "HTTP " + status);
    e.status = status;
    e.apiType = body && body.type;
    e.apiMessage = body && body.message;
    return e;
  }

  /* POSTs one request and streams the reply. onText gets the text so far. */
  async function streamReply(key, onText, signal) {
    const res = await fetch(API_URL, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": API_VERSION,
        // required for a browser to call the API directly with the user's own key
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model: model(),
        max_tokens: MAX_TOKENS,
        stream: true,
        system: SYSTEM,
        output_config: { effort: "medium" },
        messages: apiMessages(),
      }),
    });

    if (!res.ok) {
      let body = null;
      try { body = (await res.json()).error; } catch { /* not JSON */ }
      throw apiError(res.status, body);
    }

    let text = "", stop = null, buf = "";
    function feed(chunk) {
      buf += chunk;
      let m;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const raw = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const data = raw.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("\n");
        if (!data) continue;
        let ev;
        try { ev = JSON.parse(data); } catch { continue; }
        if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") {
          text += ev.delta.text;
          onText(text);
        } else if (ev.type === "message_delta" && ev.delta && ev.delta.stop_reason) {
          stop = ev.delta.stop_reason;
        } else if (ev.type === "error") {
          const overloaded = ev.error && ev.error.type === "overloaded_error";
          throw apiError(overloaded ? 529 : 500, ev.error);
        }
      }
    }

    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        feed(dec.decode(value, { stream: true }));
      }
      feed(dec.decode() + "\n\n");
    } else {
      feed((await res.text()) + "\n\n");
    }
    return { text, stop };
  }

  function explain(err) {
    const detail = err.apiMessage ? ": " + String(err.apiMessage).replace(/[.\s]+$/, "") : "";
    switch (err.status) {
      case 400: return "Anthropic rejected the request" + detail + ".";
      case 401: return "Anthropic did not accept this API key. Check or replace it in Settings → Ask Claude.";
      case 402: return "There is a billing problem on your Anthropic account" + detail + ".";
      case 403: return "This API key is not allowed to do this" + detail + ".";
      case 404: return "This model is not available for your key. Choose another model in Settings → Ask Claude.";
      case 413: return "This chat has become too long. Tap New chat and ask again.";
      case 429: return "Rate limit or spending limit reached. Wait a minute, or check your limits in the Claude Console" + detail + ".";
    }
    if (err.status >= 500) return "Claude is busy or unavailable right now. Try again in a moment.";
    if (navigator.onLine === false) return "You are offline. The chat needs internet; your flashcards keep working.";
    return "Could not reach Anthropic. Check your internet connection and try again.";
  }

  /* ---------- UI ---------- */

  function nearBottom(log) { return log.scrollHeight - log.scrollTop - log.clientHeight < 80; }
  function toBottom() { const log = $("chat-log"); log.scrollTop = log.scrollHeight; }

  function bubble(role, text) {
    const b = document.createElement("div");
    b.className = "chat-msg " + (role === "user" ? "user" : "claude");
    if (role === "user") b.textContent = text;
    else renderMarkdown(b, text);
    $("chat-log").appendChild(b);
    return b;
  }

  function note(text, isError) {
    const n = document.createElement("div");
    n.className = "chat-info" + (isError ? " error" : "");
    n.textContent = text;
    $("chat-log").appendChild(n);
    return n;
  }

  function suggestions() {
    const list = ["Explain this word and how it is used", "Give me 3 more example sentences"];
    if (card.s1_de) list.push("Explain the grammar in the example sentences");
    list.push("A trick to remember it", "Similar words I might confuse it with");
    const box = document.createElement("div");
    box.className = "chat-suggest";
    const lead = document.createElement("p");
    lead.className = "muted";
    lead.textContent = "Ask anything about this card, or tap a question:";
    box.appendChild(lead);
    for (const q of list) {
      const b = document.createElement("button");
      b.className = "btn chat-chip";
      b.textContent = q;
      b.addEventListener("click", () => send(q));
      box.appendChild(b);
    }
    return box;
  }

  function renderLog() {
    const log = $("chat-log");
    log.textContent = "";
    if (!convo.msgs.length) log.appendChild(suggestions());
    for (const m of convo.msgs) bubble(m.role, m.text);
    $("chat-new").hidden = !convo.msgs.length;
    toBottom();
  }

  function setBusy(on) {
    busy = on;
    const b = $("chat-send");
    b.textContent = on ? "Stop" : "Send";
    b.classList.toggle("btn-primary", !on);
    b.classList.toggle("btn-danger", on);
  }

  function showSetup(on) {
    $("chat-setup").hidden = !on;
    $("chat-compose").hidden = on;
    $("chat-note").hidden = on;
    if (on) { $("chat-setup-error").hidden = true; $("chat-setup-key").value = ""; }
  }

  function growInput() {
    const t = $("chat-input");
    t.style.height = "auto";
    t.style.height = Math.min(t.scrollHeight, 140) + "px";
  }

  async function send(text) {
    text = String(text || "").trim();
    if (!text || busy || !convo) return;
    const key = Store.getApiKey();
    if (!key) { showSetup(true); return; }

    const log = $("chat-log");
    for (const old of log.querySelectorAll(".chat-suggest, .chat-info.error")) old.remove();
    const mine = { role: "user", text };
    convo.msgs.push(mine);
    const myBubble = bubble("user", text);
    const reply = bubble("claude", "");
    reply.classList.add("pending");
    reply.textContent = "Thinking…";
    $("chat-input").value = "";
    growInput();
    $("chat-new").hidden = false;
    toBottom();

    setBusy(true);
    ctrl = new AbortController();
    const myConvo = convo;
    let acc = "", frame = 0;
    const paint = () => {
      frame = 0;
      if (convo !== myConvo) return;
      const stick = nearBottom(log);
      reply.classList.remove("pending");
      renderMarkdown(reply, acc);
      if (stick) toBottom();
    };

    // put the question back in the box when it got no answer
    const undo = (message) => {
      const i = myConvo.msgs.indexOf(mine);
      if (i >= 0) myConvo.msgs.splice(i, 1);
      if (convo !== myConvo) return;
      myBubble.remove();
      reply.remove();
      if (message) note(message, true);
      if (!myConvo.msgs.length && !log.querySelector(".chat-suggest")) log.insertBefore(suggestions(), log.firstChild);
      $("chat-new").hidden = !myConvo.msgs.length;
      const input = $("chat-input");
      if (!input.value) { input.value = text; growInput(); }
      toBottom();
    };

    try {
      const out = await streamReply(key, (t) => { acc = t; if (!frame) frame = requestAnimationFrame(paint); }, ctrl.signal);
      if (frame) cancelAnimationFrame(frame);
      if (out.stop === "refusal") { undo("Claude declined to answer this question. Try asking it another way."); return; }
      if (!out.text.trim()) { undo("Claude sent an empty answer. Try again."); return; }
      myConvo.msgs.push({ role: "assistant", text: out.text });
      acc = out.text;
      paint();
      if (out.stop === "max_tokens" && convo === myConvo) note("The answer was cut off because it got too long.");
    } catch (err) {
      if (frame) cancelAnimationFrame(frame);
      if (err && err.name === "AbortError") {
        if (acc.trim()) {                       // keep what was already written
          myConvo.msgs.push({ role: "assistant", text: acc });
          paint();
          if (convo === myConvo) note("Stopped.");
        } else undo("");
      } else {
        console.warn("chat:", err);
        undo(explain(err || {}));
      }
    } finally {
      ctrl = null;
      setBusy(false);
    }
  }

  function stop() { if (ctrl) ctrl.abort(); }

  /* Keep the composer above the on-screen keyboard (iOS does not resize the
   * layout viewport when the keyboard opens). */
  function fitViewport() {
    const root = $("chat");
    const vv = window.visualViewport;
    if (!vv || root.hidden) return;
    root.style.height = vv.height + "px";
    root.style.top = vv.offsetTop + "px";
  }

  function open(c) {
    if (!c || !c.de) return;
    TTS.stop();
    card = c;
    convo = convos.get(c.id);
    if (!convo) {
      convo = { context: cardContext(c), msgs: [] };
      convos.set(c.id, convo);
      if (convos.size > 40) convos.delete(convos.keys().next().value);
    }
    $("chat-card").textContent = c.de + " — " + c.en;
    $("chat").hidden = false;
    document.body.classList.add("chat-open");
    showSetup(!Store.getApiKey());
    renderLog();
    fitViewport();
  }

  function close() {
    stop();
    $("chat").hidden = true;
    document.body.classList.remove("chat-open");
    card = null;
    convo = null;
  }

  function isOpen() { return !$("chat").hidden; }

  function newChat() {
    if (!card) return;
    stop();
    convo = { context: cardContext(card), msgs: [] };
    convos.set(card.id, convo);
    renderLog();
  }

  /* ---------- Settings panel ---------- */

  function renderSettings() {
    const sel = $("chat-model-select");
    if (!sel.options.length) for (const [id, label] of MODELS) sel.add(new Option(label, id));
    sel.value = model();
    $("chat-key-note").textContent = keyLabel();
    $("chat-key-note").classList.remove("error");
    $("btn-chat-key-remove").hidden = !Store.getApiKey();
    $("chat-key-input").value = "";
  }

  function init() {
    $("chat-close").addEventListener("click", close);
    $("chat-new").addEventListener("click", newChat);
    $("chat-send").addEventListener("click", () => { if (busy) stop(); else send($("chat-input").value); });
    $("chat-input").addEventListener("input", growInput);
    $("chat-input").addEventListener("keydown", (e) => {
      // Enter sends with a real keyboard; on a phone Enter stays a line break
      if (e.key === "Enter" && !e.shiftKey && window.matchMedia("(pointer: fine)").matches) {
        e.preventDefault();
        if (!busy) send($("chat-input").value);
      }
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && isOpen()) close(); });

    $("chat-setup-save").addEventListener("click", () => {
      const problem = saveKey($("chat-setup-key").value);
      const err = $("chat-setup-error");
      err.textContent = problem;
      err.hidden = !problem;
      if (!problem) { showSetup(false); $("chat-input").focus(); }
    });

    $("btn-chat-key-save").addEventListener("click", () => {
      const problem = saveKey($("chat-key-input").value);
      if (problem) {
        $("chat-key-note").textContent = problem;
        $("chat-key-note").classList.add("error");
      } else renderSettings();
    });
    $("btn-chat-key-remove").addEventListener("click", () => { Store.clearApiKey(); renderSettings(); });
    $("chat-model-select").addEventListener("change", (e) => Store.saveSettings({ chatModel: e.target.value }));

    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", fitViewport);
      window.visualViewport.addEventListener("scroll", fitViewport);
    }
  }

  return { init, open, close, isOpen, renderSettings };
})();
