// Allow dialog: add an allow rule for a denied call, straight from its details.
// An organization admin adds it to the organization instead, into one of the organization's rule groups.
import { $, $$, api, esc, guard, loadStackOptions, parseStacks, toast } from "./core.js";
import { foundLine, orgAdmin } from "./format.js";

const dialog = $("#allow-dialog");
let current = null; // { call, groups, onChange, onLeave }

const companyGroups = (groups) => groups.filter((g) => g.key.startsWith("company-"));

/** Where the rule goes: the group for calls allowed from the activity, unless another is picked. */
function groupSelect(groups) {
  if (orgAdmin()) {
    const options = companyGroups(groups)
      .map((g) => `<option value="${g.id}">${esc(g.title)}</option>`)
      .join("");
    return `<label class="allow-group">Add the rule to
      <select class="sm" data-group${options ? "" : " disabled"}>${options}</select></label>`;
  }
  const approved = groups.find((g) => g.key === "approved");
  const options = groups
    .filter((g) => g !== approved)
    .map((g) => `<option value="${g.id}">${esc(g.title)}</option>`)
    .join("");
  return `<label class="allow-group">Add the rule to
    <select class="sm" data-group><option value="">${esc(approved ? approved.title : "The agent is allowed to make calls you allowed from the activity")}</option>${options}</select></label>`;
}

function render(call, o, groups) {
  const head = `<div class="allow-call mono">${esc(call.tool)}: ${esc(call.summary)}</div>`;
  if (o.state === "allowed") {
    return `${head}<div class="allow-meta">The current rules already allow this call, so there is nothing to add.</div>`;
  }
  if (o.state === "denied-by-rule") {
    const r = o.rule;
    return `${head}
      <div>Denied by deny rule #${r.id} <code>${esc(r.rule)}</code>${r.group ? ` · ${esc(r.group)}` : ""}${r.note ? ` · ${esc(r.note)}` : ""}</div>
      ${o.found ? `<div>${foundLine(o.found)}</div>` : ""}
      <div class="allow-meta">Deny rules always win over allow rules, so adding an allow rule would not change this. Switch the deny rule off to let calls like this through.</div>
      <div class="allow-row">${
        orgAdmin()
          ? `<button class="btn sm ghost-danger" type="button" data-act="remove-deny" data-rule="${esc(r.rule)}">Remove deny rule from organization</button>`
          : `<button class="btn sm ghost-danger" type="button" data-act="disable" data-rule="${r.id}">Switch off rule #${r.id}</button>`
      }
        <a href="#rules">Open the rules</a></div>`;
  }
  if (o.state === "uninspectable") {
    return `${head}<div>The script could not be inspected: ${esc(o.detail)}.</div>
      <div class="allow-meta">An allow rule cannot cover it. If the script is trusted, switch off Script inspection in the Settings.</div>`;
  }
  const rules = (list) => list.map((x) => `<code>${esc(x)}</code>`).join("<br>");
  // Org admin: every choice adds to the organization; with no organization group there is nowhere to add.
  const org = orgAdmin();
  const off = org && !companyGroups(groups).length ? " disabled" : "";
  const add = (label) => (org ? "Add to organization" : label);
  return `${head}
    ${o.uncovered.length > 1 ? `<div class="allow-meta">Not covered: ${o.uncovered.map((u) => `<code class="chip">${esc(u)}</code>`).join(" ")}</div>` : ""}
    <div class="choices">
      <div class="choice"><div class="t">Exact</div><div>${rules(o.exact)}</div>
        <div><button class="btn sm" type="button" data-act="exact"${off}>${add("Allow exact")}</button></div></div>
      <div class="choice rec"><div class="t">Broad · recommended</div><div>${rules(o.broad)}</div>
        <div><button class="btn sm primary" type="button" data-act="broad"${off}>${add("Allow broad")}</button></div></div>
    </div>
    <div class="allow-row">${groupSelect(groups)}<span class="grow"></span>
      <button class="btn sm" type="button" data-act="custom-toggle">Custom rule…</button></div>
    <div class="allow-row">
      <input type="text" data-note placeholder="Comment (optional)" aria-label="Comment" />
      <input type="text" data-stacks list="stack-options" placeholder="Tech stacks, e.g. npm, python (optional)" aria-label="Tech stacks" />
    </div>
    ${org && !companyGroups(groups).length ? '<div class="allow-meta">Create a rule group in the portal first.</div>' : ""}
    <div class="allow-custom" hidden>
      <textarea class="mono" aria-label="Allow rules, one per line">${esc(o.broad.join("\n"))}</textarea>
      <div class="allow-row"><span class="grow"></span><button class="btn sm primary" type="button" data-act="custom"${off}>${add("Allow with these rules")}</button></div>
    </div>`;
}

/** Opens the dialog for a call. onChange runs after a rule changed, onLeave when a link leaves the page. */
export async function openAllowDialog(call, { onChange = () => {}, onLeave = () => {} } = {}) {
  const [options, groups] = await Promise.all([api("GET", `/api/calls/${call.id}/allow`), api("GET", "/api/rule-groups")]);
  current = { call, groups, onChange, onLeave };
  loadStackOptions();
  $("#allow-title").textContent =
    orgAdmin() && options.state === "unlisted" ? "Add allow rule to organization" : "Allow this call";
  $("#allow-body").innerHTML = render(call, options, groups);
  dialog.showModal();
}

$("#allow-body").addEventListener(
  "click",
  guard(async (e) => {
    if (!current) return;
    if (e.target.closest("a")) {
      dialog.close();
      current.onLeave();
      return;
    }
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === "custom-toggle") {
      const box = $("#allow-body .allow-custom");
      box.hidden = !box.hidden;
      return;
    }
    if (act === "disable") {
      await api("PATCH", `/api/rules/${btn.dataset.rule}`, { enabled: false });
      toast(`Rule #${btn.dataset.rule} switched off`);
    } else if (act === "remove-deny") {
      if (!confirm("Removes this for all organization members.")) return;
      const r = await api("POST", `/api/calls/${current.call.id}/remove-deny`, { rule: btn.dataset.rule });
      toast(`Deny rule removed from organization${r.synced === false ? ". Applies on next sync." : ""}`);
    } else {
      const body = {
        mode: act,
        note: $("#allow-body [data-note]").value,
        techStacks: parseStacks($("#allow-body [data-stacks]").value),
      };
      if (act === "custom") body.rule = $("#allow-body textarea").value;
      const group = $("#allow-body [data-group]").value;
      if (group) body.groupId = Number(group);
      if (group) body.groupKey = current.groups.find((g) => g.id === body.groupId)?.key;
      const adds = $$('#allow-body [data-act="exact"], #allow-body [data-act="broad"], #allow-body [data-act="custom"]');
      adds.forEach((b) => (b.disabled = true));
      btn.classList.add("loading");
      btn.setAttribute("aria-busy", "true");
      try {
        const r = await api("POST", `/api/calls/${current.call.id}/allow`, body);
        const where = orgAdmin() ? "Added to organization" : "Allowed";
        toast(`${where}: ${r.rules.join(", ")}${r.synced === false ? ". Applies on next sync." : ""}`);
      } finally {
        adds.forEach((b) => (b.disabled = false));
        btn.classList.remove("loading");
        btn.removeAttribute("aria-busy");
      }
    }
    dialog.close();
    current.onChange();
  })
);
$$("#allow-dialog [data-close]").forEach((b) => b.addEventListener("click", () => dialog.close()));
