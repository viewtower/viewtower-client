// Skills and Connectors pages: the company's, read-only. Built like the rule groups: filter, click an item to open it.
import { $, api, esc } from "./core.js";
import { renderMarkdown } from "./markdown.js";

const PAGES = {
  skills: {
    noun: "skill",
    icon: "i-inbox",
    flag: "skills_enabled",
    items: (c) => c.skills,
    text: (s) => s.description,
    body: (s) =>
      `<p class="muted small">In Claude Code: <span class="mono">/viewtower-org:${esc(s.name)}</span> · In Codex: <span class="mono">$viewtower-${esc(s.name)}</span> · In opencode: <span class="mono">@viewtower-${esc(s.name)}</span></p>
       <div class="prompt-content">${renderMarkdown(s.content || "_No content._")}</div>`,
  },
  connectors: {
    noun: "connector",
    icon: "i-laptop",
    flag: "connectors_enabled",
    items: (c) => c.mcpServers,
    text: (s) => s.url,
    body: (s) =>
      `<p class="mono">${esc(s.url)}</p>
       <p class="muted small">Sign in with <span class="mono">/mcp</span> in Claude Code (plugin:viewtower-org:${esc(s.name)}).
       Codex and opencode: <span class="mono">viewtower-${esc(s.name)}</span>; new or changed connectors apply after restarting the app.</p>`,
  },
};

const open = new Set();
let company = { skills: [], mcpServers: [], config: null };

/** The empty or disabled screen; no button, because only company admins change these in viewtower.ai. */
function stateCard(icon, label, title, text) {
  return `<div class="state-card">
    <span class="state-icon"><svg class="icon"><use href="#${icon}"/></svg></span>
    <span class="state-label">${label}</span><h2>${title}</h2><p>${text}</p>
  </div>`;
}

export async function loadOrg(page) {
  company = await api("GET", "/api/company");
  renderOrg(page);
}

function renderOrg(page) {
  const p = PAGES[page];
  const all = p.items(company);
  const Noun = p.noun[0].toUpperCase() + p.noun.slice(1);
  // No company config (local setup): everything counts as enabled.
  const state =
    company.config?.[p.flag] === false
      ? stateCard(p.icon, "Disabled", `${Noun}s are disabled`, `Your company has not enabled ${p.noun}s in viewtower.ai.`)
      : all.length
        ? ""
        : stateCard(
            p.icon,
            "Empty",
            `No ${p.noun}s yet`,
            `${Noun}s your company adds in viewtower.ai show up here and in your coding agent.`
          );
  $(`#${page}-state`).innerHTML = state;
  $(`#${page}-list`).closest(".card").hidden = !!state;
  const q = $(`#${page}-filter`).value.trim().toLowerCase();
  const shown = all.filter((s) => !q || `${s.name} ${p.text(s)}`.toLowerCase().includes(q));
  $(`#${page}-count`).textContent = `${all.length} ${p.noun}${all.length === 1 ? "" : "s"} from your company`;
  $(`#${page}-list`).innerHTML = shown.length
    ? shown
        .map((s) => {
          const key = `${page}:${s.name}`;
          const isOpen = open.has(key);
          return `<div class="rg${isOpen ? " open" : ""}" data-key="${esc(key)}">
            <div class="rg-head">
              <button class="rg-main" aria-expanded="${isOpen}">
                <svg class="icon chev"><use href="#i-chevron"/></svg>
                <span class="rg-text"><span class="rg-title">${esc(s.name)}</span><span class="rg-desc">${esc(p.text(s))}</span></span>
              </button>
            </div>
            ${isOpen ? `<div class="rg-body org-body">${p.body(s)}</div>` : ""}
          </div>`;
        })
        .join("")
    : `<div class="empty">No match.</div>`;
}

for (const page of Object.keys(PAGES)) {
  $(`#${page}-filter`).addEventListener("input", () => renderOrg(page));
  $(`#${page}-list`).addEventListener("click", (e) => {
    const key = e.target.closest(".rg-main")?.closest(".rg").dataset.key;
    if (!key) return;
    if (!open.delete(key)) open.add(key);
    renderOrg(page);
  });
}
