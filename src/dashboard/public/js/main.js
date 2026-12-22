// Entry point: navigation, sidebar, live stream, startup.
import { $, $$, api, esc, guard, state, toast, token } from "./core.js";
import { fmtTime, fmtTok, LOCKED_HINT, pct } from "./format.js";
import { loadActivity, projectLabel, renderCalls, renderProjectOptions, setPrompts, upsertCalls } from "./activity.js";
import { loadStrategies } from "./savings.js";
import { loadRules } from "./rules.js";
import { loadOrg } from "./org.js";

// ---------- navigation ----------
const PAGES = ["calls", "rules", "skills", "connectors", "savings", "settings"];
function showPage(page) {
  if (!PAGES.includes(page)) page = "calls";
  state.page = page;
  $$("[data-page-section]").forEach((s) => (s.hidden = s.id !== `page-${page}`));
  $$("nav.menu a").forEach((a) => a.classList.toggle("active", a.dataset.page === page));
  // Settings has no menu item: it opens from the environment menu.
  $("#crumb").textContent = $(`nav.menu a[data-page="${page}"] .lbl`)?.textContent ?? "Settings";
  setEnvMenu(false);
  if (page === "rules") guard(loadRules)();
  if (page === "savings") guard(loadStrategies)();
  if (page === "settings") guard(loadStacks)();
  if (page === "skills" || page === "connectors") guard(loadOrg)(page);
}
window.addEventListener("hashchange", () => showPage(location.hash.slice(1)));

// The top bar's button hides and shows the sidebar; the choice is kept in this browser.
function setSidebar(open) {
  $("#app").classList.toggle("nav-collapsed", !open);
  $("#nav-toggle").setAttribute("aria-expanded", String(open));
  try {
    localStorage.setItem("sidebar", open ? "open" : "closed");
  } catch {
    // Storage blocked: the sidebar just opens again next time.
  }
}
$("#nav-toggle").addEventListener("click", () => setSidebar($("#app").classList.contains("nav-collapsed")));
try {
  if (localStorage.getItem("sidebar") === "closed") setSidebar(false);
} catch {
  // Storage blocked: keep it open.
}

// ---------- sidebar / stats ----------
/** Whether a feature is on; all are on until the stats say otherwise. */
const featureOn = (f) => state.stats?.features?.[f] !== false;

function renderStats() {
  const s = state.stats;
  if (!s) return;
  // The sidebar widget and the settings page both show the mode.
  $$("#modes button, #set-mode button").forEach((b) => {
    b.classList.toggle("on", b.dataset.mode === s.mode);
    b.setAttribute("aria-pressed", String(b.dataset.mode === s.mode));
    b.disabled = !!s.modeLocked;
    // Keep the button's own tooltip to restore after a lock.
    b.dataset.title ??= b.title;
    b.title = s.modeLocked ? "Set by your organization" : b.dataset.title;
  });
  // Features: the settings page's switches; token savings off hides its page, menu item and stat card.
  $$("#page-settings [data-feature]").forEach((input) => (input.checked = featureOn(input.dataset.feature)));
  // Traces and pipelines come from the organization when logged in; token savings stay the developer's choice.
  const traces = $('#page-settings [data-feature="traces"]');
  traces.disabled = !!s.featuresLocked;
  traces.closest(".setting").classList.toggle("disabled", traces.disabled);
  traces.closest(".setting").title = traces.disabled ? LOCKED_HINT : "";
  const pipelines = $('#page-settings [data-feature="pipelines"]');
  pipelines.disabled = !!s.featuresLocked || !featureOn("traces");
  pipelines.closest(".setting").classList.toggle("disabled", pipelines.disabled);
  pipelines.closest(".setting").title = s.featuresLocked
    ? LOCKED_HINT
    : pipelines.disabled
      ? "Needs trace files: the report is set up with a project's first one."
      : "";
  // Token savings off: the page stays, showing only its "enable" screen; the stat card hides.
  const savings = featureOn("tokenSavings");
  $("[data-savings-off]").hidden = savings;
  $("#page-savings").classList.toggle("savings-off", !savings);
  $(".stat-saved").hidden = !savings;
  // Mode off checks nothing, so there are no denied calls to count.
  $(".stat-denied").hidden = s.mode === "off";
  // "Set by your organization" lines on the settings page. The sidebar mode switch only shows while the developer may choose.
  $$("[data-mode-lock]").forEach((el) => (el.hidden = !s.modeLocked));
  // Mode off: Activity and Rules show only their "turn on" card, worded for an organization without rules or the developer's
  // own choice. An organization without rules hides the sidebar switch (it has no Off); a developer's Off keeps it to switch back.
  const off = s.mode === "off";
  const companyOff = !!s.companyRulesOff && off;
  $("#side-mode").hidden = !!s.modeLocked || companyOff;
  $$("[data-off-card]").forEach((card) => {
    card.hidden = !off;
    card.closest("section").classList.toggle("mode-off", off);
  });
  $$("[data-off]").forEach((el) => (el.hidden = el.dataset.off !== (companyOff ? "company" : "self")));
  // Two stat cards, for all projects: "saved 11k of 74k", and denied calls.
  const t = s.tokens || {};
  const share = pct(t.savedTokens, t.resultTokens);
  $("#st-denied").textContent = Number(s.deniedCalls || 0).toLocaleString();
  $("#st-saved").textContent = fmtTok(t.savedTokens);
  $("#st-of").textContent = `of ${fmtTok(t.resultTokens)} · ${share}%`;
  $("#st-meter").style.width = `${Math.min(share, 100)}%`;
}

$$("#modes button, #set-mode button").forEach((b) =>
  b.addEventListener(
    "click",
    guard(async () => {
      if (b.dataset.mode === state.stats?.mode) return;
      if (
        b.dataset.mode === "monitor" &&
        state.stats?.mode === "enforce" &&
        !confirm("Switch to Monitor? You are disabling rules enforcement: your agent will be allowed to run denied commands.")
      )
        return;
      if (
        b.dataset.mode === "off" &&
        !confirm("Turn viewtower off? Tool calls are no longer checked or recorded, and results are not shortened.")
      )
        return;
      await api("PUT", "/api/mode", { mode: b.dataset.mode });
      state.stats.mode = b.dataset.mode;
      renderStats();
      toast(`Mode set to ${b.dataset.mode}`);
    })
  )
);

$("#savings-enable").addEventListener(
  "click",
  guard(async () => {
    const { features } = await api("PUT", "/api/features", { feature: "tokenSavings", on: true });
    state.stats.features = features;
    renderStats();
    guard(loadStrategies)();
    toast("Token savings on");
  })
);

// "Enable … locally" (organization without rules): one mode for rules and activity, so both turn on with Monitor.
$$("[data-enable-local]").forEach((b) =>
  b.addEventListener(
    "click",
    guard(async () => {
      await api("PUT", "/api/mode", { mode: "monitor" });
      state.stats.mode = "monitor";
      renderStats();
      toast("Rules and activity tracking enabled locally (Monitor)");
    })
  )
);

// ---------- environment menu: where settings come from (local for now), and the way to Settings ----------
function setEnvMenu(open) {
  $("#env-menu").hidden = !open;
  $("#env").setAttribute("aria-expanded", String(open));
}
$("#env").addEventListener("click", () => setEnvMenu($("#env-menu").hidden));
// Reload: rules, mode and features unlock, and the menu shows the local environment again.
$("#logout").addEventListener(
  "click",
  guard(async () => {
    await api("POST", "/api/logout");
    location.reload();
  })
);
document.addEventListener("click", (e) => {
  if (!$("#env-menu").hidden && !e.composedPath().includes($(".env-wrap"))) setEnvMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#env-menu").hidden) {
    setEnvMenu(false);
    $("#env").focus();
  }
});
function renderProvider(p) {
  $("#provider-card").hidden = !p;
  if (!p) return;
  const models = p.models
    .map(
      (m) =>
        `<div>${esc(m.label)} <span class="mono muted">${esc(m.model)}</span>${m.model === p.default_model ? ' <span class="pill">default</span>' : ""}</div>`
    )
    .join("");
  $("#provider-info").innerHTML =
    `<dt>Base URL</dt><dd class="mono">${esc(p.base_url)}</dd>` +
    `<dt>Models</dt><dd class="provider-models">${models}</dd>` +
    `<dt>API key</dt><dd>${p.key_source === "own" ? "Your own key" : "Your organization's shared key"}</dd>`;
}

/** Signed in: the environment button and menu show the organization login instead of "Local environment". Read-only. */
function renderEnv(c) {
  renderProvider(c?.provider);
  if (!c?.managed) return;
  const synced = c.lastSync ? `synced ${fmtTime(c.lastSync)}` : "not synced yet";
  // Long emails are cut with an ellipsis: the whole button and menu head show the full one on hover.
  $("#env-name").textContent = $("#env").title = c.email ?? "Signed in";
  $("#env-sub").textContent = "Organization workspace";
  $("#logout").hidden = false;
  $("#env-menu-name").textContent = $(".env-menu-head").title = c.email ?? "Signed in";
  $("#env-menu-sub").textContent =
    `Rules and organization settings come from your organization${c.version !== null ? ` (rules v${c.version}, ${synced})` : ` (${synced})`}.`;
}

// ---------- settings page ----------
async function loadStacks() {
  const { stacks } = await api("GET", "/api/stacks");
  $("#stacks").innerHTML = stacks.length
    ? stacks
        .map((s) => `<label><input type="checkbox" data-stack="${esc(s.name)}" ${s.on ? "checked" : ""} />${esc(s.name)}</label>`)
        .join("")
    : '<span class="muted">No rule names a tech stack.</span>';
}
$("#stacks").addEventListener(
  "change",
  guard(async (e) => {
    const input = e.target;
    try {
      await api("PUT", "/api/stacks", { name: input.dataset.stack, on: input.checked });
      toast(`${input.dataset.stack} ${input.checked ? "on" : "off"}`);
    } catch (err) {
      input.checked = !input.checked; // back to the stored state
      throw err;
    }
  })
);
const FEATURE_NAMES = {
  tokenSavings: "Token savings",
  traces: "Trace files",
  pipelines: "Git pipeline report",
  scriptInspection: "Script inspection",
};
$$("#page-settings [data-feature]").forEach((input) =>
  input.addEventListener(
    "change",
    guard(async () => {
      try {
        const { features } = await api("PUT", "/api/features", { feature: input.dataset.feature, on: input.checked });
        state.stats.features = features;
        toast(`${FEATURE_NAMES[input.dataset.feature]} ${input.checked ? "on" : "off"}`);
      } finally {
        renderStats(); // on failure: back to the stored state
      }
    })
  )
);

// Manual pipeline setup, for one of the projects the gateway knows.
function renderPipelineProjects() {
  $("#pipeline-project").innerHTML = state.projects
    .map((x) => `<option value="${esc(x.project)}" title="${esc(x.project)}">${esc(projectLabel(x.project))}</option>`)
    .join("");
  $("#pipeline-project").value = state.project || state.projects[0]?.project || "";
  $("#pipeline-run").disabled = !state.projects.length;
}
$("#pipeline-run").addEventListener(
  "click",
  guard(async () => {
    const { setUp } = await api("POST", "/api/pipelines", { project: $("#pipeline-project").value });
    toast(setUp.length ? `Pipeline report set up for ${setUp.join(" and ")}` : "No GitHub or GitLab CI found in this repository");
  })
);

// ---------- live stream ----------
function connect() {
  const es = new EventSource(`/api/stream?token=${encodeURIComponent(token)}`);
  // The indicator only appears while the stream is down.
  es.addEventListener("open", () => ($("#conn").hidden = true));
  es.addEventListener("error", () => ($("#conn").hidden = false));
  es.addEventListener("calls", (e) => {
    const list = JSON.parse(e.data);
    upsertCalls(list, true);
  });
  es.addEventListener("prompts", (e) => {
    const list = JSON.parse(e.data).filter((p) => !state.project || p.project === state.project);
    setPrompts(list);
    renderCalls();
  });
  es.addEventListener("stats", (e) => {
    state.stats = JSON.parse(e.data);
    renderStats();
  });
}

if (!token) {
  $("#banner").innerHTML =
    '<div class="banner error">Not connected yet. Run <code>npx viewtower dashboard</code> once in your terminal to connect this browser.</div>';
} else {
  // Stream first, then history: anything arriving in between is merged by id.
  connect();
  guard(async () => {
    state.stats = await api("GET", "/api/stats");
    renderStats();
    renderEnv(await api("GET", "/api/company"));
    showPage(location.hash.slice(1) || "calls");
    state.projects = await api("GET", "/api/projects");
    renderProjectOptions();
    renderPipelineProjects();
    await loadActivity();
  })();
}
