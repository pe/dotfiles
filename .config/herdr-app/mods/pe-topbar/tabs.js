// Tab helpers shared by pe-sidebar and pe-topbar (each keeps its own copy: a mod can't import another's
// files, so keep the two identical): a tab's lead pane, title, icon, the finished-program marks.

import { div, svg, image } from "gpui-kit";

const ICONS = "mods/workspace-chrome";

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✳ Fix login", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
export const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// Each tab's lead pane: its first agent, else its focused terminal, else its first terminal.
export function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

// A tab's name: one someone gave it, else its agent's or program's own title, else the program.
export function tabTitle(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== l?.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  if (tab.named && tab.name !== prog) return tab.name;
  return telling ? live : prog || tab.name;
}

// "sudo -Hu root vim x ~" -> "vim x ~": sudo and its options, those that take a value included.
export function unsudo(cmd) {
  const w = cmd.split(/\s+/);
  if (w[0] !== "sudo") return cmd;
  let i = 1;
  while (i < w.length && w[i].startsWith("-")) {
    if (w[i] === "--") { i++; break; }
    i += !w[i].startsWith("--") && /[ughpCDRTUrt]$/.test(w[i]) ? 2 : 1;
  }
  return w.slice(i).join(" ") || cmd;
}

// A tab's name as shown: its title without a leading sudo, and whether it was run with sudo.
export function tabName(tab, lead) {
  const full = tabTitle(tab, lead);
  const sudo = !tab.named && /^sudo(\s|$)/.test(full);
  return { full, sudo, name: sudo ? unsudo(full) : full };
}

// A program's icon from the app's program table: a one-color glyph or a picture.
export function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// A tab's icon: its program's, else a terminal glyph; red for a command run with sudo.
export const tabIcon = (program, sudo, t) =>
  icon(program, 15, sudo ? t.ansi1 : t.foreground) ?? svg(`${ICONS}/terminal.svg`).size(14).flex_none().text_color(sudo ? t.ansi1 : t.dim);

// A program must have run this long in front of a shell before its ending marks a background tab.
const MIN_RUN_MS = 3000;

// Marks a tab "done" when a program that ran MIN_RUN_MS in front of a shell ended while the tab
// wasn't shown, until it is. `state`: { ran: pane -> when a program (not a shell or agent) took
// its foreground, finished: Set of tabs }. Agents have their own status.
export function trackFinished(state, sp, ps) {
  const now = Date.now();
  const shown = new Set(sp.filter((s) => s.active).flatMap((s) => (s.tabs ?? []).filter((t) => t.active).map((t) => t.id)));
  const ran = {};
  for (const p of ps) {
    if (!p.terminal) continue;
    if (!(p.program?.shell || p.program?.agent)) ran[p.pane] = state.ran[p.pane] ?? now;
    else if (state.ran[p.pane] && now - state.ran[p.pane] >= MIN_RUN_MS && !shown.has(p.tab)) state.finished.add(p.tab);
  }
  for (const id of shown) state.finished.delete(id);
  const tabs = new Set(sp.flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
  for (const id of state.finished) if (!tabs.has(id)) state.finished.delete(id);
  state.ran = ran;
}

// What a tab's mark shows: "done" for a finished program on an otherwise idle tab, else its status.
export const tabMark = (state, tab) => (state.finished.has(tab.id) && (!tab.status || tab.status === "idle") ? "done" : tab.status);

// Herdr's status marks: a spinner while working, "!" when blocked, a dot when done, a ring when idle.
export function status(t, s) {
  if (s === "working") return svg(`${ICONS}/spinner.svg`).size(12).mx(1).flex_none().text_color(t.working).spin(900);
  if (s === "blocked") return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
  if (s === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  if (s === "done") return div().size(7).mx(3).flex_none().rounded(4).bg(t.done);
  return div().w(14).flex_none();
}
