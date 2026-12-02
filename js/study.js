/* study.js — review (SM-2 scheduled) and cram sessions, card rendering. */
"use strict";

const Study = (() => {
  const REQUEUE_HORIZON = 15 * 60 * 1000; // re-show within session if due this soon

  let mode = null;          // 'review' | 'cram'
  let sourceCards = null;   // explicit card list (e.g. bookmarks) instead of selected decks
  let queue = [];           // cards waiting
  let current = null;
  let initialCount = 0;
  let doneCount = 0;
  let flipped = false;
  let extraNew = 0;         // extra new cards granted beyond today's limit
  let unseenLeft = 0;       // unseen cards in the selection not taken into this session
  const MORE_NEW = 20;

  const $ = (id) => document.getElementById(id);

  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  /* ---------- queue building ---------- */

  async function buildQueue(m) {
    unseenLeft = 0;
    let cards;
    if (sourceCards) {
      cards = sourceCards;
    } else {
      const sel = Store.getSettings().selectedDecks;
      const res = await Decks.getCardsMulti(sel);
      cards = res.cards;
      if (res.failures.length) App.showNotice(res.failures.join(" "));
    }

    if (m === "cram") return shuffle(cards.slice());

    const now = Date.now();
    const learning = [], review = [], fresh = [];
    for (const c of cards) {
      const rec = Store.getRec(c.id);
      if (!rec) { fresh.push(c); continue; }
      if ((rec.st === "learn" || rec.st === "relearn") && SRS.isDueToday(rec, now)) learning.push(c);
      else if (SRS.isDueToday(rec, now)) review.push(c);
    }
    learning.sort((a, b) => Store.getRec(a.id).due - Store.getRec(b.id).due);
    review.sort((a, b) => Store.getRec(a.id).due - Store.getRec(b.id).due);
    // extraNew: "Learn N more new cards" on top of today's limit (not saved)
    const take = Math.min(fresh.length, Store.newAllowance() + extraNew);
    unseenLeft = sourceCards ? 0 : fresh.length - take;
    return [...learning, ...review, ...shuffle(fresh).slice(0, take)];
  }

  /* ---------- rendering ---------- */

  function chipRow(card) {
    const row = document.createElement("div");
    row.className = "chip-row";
    const chips = [card._lessonLabel, card.topic, card.type === "phrase" ? "phrase" : null];
    for (const text of chips) {
      if (!text) continue;
      const c = document.createElement("span");
      c.className = "chip";
      c.textContent = text;
      row.appendChild(c);
    }
    return row;
  }

  function germanWordLine(card, big) {
    const line = document.createElement("div");
    line.className = "word-line";
    const w = document.createElement("div");
    w.className = big ? "word-main" : "word-main";
    w.lang = "de";
    w.textContent = card.de;
    line.appendChild(w);
    line.appendChild(TTS.button(card.de, card.de));
    return line;
  }

  /* Plural line. Deck cards carry `plural_full` ("die Abflüge", "(no plural)",
   * "(plural only)"); imported decks without it fall back to the printed marker. */
  function pluralLine(card) {
    const full = card.plural_full;
    if (!full) {
      if (!card.plural) return null;
      const p = document.createElement("div");
      p.className = "word-sub";
      p.textContent = "Plural: " + card.plural;
      return p;
    }
    const p = document.createElement("div");
    p.className = "word-sub plural-line";
    if (full.charAt(0) === "(") {            // (no plural) / (plural only)
      p.textContent = full === "(plural only)" ? "Used only in the plural" : "No plural — singular only";
      return p;
    }
    p.appendChild(document.createTextNode("Plural: "));
    const form = document.createElement("span");
    form.className = "plural-form";
    form.lang = "de";
    form.textContent = full;
    p.appendChild(form);
    if (/^[-¨]/.test(card.plural || "") && card.plural.length <= 4) {
      p.appendChild(document.createTextNode(" (" + card.plural + ")"));
    }
    // speak the first variant, without the brackets used for optional parts
    const spoken = full.split(" / ")[0].replace(/[\[\]()]/g, "");
    p.appendChild(TTS.button(spoken, "plural " + spoken));
    return p;
  }

  /* Grammar notes under an example sentence; notes are joined with " · " in the data. */
  function hintNode(hint) {
    if (!hint) return null;
    const box = document.createElement("div");
    box.className = "hint-line";
    for (const note of String(hint).split(" · ")) {
      if (!note.trim()) continue;
      const n = document.createElement("div");
      const cut = note.indexOf(": ");
      if (cut > 0 && cut < 60) {              // "<German fragment>: <rule>"
        const frag = document.createElement("span");
        frag.className = "hint-frag";
        frag.lang = "de";
        frag.textContent = note.slice(0, cut);
        n.append(frag, document.createTextNode(note.slice(cut)));
      } else n.textContent = note;
      box.appendChild(n);
    }
    return box.childNodes.length ? box : null;
  }

  function example(deText, enText, hint) {
    if (!deText) return null;
    const box = document.createElement("div");
    box.className = "example";
    const deLine = document.createElement("div");
    deLine.className = "de-line";
    deLine.appendChild(TTS.button(deText, deText));
    const span = document.createElement("span");
    span.lang = "de";
    span.textContent = deText;
    deLine.appendChild(span);
    box.appendChild(deLine);
    if (enText) {
      const enLine = document.createElement("div");
      enLine.className = "en-line";
      enLine.textContent = enText;
      box.appendChild(enLine);
    }
    const h = hintNode(hint);
    if (h) box.appendChild(h);
    return box;
  }

  function renderFront(card) {
    const el = $("card-front");
    el.innerHTML = "";
    const dir = Store.getSettings().direction;
    if (dir === "de-en") {
      el.appendChild(germanWordLine(card, true));
      const pl = pluralLine(card);
      if (pl) el.appendChild(pl);
    } else {
      const w = document.createElement("div");
      w.className = "word-main";
      w.textContent = card.en;
      el.appendChild(w);
    }
    el.appendChild(chipRow(card));
  }

  function renderBack(card) {
    const el = $("card-back");
    el.innerHTML = "";
    const dir = Store.getSettings().direction;

    if (dir === "de-en") {
      el.appendChild(germanWordLine(card, true));
      const pl = pluralLine(card);
      if (pl) el.appendChild(pl);
      const hr = document.createElement("hr"); hr.className = "divider";
      el.appendChild(hr);
      const en = document.createElement("div");
      en.className = "word-main";
      en.textContent = card.en;
      el.appendChild(en);
    } else {
      const en = document.createElement("div");
      en.className = "word-main";
      en.textContent = card.en;
      el.appendChild(en);
      const hr = document.createElement("hr"); hr.className = "divider";
      el.appendChild(hr);
      el.appendChild(germanWordLine(card, true));
      const pl = pluralLine(card);
      if (pl) el.appendChild(pl);
    }

    const ex1 = example(card.s1_de, card.s1_en, card.s1_hint);
    const ex2 = example(card.s2_de, card.s2_en, card.s2_hint);
    if (ex1) el.appendChild(ex1);
    if (ex2) el.appendChild(ex2);
    el.appendChild(chipRow(card));
  }

  function updateProgress() {
    const total = initialCount || 1;
    const pct = Math.min(100, Math.round((doneCount / total) * 100));
    $("study-progress").style.width = pct + "%";
    $("study-count").textContent = doneCount + " / " + initialCount;
  }

  function gradeLabels() {
    const names = ["Again", "Hard", "Good", "Easy"];
    const buttons = document.querySelectorAll("#grade-buttons .grade");
    buttons.forEach((b, i) => {
      b.innerHTML = "";
      b.appendChild(document.createTextNode(names[i]));
      if (mode === "review") {
        const small = document.createElement("small");
        small.textContent = SRS.previewIvl(Store.getRec(current.id), i, Date.now());
        b.appendChild(small);
      }
    });
  }

  function showNext() {
    TTS.stop();
    flipped = false;
    const now = Date.now();

    // skip queued learning cards that are not yet due; if everything left is
    // "waiting", show the soonest one anyway rather than stalling the session
    if (mode === "review" && queue.length) {
      const ready = queue.findIndex(c => {
        const rec = Store.getRec(c.id);
        return !rec || rec.due <= now;
      });
      if (ready > 0) queue.unshift(queue.splice(ready, 1)[0]);
    }

    current = queue.shift() || null;
    updateProgress();
    App.refreshBookmarkBtn();

    if (!current) {
      $("study-card").hidden = true;
      $("study-actions").hidden = true;
      $("study-done").hidden = false;
      const more = mode === "review" && !sourceCards && unseenLeft > 0;
      $("study-done-msg").textContent =
        sourceCards ? "Bookmark review complete." :
        mode === "cram" ? "Cram round complete." :
        more ? `No more cards due right now. Well done! You have reached today's limit of ${Store.newPerDay()} new cards; ${unseenLeft} unseen card${unseenLeft === 1 ? "" : "s"} left in the selected decks.`
        : "No more cards due right now. Well done!";
      const btn = $("btn-study-more");
      btn.hidden = !more;
      btn.textContent = `+ Learn ${Math.min(MORE_NEW, unseenLeft)} more new card${Math.min(MORE_NEW, unseenLeft) === 1 ? "" : "s"}`;
      return;
    }
    $("study-card").hidden = false;
    $("study-actions").hidden = false;
    $("study-done").hidden = true;
    renderFront(current);
    $("card-front").hidden = false;
    $("card-back").hidden = true;
    $("btn-flip").hidden = false;
    $("grade-buttons").hidden = true;
    $("btn-ask").hidden = true;
  }

  function flip() {
    if (!current || flipped) return;
    flipped = true;
    renderBack(current);
    $("card-front").hidden = true;
    $("card-back").hidden = false;
    $("btn-flip").hidden = true;
    $("grade-buttons").hidden = false;
    $("btn-ask").hidden = false;
    gradeLabels();
    // Speak the German word as part of the Show-answer tap itself (a user
    // gesture — keep this synchronous). Never the English. Settings can turn it off.
    if (Store.getSettings().speakOnFlip !== false && current.de) {
      TTS.speak(current.de, $("card-back").querySelector(".word-line .tts-btn"));
    }
  }

  function gradeCurrent(g) {
    if (!current || !flipped) return;
    const now = Date.now();

    if (mode === "review") {
      const prev = Store.getRec(current.id);
      if (!prev) Store.bumpNewIntroduced();
      const rec = SRS.grade(prev, g, now);
      Store.setRec(current.id, rec);
      if (rec.due - now <= REQUEUE_HORIZON) {
        queue.push(current);           // still in learning steps — see it again soon
      } else {
        doneCount += 1;
      }
    } else {
      // cram: no schedule changes; Again re-queues, everything else completes
      if (g === 0) queue.push(current);
      else doneCount += 1;
    }
    App.updateDueBadge();
    showNext();
  }

  /* start(mode, cards?) — cards overrides the selected-deck source (bookmark review) */
  async function start(m, cards, more) {
    mode = m;
    sourceCards = Array.isArray(cards) ? cards : null;
    extraNew = more ? MORE_NEW : 0;
    queue = await buildQueue(m);
    initialCount = queue.length;
    doneCount = 0;
    if (!initialCount && m === "review" && !sourceCards && unseenLeft > 0) {
      // nothing due, but today's new-card limit is used up: offer more
      const n = Math.min(MORE_NEW, unseenLeft);
      const yes = await App.modal("Today's new cards are done",
        `Nothing is due, and you have learned today's ${Store.newPerDay()} new cards. ` +
        `Learn ${n} more new card${n === 1 ? "" : "s"} now? (You can change the daily limit in Settings.)`,
        { okLabel: `Learn ${n} more` });
      if (!yes) return false;
      return start(m, cards, true);
    }
    if (!initialCount) {
      App.showNotice(m === "review"
        ? "Nothing due right now in the selected decks. Try Cram, or come back later."
        : "The selected decks contain no cards.");
      return false;
    }
    showNext();
    return true;
  }

  function exit() {
    TTS.stop();
    mode = null;
    sourceCards = null;
    queue = [];
    current = null;
  }

  function isFlipped() { return flipped; }
  function currentCard() { return current; }

  /* "+ Learn 20 more new cards" on the finished screen */
  function learnMore() { return start("review", null, true); }

  return { start, learnMore, flip, gradeCurrent, exit, isFlipped, currentCard, pluralLine, hintNode };
})();
