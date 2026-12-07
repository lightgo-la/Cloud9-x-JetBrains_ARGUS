// The report coaches hand to the team: scouting, draft, game plans and simulation of the current matchup
// as one self-contained page (inline styles and images, no scripts). The same page is shown in the
// dialog, printed (or saved as PDF by the browser) and downloaded.
import { t, getLang } from "./i18n.js";
import { escapeHtml as esc } from "./md.js";

const $ = (id) => document.getElementById(id);
let build = () => ({ html: "", name: "argus-report" });
let current = null;

const CSS = `
  :root { color-scheme: light; font: 14px/1.5 system-ui, "Segoe UI", "Malgun Gothic", sans-serif; }
  body { margin: 0 auto; padding: 24px; max-width: 900px; color: #1a1a1a; background: #fff; }
  h1 { font-size: 24px; margin: 0 0 4px; } h2 { font-size: 18px; margin: 28px 0 8px; padding-bottom: 4px; border-bottom: 2px solid #1a1a1a; }
  h3 { font-size: 15px; margin: 16px 0 6px; } p { margin: 4px 0; } ul { margin: 4px 0; padding-left: 20px; }
  .muted { color: #5c5c5c; } .small { font-size: 12px; }
  .note { border-left: 3px solid #b97800; background: #fff7e6; padding: 6px 10px; margin: 8px 0; font-size: 13px; }
  .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 8px; }
  .fact { border: 1px solid #d5d5d5; border-radius: 6px; padding: 8px 10px; } .fact b { display: block; font-size: 16px; }
  .maps { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; margin: 12px 0; }
  figure { margin: 0; } img { width: 100%; border-radius: 6px; } figcaption { font-size: 12px; color: #5c5c5c; }
  .scroll { overflow-x: auto; } table { border-collapse: collapse; width: 100%; font-size: 13px; margin: 6px 0; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid #d5d5d5; vertical-align: top; } th { color: #5c5c5c; font-weight: 600; }
  .plan { border: 1px solid #d5d5d5; border-radius: 6px; padding: 10px 12px; margin: 10px 0; } .plan h3 { margin-top: 0; }
  .swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; }
  @page { margin: 14mm; }
  @media print { body { padding: 0; max-width: none; } h2, h3 { break-after: avoid; } .plan, .fact, figure, tr { break-inside: avoid; } * { print-color-adjust: exact; -webkit-print-color-adjust: exact; } }
  @media (max-width: 600px) { body { padding: 14px; } }`;

const table = (head, rows) => (rows.length ? `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : "");
const list = (title, items) => (items?.length ? `<p><b>${esc(title)}</b></p><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
const notes = (items) => items.map((n) => `<div class="note">${esc(n)}</div>`).join("");

/** `d` holds plain texts and numbers already formatted for the current language; everything is escaped here. */
export function reportHtml(d) {
  const scouting = d.scouting
    ? `<div class="facts">${d.scouting.facts.map(([k, v]) => `<div class="fact"><span class="muted small">${esc(k)}</span><b>${esc(v)}</b></div>`).join("")}</div>
       ${notes(d.scouting.notes)}
       <div class="maps">${d.scouting.maps.map((m) => `<figure><img src="${esc(m.src)}" alt="${esc(m.caption)}"><figcaption>${esc(m.caption)}${m.legend.length ? `<br>${m.legend.map((l) => `<span class="swatch" style="background:${esc(l.color)}"></span>${esc(l.label)}`).join(" &nbsp; ")}` : ""}</figcaption></figure>`).join("")}</div>
       ${d.scouting.league ? `<h3>${esc(d.scouting.league.title)}</h3>${table(["", "", "", ""], d.scouting.league.rows)}<p class="muted small">${esc(d.scouting.league.note)}</p>` : ""}
       <h3>${esc(t("formation"))}</h3>${table(d.scouting.formation.map((x) => x[0]), [d.scouting.formation.map((x) => x[1])])}
       <h3>${esc(t("rep_pool"))}</h3>${table([t("rep_role"), t("rep_champions")], d.scouting.pool)}
       <h3>${esc(t("per_game"))}</h3>${table(d.scouting.games.head, d.scouting.games.rows)}
       ${list(t("implications"), d.scouting.implications)}`
    : `<p class="muted">${esc(t("rep_no_opponent"))}</p>`;
  const draft = d.draft.games.length ? d.draft.games.map((g) => `<h3>${esc(g.title)}</h3>${table(["", t("ban"), t("pick")], g.rows)}${list(t("rep_warnings"), g.warnings)}`).join("") : `<p class="muted">${esc(t("rep_no_draft"))}</p>`;
  const plans = d.plans.length
    ? d.plans
        .map((p) => `<div class="plan"><h3>${esc(p.title)}</h3><p>${esc(p.summary)}</p>${table(p.plan.map((x) => x[0]).slice(0, 5), [p.plan.map((x) => x[1]).slice(0, 5)])}${table(p.plan.map((x) => x[0]).slice(5), [p.plan.map((x) => x[1]).slice(5)])}
          ${(p.phases ?? []).map((x) => `<p><b>${esc(x.window)}</b> ${esc(x.goal)}</p><ul>${x.actions.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>`).join("")}
          ${list(t("sc_win_conditions"), p.win_conditions)}${list(t("sc_risks"), p.risks)}${p.opponent_response ? `<p><b>${esc(t("sc_response"))}</b> ${esc(p.opponent_response)}</p>` : ""}${list(t("sc_evidence"), p.evidence)}</div>`)
        .join("")
    : `<p class="muted">${esc(t("rep_no_plans"))}</p>`;
  const sim = d.sim ? `${notes([t("sim_caveat")])}${table(d.sim.head, d.sim.rows)}<p class="muted small">${esc(d.sim.meta)}</p><h3>${esc(t("sim_basis"))}</h3>${["sim_basis_yes", "sim_basis_no", "sim_basis_open"].map((k) => `<p class="small">${esc(t(k))}</p>`).join("")}` : `<p class="muted">${esc(t("rep_no_sim"))}</p>`;
  return `<!doctype html>
<html lang="${esc(getLang())}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(d.title)}</title><style>${CSS}</style></head>
<body><h1>${esc(d.title)}</h1><p class="muted">${esc(d.subtitle)}</p>${notes(d.notes)}
<h2>1. ${esc(d.headings[0])}</h2>${scouting}
<h2>2. ${esc(d.headings[1])}</h2>${draft}
<h2>3. ${esc(d.headings[2])}</h2>${plans}
<h2>4. ${esc(d.headings[3])}</h2>${sim}
</body></html>`;
}

export function reportFileName(us, them, date) {
  const clean = (s) => String(s || "team").normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40) || "team";
  return `argus-${clean(us)}-vs-${clean(them)}-${date}.html`;
}

const blob = () => new Blob([current.html], { type: "text/html;charset=utf-8" });

function open() {
  current = build();
  $("report-frame").srcdoc = current.html;
  $("report-dialog").showModal();
}

function download() {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob());
  a.download = current.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

async function share() {
  const file = new File([blob()], current.name, { type: "text/html" });
  try {
    await navigator.share({ files: [file], title: current.title });
  } catch (e) {
    if (e.name !== "AbortError") download(); // the device refused the file: hand it over directly
  }
}

export function initReport(opts) {
  build = opts.build;
  $("report-open").onclick = () => {
    try {
      open();
    } catch (e) {
      opts.showError(e);
    }
  };
  $("report-close").onclick = () => $("report-dialog").close();
  $("report-print").onclick = () => {
    $("report-frame").contentWindow.focus();
    $("report-frame").contentWindow.print();
  };
  $("report-save").onclick = download;
  // Phones: straight to the messenger. Only where the browser can share files.
  const probe = new File(["x"], "x.html", { type: "text/html" });
  $("report-share").hidden = !navigator.canShare?.({ files: [probe] });
  $("report-share").onclick = share;
}

/** For automated checks. */
export const _debug = { get current() { return current; } };
