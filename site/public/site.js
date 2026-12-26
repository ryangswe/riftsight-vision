// SPDX-License-Identifier: Apache-2.0
// TabletopCV landing page interactions:
//  1. Drop-in hero reel activation (when data-reel-src is configured) + interactive tabletop card preview.
//  2. Accessible tabs (selection follows focus, arrow/Home/End fallback where focusgroup is unsupported,
//     and beforematch sync for hidden="until-found").
//  3. Copy buttons via Invoker Commands (`command="--copy"`) with click fallback & VoiceOver repeat handling.

const PREVIEW_CARDS = {
  c1: {
    name: "Pikachu ex",
    id: "SVI-063",
    game: "Pokémon",
    state: "Zero-shot lock (0% trained)",
  },
  c2: {
    name: "Roronoa Zoro",
    id: "OP01-025",
    game: "One Piece",
    state: "Hand overlap · held by board memory",
  },
  c3: {
    name: "Dark Magician",
    id: "LOB-005",
    game: "Yu-Gi-Oh!",
    state: "Rotated 90° · rectified lock",
  },
};

function initHeroStage() {
  const stage = document.getElementById("hero-stage");
  if (!stage) return;

  // Optional hero reel drop-in: when data-reel-src points to a real MP4/WebM, switch smoothly to video.
  const reelSrc = (stage.getAttribute("data-reel-src") || "").trim();
  const reelLayer = document.getElementById("hero-reel-layer");
  const previewCanvas = document.getElementById("preview-canvas");
  const video = document.getElementById("hero-video");
  const playBtn = document.getElementById("reel-play");
  const muteBtn = document.getElementById("reel-mute");

  if (reelSrc && reelLayer && previewCanvas && video instanceof HTMLVideoElement) {
    video.src = reelSrc;
    reelLayer.hidden = false;
    previewCanvas.hidden = true;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduced) {
      video.play().catch(() => {
        if (playBtn) playBtn.textContent = "Play";
      });
    } else if (playBtn) {
      playBtn.textContent = "Play";
      playBtn.setAttribute("aria-label", "Play hero video");
    }

    playBtn?.addEventListener("click", () => {
      if (video.paused) {
        void video.play();
        playBtn.textContent = "Pause";
        playBtn.setAttribute("aria-label", "Pause hero video");
      } else {
        video.pause();
        playBtn.textContent = "Play";
        playBtn.setAttribute("aria-label", "Play hero video");
      }
    });

    muteBtn?.addEventListener("click", () => {
      video.muted = !video.muted;
      muteBtn.textContent = video.muted ? "Unmute" : "Mute";
      muteBtn.setAttribute("aria-label", video.muted ? "Unmute hero video" : "Mute hero video");
    });
    return;
  }

  // Interactive tabletop board preview (mouse hover + click + keyboard focus).
  const sceneCards = Array.from(stage.querySelectorAll(".scene-card"));
  const hitButtons = Array.from(stage.querySelectorAll(".hit-card"));
  const nameEl = document.getElementById("readout-name");
  const idEl = document.getElementById("readout-id");
  const gameEl = document.getElementById("readout-game");
  const stateEl = document.getElementById("readout-state");

  function selectCard(cardKey) {
    const data = PREVIEW_CARDS[cardKey];
    if (!data) return;
    for (const group of sceneCards) {
      group.classList.toggle("is-active", group.getAttribute("data-card") === cardKey);
    }
    for (const btn of hitButtons) {
      btn.setAttribute("aria-pressed", btn.getAttribute("data-card") === cardKey ? "true" : "false");
    }
    if (nameEl) nameEl.textContent = data.name;
    if (idEl) idEl.textContent = data.id;
    if (gameEl) gameEl.textContent = data.game;
    if (stateEl) stateEl.textContent = data.state;
  }

  selectCard("c1");

  for (const btn of hitButtons) {
    const key = btn.getAttribute("data-card");
    if (!key) continue;
    btn.addEventListener("pointerenter", () => selectCard(key));
    btn.addEventListener("focus", () => selectCard(key));
    btn.addEventListener("click", () => selectCard(key));
  }
}

function initTabs() {
  const tablist = document.querySelector('[role="tablist"]');
  if (!tablist) return;
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  const panels = tabs
    .map((tab) => document.querySelector(`[role="tabpanel"][aria-labelledby="${tab.id}"]`))
    .filter((panel) => panel instanceof HTMLElement);

  if (tabs.length === 0 || panels.length !== tabs.length) return;

  function activate(selected, moveFocus = false) {
    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i];
      const panel = panels[i];
      const isSelected = tab === selected;
      tab.setAttribute("aria-selected", isSelected ? "true" : "false");
      tab.toggleAttribute("focusgroupstart", isSelected);
      // Fallback roving tabindex for browsers without native focusgroup (Firefox / Safari).
      if (!Object.hasOwn(HTMLElement.prototype, "focusGroup")) {
        tab.tabIndex = isSelected ? 0 : -1;
      }
      if (isSelected) {
        panel.removeAttribute("hidden");
      } else {
        panel.setAttribute("hidden", "until-found");
      }
    }
    selected.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (moveFocus) selected.focus();
  }

  // Initialize roving tabindex fallback cleanly.
  const initial = tabs.find((t) => t.getAttribute("aria-selected") === "true") || tabs[0];
  activate(initial, false);

  for (const tab of tabs) {
    tab.addEventListener("click", () => activate(tab, false));
    tab.addEventListener("focus", () => activate(tab, false));
  }

  // Keyboard arrow / Home / End navigation fallback when native focusgroup is unavailable.
  tablist.addEventListener("keydown", (event) => {
    const index = tabs.indexOf(document.activeElement);
    if (index < 0) return;
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next >= 0) {
      event.preventDefault();
      activate(tabs[next], true);
    }
  });

  // Sync tab selection when browser Find-in-Page reveals a hidden="until-found" panel.
  for (let i = 0; i < panels.length; i += 1) {
    const panel = panels[i];
    const tab = tabs[i];
    panel.addEventListener("beforematch", () => activate(tab, false));
  }
}

function initCopyButtons() {
  const timers = new WeakMap();
  let lastMessage = "";

  function report(button, ok) {
    const tip = button.nextElementSibling;
    if (!(tip instanceof HTMLElement)) return;
    clearTimeout(timers.get(button));
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
    let message = ok ? "Copied" : "Copy failed";
    // Ensure VoiceOver announces repeated copies cleanly.
    if (message === lastMessage) message += "\u00A0";
    lastMessage = message;
    tip.textContent = "";
    void button.offsetWidth;
    button.setAttribute(ok ? "data-copied" : "data-failed", "");
    requestAnimationFrame(() => {
      tip.textContent = message;
    });
    timers.set(
      button,
      setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        tip.textContent = "";
      }, 2000),
    );
  }

  async function copy(button, target) {
    const text = target.matches("input, textarea") ? target.value : target.innerText.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      report(button, true);
    } catch {
      report(button, false);
    }
  }

  if ("CommandEvent" in window) {
    document.addEventListener(
      "command",
      (event) => {
        if (event.command === "--copy" && event.source instanceof HTMLElement && event.target instanceof HTMLElement) {
          void copy(event.source, event.target);
        }
      },
      true,
    );
  } else {
    document.addEventListener("click", (event) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const button = event.target.closest('button[command="--copy"]');
      if (!(button instanceof HTMLElement)) return;
      const targetId = button.getAttribute("commandfor");
      const target = targetId ? document.getElementById(targetId) : null;
      if (target) void copy(button, target);
    });
  }
}

initHeroStage();
initTabs();
initCopyButtons();
