// Page glue: select a change, keyboard, theme, and the chain recompute. The HTML is complete without it.
(function () {
  "use strict";

  const body = document.body;
  const rows = Array.from(document.querySelectorAll(".row"));
  const cards = Array.from(document.querySelectorAll(".card"));
  const detail = document.querySelector(".detail");
  const narrow = window.matchMedia("(max-width: 959px)");
  let selected = 0;

  // Below 960px the open card sits under its row; above, every card stays in the detail column.
  function place() {
    for (const card of cards) detail.appendChild(card);
    if (narrow.matches && rows[selected]) rows[selected].parentElement.appendChild(cards[selected]);
  }

  function select(index, focusRow) {
    if (index < 0 || index >= rows.length) return;
    selected = index;
    rows.forEach((row, i) => {
      if (i === index) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
      cards[i].classList.toggle("selected", i === index);
    });
    place();
    detail.scrollTop = 0;
    if (focusRow) {
      rows[index].focus({ preventScroll: true });
      rows[index].scrollIntoView({ block: "nearest" });
    }
  }

  rows.forEach((row, i) => {
    row.addEventListener("click", (event) => {
      event.preventDefault();
      select(i, false);
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : body;
    const inDetail = Boolean(target.closest(".card"));
    if (event.key === "Escape") {
      select(selected, true);
      return;
    }
    if (inDetail || target.closest("button, summary")) return;
    if (event.key === "j" || event.key === "ArrowDown") select(selected + 1, true);
    else if (event.key === "k" || event.key === "ArrowUp") select(selected - 1, true);
    else if (event.key === "Enter" && target.closest(".row")) {
      select(rows.indexOf(target.closest(".row")), false);
      cards[selected].focus();
    } else return;
    event.preventDefault();
  });

  const buttons = Array.from(document.querySelectorAll("[data-theme-choice]"));
  function applyTheme(choice) {
    if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
    else delete document.documentElement.dataset.theme;
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.themeChoice === choice));
  }
  let stored = "system";
  try {
    stored = window.localStorage.getItem("nightshift-theme") || "system";
  } catch {
    // Storage can be refused for file:// pages; the system theme is used.
  }
  applyTheme(stored);
  for (const button of buttons) {
    button.addEventListener("click", () => {
      applyTheme(button.dataset.themeChoice);
      try {
        window.localStorage.setItem("nightshift-theme", button.dataset.themeChoice);
      } catch {
        // The choice then lasts only for this page.
      }
    });
  }

  function setText(selector, text) {
    for (const node of document.querySelectorAll(selector)) node.textContent = text;
  }

  function checkChain() {
    const chain = window.NightshiftChain;
    const data = JSON.parse(document.getElementById("chain-data").textContent);
    const anchor = data.anchor.recorded === false ? undefined : data.anchor;
    const result = chain.verifyChain(data.entries, anchor);
    const chip = document.querySelector("[data-chip]");
    if (result.ok) {
      const total = result.count;
      chip.classList.add("verified");
      setText("[data-chip-text]", `Chain verified · ${total} records`);
      setText("[data-chain-heading]", "This page checked the chain itself.");
      setText(
        "[data-chain-summary]",
        `It recomputed the fingerprint of all ${total} records from their contents. All ${total} match, and each points back to the one before it.`,
      );
      return;
    }
    const broken = chain.describeBreak(result);
    body.classList.add("chain-broken");
    chip.classList.add("broken");
    setText("[data-chip-text]", broken.chip);
    setText("[data-verdict]", broken.verdict);
    setText("[data-chain-heading]", broken.heading);
    setText("[data-chain-summary]", `${broken.body} ${broken.warning}`);
    for (const node of document.querySelectorAll("[data-last]")) {
      node.classList.toggle("unverified", Number(node.dataset.last) >= result.brokenAt);
    }
  }

  body.classList.add("js");
  narrow.addEventListener("change", place);
  place();
  checkChain();
})();
