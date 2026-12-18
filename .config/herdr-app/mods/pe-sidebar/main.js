// Spaces with their tabs under them, agents and terminals alike. Under each tab, its
// sub-agents (`hc run`) and what a Claude Code there runs beside its turn: subagents,
// background commands, scheduled prompts (hook.py's labels); on the tab, a line for its agent
// (model, effort unless medium, context used); on the space, a line of its folder's git
// (branch, and status as starship's), the branch's open merge request (number, pipeline, conflicts, unresolved
// threads: mr.js), its branch database (db.js) and its running Liberty. Sets the window's title to
// "Herdr · space · session". Click to show, right-click for its menu, drag a space to reorder. Inside a
// space, tabs working in different checkouts of a repo (main first, then worktrees) get a heading each,
// with its git.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, agents, terminals, focused, run, openOverlay, exec, hc, appHome, theme, shared, setShared, setAgentOrder, setWindowTitle, watchFolder, window, checking, home, readTextFile } from "herdr";

import { scanLiberty } from "./liberty.js";
import { scanDb } from "./db.js";
import { mrOf, look as mrLook, finished } from "./mr.js";
import { clean, leadPanes, tabTitle, tabName, tabIcon, icon, tabMark, trackFinished, status } from "./tabs.js";

const ICONS = "mods/workspace-chrome";

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function where(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const JIRA_KEY = /[A-Z][A-Z0-9]+-\d+/;
// What a push, a commit or a branch switch changes in a checkout's git: its MR's pipeline may be a new one.
const sigOf = (g) => `${g.branch}:${g.ahead}:${g.behind}`;
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// What the pe-usage-tap mod and hook.py's Stop hook (pe_running) keep for each Claude Code is
// read from the terminal's labels (pe_*).

// A terminal's work as rows to show now: its subagents (as the pe-usage-tap mod keeps them) and its
// background tasks, minus what has run out by itself (a monitor's time, a wakeup, a one-off cron).
function workRows(w, now, agents, ended, running) {
  const sec = now / 1000;
  const subagents = Object.entries(w?.subagents ?? {})
    .map(([id, x]) => ({ id, desc: x.desc || x.type || "Subagent", start: x.start, file: x.file, ...agents?.[id] }))
    .sort((a, b) => a.start - b.start);
  const tasks = [
    ...Object.entries(w?.tasks ?? {})
      .filter(([id, x]) => !ended?.has(id) && (x.kind !== "monitor" || !x.until || x.until > sec))
      // Not listed as running at the last Stop, though it began before it: it has ended.
      .filter(([id, x]) => !(running && x.start < running.at && !running.ids.includes(id)))
      .map(([id, x]) => ({ kind: x.kind, id, desc: x.desc, start: x.start, output: x.output })),
    // A recurring cron lasts 7 days; a one-off until its time.
    ...Object.entries(w?.crons ?? {})
      .filter(([, x]) => (x.recurring ? sec - x.start < 7 * 86400 : x.next > sec - 120))
      .map(([id, x]) => ({ kind: "cron", id, desc: x.desc, start: x.start, schedule: x.schedule })),
    ...(w?.wake && w.wake.at > sec ? [{ kind: "wakeup", ...w.wake }] : []),
  ];
  return { subagents, tasks };
}

// What each terminal running a Claude Code has going on, as its labels say (pe_running from hook.py,
// the rest from the pe-usage-tap mod): { context, model, effort, subagents, tasks }.
function workOf(ps, all, now, ended) {
  const labels = Object.fromEntries(all.map((k) => [k.address, k.labels ?? {}]));
  const out = {};
  for (const p of ps) {
    if (!p.terminal || p.program?.key !== "claude") continue;
    const L = labels[p.terminal] ?? {};
    const w = parseJson(L.pe_work);
    // Labels left by an earlier session of this terminal are not used.
    const fromLabels = Boolean(L.pe_session) && (!w?.session || w.session === L.pe_session);
    const used = fromLabels && L.pe_ctx ? Number(L.pe_ctx) : null;
    if (!w && !fromLabels) continue;
    // The Stop hook's list of what still runs, if it is of this session's work.
    const r = parseJson(L.pe_running);
    const running = w && r?.session === w.session && Array.isArray(r.ids) ? r : null;
    out[p.terminal] = {
      context: typeof used === "number" ? Math.round(used) : null,
      effort: (fromLabels && L.pe_effort) || null,
      ...workRows(w, now, fromLabels ? parseJson(L.pe_agents) : null, ended, running),
    };
  }
  return out;
}

const parseJson = (text) => {
  try { return JSON.parse(text ?? "null"); } catch { return null; }
};

// Places looked at together (two git runs each).
const AT_ONCE = 6;

// All runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(...runs) {
  const done = await Promise.allSettled(runs);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// `git status --porcelain=v2 --branch --show-stash`, counted as starship's git_status does.
function parseStatus(out) {
  const n = { conflicted: 0, stashed: 0, deleted: 0, renamed: 0, modified: 0, staged: 0, untracked: 0, ahead: 0, behind: 0 };
  for (const l of out.split("\n")) {
    if (l.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(l);
      if (m) [n.ahead, n.behind] = [Number(m[1]), Number(m[2])];
    } else if (l.startsWith("# stash ")) n.stashed = Number(l.slice(8)) || 0;
    else if (l.startsWith("? ")) n.untracked++;
    else if (l.startsWith("u ")) n.conflicted++;
    else if (l[0] === "1" || l[0] === "2") {
      const x = l[2], y = l[3];
      if (x === "D" || y === "D") n.deleted++;
      if (l[0] === "2" && (x === "R" || y === "R")) n.renamed++;
      if (y === "M") n.modified++;
      if ("AMTC".includes(x)) n.staged++;
    }
  }
  return n;
}

// The same marks as starship.toml's [git_status], in its order.
function statusMarks(n) {
  const diverged = n.ahead > 0 && n.behind > 0;
  return [
    n.conflicted && `☹︎${n.conflicted}`,
    n.stashed && `⚑${n.stashed}`,
    n.deleted && `✘${n.deleted}`,
    n.renamed && `»${n.renamed}`,
    n.modified && `+${n.modified}`,
    n.staged && `•${n.staged}`,
    n.untracked && `?${n.untracked}`,
    diverged ? `⇡${n.ahead}⇣${n.behind}` : n.ahead > 0 ? `⇡${n.ahead}` : n.behind > 0 ? `⇣${n.behind}` : "",
  ].filter(Boolean).join("");
}

// 31971 -> "32k".
const kilo = (n) => `${Math.round(n / 1000)}k`;

// A row's effort (unless medium) and context used, small and dim; context turns yellow from 50%, red from 80%.
const usageChips = (t, id, effort, used, tip, ml = 0) => [
  effort && div().flex_none().ml(ml).text_size(11).text_color(t.muted).child(effort),
  used != null && div().id(id).flex_none().ml(ml).text_size(11).text_color(used >= 80 ? t.ansi1 : used >= 50 ? t.ansi3 : t.dim)
    .tooltip(tip).child(`${used}%`),
].filter(Boolean);

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// A sub-agent's name: the one it was given, else its own title, else its program.
const kidTitle = (k) => k.name || clean(k.title) || k.template || k.program?.name || k.address;

// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};

// Live sub-agents of `addr`, depth first, each with the tree lines in front of it;
// `more`: rows follow them at the top level, so none of these is the last.
function tree(all, addr, lead = [], more = false) {
  // (Not the sidebar's own live views: labelled pe=view.)
  const kids = all.filter((k) => k.parent === addr && k.state === "live" && k.labels?.pe !== "view");
  return kids.flatMap((k, i) => {
    const last = i === kids.length - 1 && !more;
    return [
      { t: k, lines: [...lead, last ? "└" : "├"] },
      ...tree(all, k.address, [...lead, last ? "" : "│"]),
    ];
  });
}

// What the hooks found, as rows: each kind's icon, and what its row says on the right.
const WORK = {
  subagent: { icon: "mods/pe-sidebar/subagent.svg", tip: "Subagent" },
  shell: { icon: `${ICONS}/terminal.svg`, tip: "Background command" },
  monitor: { icon: `${ICONS}/terminal.svg`, tip: "Monitor" },
  cron: { icon: `${ICONS}/clock.svg`, tip: "Scheduled prompt" },
  wakeup: { icon: `${ICONS}/clock.svg`, tip: "Wakeup" },
};

// "<1m", "12m", "3h", "2d".
function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// Where things start, in px. Rows have PAD at their sides. A space's or worktree's info lines (branch, MR, DB, ports) hang from
// a guide line under its avatar or marker; the text starts INFO_X from the row edge either way. Tabs start at TAB_X.
const PAD = 8;
const INFO_X = 20.5;
const GUIDE_X = 8; // left edge of the guide line: centred under a space avatar and a worktree marker
const TAB_X = 9;
const LINE_UNDER_ICON = 7.25; // from the tab icon cell edge to the left edge of a 1.5px line centred under a 16px cell
// The 16px cell an icon sits in.
const iconCell = (icon) => h_flex().w(16).flex_none().justify_center().child(icon);
// A space's or worktree's info lines: indented, dim, small, hanging from a thin guide line. The line is each row's left border, so the rows join up.
const infoRow = (t) => h_flex().h(17).ml(GUIDE_X).pl(INFO_X - GUIDE_X - 1.5).border_l(1.5).border_color(t.input).gap(8).items_center().text_size(11).text_color(t.dim);

export default class Sidebar extends View {
  init(_props, cx) {
    this.git = {}; // where() or a tab's folder -> { name, branch, ahead, behind, repo, linked, st }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.track = { ran: {}, finished: new Set() }; // see trackFinished (tabs.js)
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    this.drag = null; // a space being dragged: { id, moved }, from the press on its header to the release anywhere
    this.zone = null; // the drop zone the pointer is on during a drag (see dropZone)
    this.hovered = null;
    this.scroll = ScrollHandle.new(); // the list's position: the shown tab is brought into view through it
    this.activeAt = -1; // the shown tab's place among the list's children, -1 when not drawn
    this.viewers = {}; // subagent id or task id -> the terminal showing it live
    this.ended = new Set(); // command ids whose output says they exited: hook.py only learns that at the next Stop
    this.work = {};
    // Folded spaces and folded sub-agent trees, by space id / terminal address.
    try { this.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]")); } catch { this.folded = new Set(); }
    this.liberty = {}; // git toplevel -> the SPA of that checkout's running Liberty (liberty.js)
    this.dbs = {}; // git toplevel -> the checkout's PDB service (db.js)
    this.mrs = {}; // git toplevel -> { branch, sig, since, at, mr, failed }: the branch's open MR (mr.js), mr null: none
    this.jiraUrl = null; // from ~/.jira_url (untracked), read with each branch lookup (check); without it no Jira line
    if (checking()) return;
    this.scanLiberty(cx);
    cx.timer.every(4000, (cx) => {
      if (!window()?.active) return;
      this.scanLiberty(cx);
      this.scanDb(cx);
    });
    cx.timer.every(20000, (cx) => this.scanMr(cx));
    // The only clock: what runs out by itself (a monitor's time, a wakeup), rows' ages and the
    // git fallback (see `due`) move on without a change in Herdr's data. Everything else
    // follows render, which Herdr reruns when spaces, panes or terminals change.
    cx.timer.every(30000, async (cx) => {
      await this.reapEnded().catch(() => {});
      cx.notify();
    });
  }

  // The Liberty of every checkout something works in (a space's folder or any pane's), if one is running.
  scanLiberty(cx) {
    if (this.scanning) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const ps = panes();
        const local = spaces().filter((s) => !s.machine);
        const tabs = new Set(local.flatMap((s) => (s.tabs ?? []).map((c) => c.id)));
        const folders = [...ps.filter((p) => tabs.has(p.tab) && p.cwd).map((p) => p.cwd), ...local.map((s) => where(s, ps))];
        const next = await scanLiberty(folders.filter(Boolean));
        if (JSON.stringify(next) !== JSON.stringify(this.liberty)) { this.liberty = next; cx.notify(); }
      } catch (e) {
        console.warn(`pe-sidebar: Liberty scan failed: ${e}`);
      }
      this.scanning = false;
    });
  }

  // The PDB of every checkout shown, read from its .mvn/maven.config.
  scanDb(cx) {
    if (this.scanningDb) return;
    this.scanningDb = true;
    cx.spawn(async (cx) => {
      try {
        const next = await scanDb([...new Set(Object.values(this.git).filter(Boolean).map((g) => g.top))]);
        if (JSON.stringify(next) !== JSON.stringify(this.dbs)) { this.dbs = next; cx.notify(); }
      } catch (e) {
        console.warn(`pe-sidebar: DB scan failed: ${e}`);
      }
      this.scanningDb = false;
    });
  }

  // The open MR of each checkout shown, looked at again at once when its branch, its commits or its ahead/behind changed
  // (a push starts a pipeline), then every 30s for 2 min. Otherwise every 30s while its pipeline runs or glab failed,
  // every minute with no MR, every 5 min once its pipeline is finished. The main branches have none. Nothing is shown
  // when glab can't reach GitLab. Only while the window is in front.
  scanMr(cx) {
    if (this.scanningMr || !window()?.active) return;
    const now = Date.now();
    const tops = new Map();
    for (const g of Object.values(this.git)) if (g && g.branch !== "(detached)" && !/^(develop|main|master)$/.test(g.branch)) tops.set(g.top, g);
    for (const top of Object.keys(this.mrs)) if (!tops.has(top)) delete this.mrs[top];
    const due = [...tops].filter(([top, g]) => {
      const k = this.mrs[top];
      const moved = k && now - k.since < 120000;
      const every = k?.failed || moved || (k?.mr && !finished(k.mr.status)) ? 30000 : k?.mr ? 300000 : 60000;
      return !k || k.sig !== sigOf(g) || now - k.at > every;
    });
    if (!due.length) return;
    this.scanningMr = true;
    cx.spawn(async (cx) => {
      try {
        let changed = false;
        await Promise.all(due.map(async ([top, g]) => {
          const found = await mrOf(top, g.branch);
          const prev = this.mrs[top];
          // glab failed (GitLab unreachable): no MR shown, tried again soon.
          const mr = found ?? null;
          const sig = sigOf(g);
          if (JSON.stringify(prev?.mr) !== JSON.stringify(mr) || prev?.branch !== g.branch) changed = true;
          this.mrs[top] = { branch: g.branch, sig, since: prev && prev.sig !== sig ? Date.now() : (prev?.since ?? 0), at: Date.now(), mr, failed: found === undefined };
        }));
        if (changed) cx.notify();
      } catch (e) {
        console.warn(`pe-sidebar: MR scan failed: ${e}`);
      }
      this.scanningMr = false;
    });
  }

  async close() {
    setWindowTitle(null);
    for (const t of Object.values(this.viewers)) run("terminal.kill", { terminal: t });
  }

  // A command's or a monitor's output ends in "[exited with code N]" once it is done. A long turn
  // has no Stop for hook.py to drop it at, so its row is hidden here.
  async reapEnded() {
    const open = Object.values(this.work).flatMap((w) => w.tasks).filter((x) => (x.kind === "shell" || x.kind === "monitor") && x.output && !this.ended.has(x.id));
    const tails = await Promise.all(open.map((x) => exec("tail", ["-c", "200", x.output]).catch(() => null)));
    open.forEach((x, i) => { if (/\[exited with code \d+\]\s*$/.test(tails[i]?.stdout ?? "")) this.ended.add(x.id); });
  }

  // Live views of what no longer runs stop.
  prune(work) {
    const running = new Set(Object.values(work).flatMap((w) => [...w.subagents.map((x) => `subagent-${x.id}`), ...w.tasks.map((x) => `${x.kind}-${x.id}`)]));
    for (const [key, t] of Object.entries(this.viewers)) {
      if (running.has(key)) continue;
      run("terminal.kill", { terminal: t });
      delete this.viewers[key];
    }
  }

  // A live view (a subagent's transcript, a command's output) shown in the focused pane, like a
  // subagent under its tab; one terminal per `key`, so a second click shows the same one.
  view(key, argv, cx) {
    cx.spawn(async (cx) => {
      const open = this.viewers[key];
      if (open && terminals().some((k) => k.address === open && k.state === "live")) return run("terminal.show", { terminal: open });
      const r = await hc(["run", "--bg", "--json", "--label", "pe=view", "--", ...argv]).catch(() => null);
      let t = null;
      try { t = JSON.parse(r?.stdout ?? "").address; } catch {}
      if (!t) return;
      this.viewers[key] = t;
      // A moment for the window to know the new terminal, else the view is empty.
      await cx.sleep(500);
      run("terminal.show", { terminal: t });
    });
  }

  // A row for what the hooks found, under the tab: its icon, what it is, and its age,
  // its schedule or when it wakes. A subagent or a command with output opens live.
  workRow(t, x, lines) {
    const kind = WORK[x.kind];
    const now = Date.now();
    const indent = TAB_X;
    const right = x.kind === "cron" ? x.schedule : x.kind === "wakeup" ? `in ${duration(x.at * 1000 - now)}` : duration(now - x.start * 1000);
    const live = x.kind === "subagent" ? (x.file ? ["python3", "-I", `${appHome()}/mods/pe-sidebar/view.py`, x.file] : null)
      : x.output ? ["sh", "-c", 'printf "\\033]0;%s\\007" "$2"; exec tail -n +1 -F "$1"', "sh", x.output, x.desc] : null;
    const effort = x.effort && x.effort !== "medium" ? x.effort : null;
    const used = x.used == null ? null : Math.round(x.used);
    const row = h_flex()
      .id(`work-${x.kind}-${x.id}`)
      .h(26)
      .flex_none()
      .pl(indent + LINE_UNDER_ICON)
      .pr(8)
      .items_center()
      .rounded(10)
      .text_size(12.5)
      .children(lines.map((l) => div().w(9).h(26).mr(4).flex_none()
        .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))))
      .child(svg(kind.icon).size(13).mr(7).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(x.desc.split("\n")[0]))
      .children(usageChips(t, `sub-ctx-${x.id}`, effort, used,
        x.tokens != null ? `Context used: ${kilo(x.tokens)} of ${kilo(x.size)} tokens` : "Context used", 8))
      .child(div().ml(8).flex_none().text_size(11).text_color(t.dim).child(right));
    const tip = `${kind.tip}: ${x.desc}`;
    const open = (el) => el.when(Boolean(live), (e) => e.cursor_pointer().on_click((_e, cx) => this.view(`${x.kind}-${x.id}`, live, cx)));
    return open(row).tooltip(tip);
  }

  fold(key, cx) {
    this.folded.has(key) ? this.folded.delete(key) : this.folded.add(key);
    localStorage.setItem("folded", JSON.stringify([...this.folded]));
    cx.notify();
  }

  // What changed since the last render: finished programs, and git places to look at again.
  sync(sp, ps, cx) {
    trackFinished(this.track, sp, ps);
    if (checking()) return;
    const due = this.due(Date.now(), sp, ps);
    if (due.size) this.refreshGit(due, cx);
    this.scanMr(cx);
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), and repos
  // in view whose fallback is due.
  due(now, sp, ps) {
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter(Boolean));
    // The folder of each tab's lead pane, for the status under its row.
    for (const l of leadPanes(ps).values()) if (l.cwd) keys.add(l.cwd);
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(repo)) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) {
        for (const k of [at[spaceOf[p.tab].id], keys.has(p.cwd) ? p.cwd : null]) if (k) this.sameRepo(k, keys).forEach((r) => due.add(r));
      }
    }
    this.busy = busy;
    if (window().active) {
      for (const k of keys) if (this.git[k] && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      // A new checkout is known now: its PDB is read without waiting for the timer.
      this.scanDb(cx);
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo, and its status (`st`).
  async check(cwd, cx) {
    this.checked[cwd] = Date.now();
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd }),
      );
      if (r.code !== 0 || common.code !== 0) {
        this.git[cwd] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      // The status takes no optional locks: it must not rewrite the index, or the watch on the repo would fire again.
      const [branch, counts, status] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd }),
        exec("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--show-stash"], { cwd }),
      );
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      this.git[cwd] = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo, top, linked: repo !== `${top}/.git`, st: status.code === 0 ? parseStatus(status.stdout) : null };
      this.jiraUrl = (await readTextFile(`${home()}/.jira_url`).catch(() => null))?.trim().replace(/\/+$/, "") || null;
      this.watch(repo, cx);
    } catch {
      this.git[cwd] ??= null;
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === repo);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          await cx.sleep(1000);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  // Only what's unusual, after the name: the repo, when the name doesn't already say it.
  // The branch and the status are on the space's own second line.
  gitTail(g, name, t) {
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const at = same(g.name) ? "" : g.name;
    return h_flex()
      .flex_auto()
      .min_w(at ? SIDE_MIN : 0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(at), (el) => el.child(div().min_w(0).truncate().child(at)));
  }

  // A small control on a row (add, fold), its press kept from the row's own.
  control(t, id, child, action) {
    return div().id(id).h(18).px(3).gap(3).flex().flex_none().items_center().rounded(4)
      .text_size(11).text_color(t.dim).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(child);
  }

  hover(key) {
    return (on, cx) => {
      if (on) this.hovered = key;
      else if (this.hovered === key) this.hovered = null;
      cx.notify();
    };
  }

  // Where a dragged space would end up (1 = first) if dropped before space `key` ("end": last), or null when that
  // changes nothing.
  dropTarget(key) {
    const from = this.drag?.id;
    const ids = spaces().map((s) => s.id);
    const f = ids.indexOf(from);
    const k = key === "end" ? ids.length : ids.indexOf(key);
    if (f < 0 || k < 0) return null;
    const pos = f < k ? k : k + 1;
    return pos === f + 1 ? null : pos;
  }

  // The place between two spaces where a dragged one can be dropped: before space `key`, or "end" after the last.
  // `gap`: its height; `line`: where its line sits in it; `rest`: whether the line shows when nothing is dragged
  // (the separator between spaces). The line turns into the accent bar while the pointer is on the zone.
  dropZone(t, key, { gap, line, rest }) {
    const hot = this.drag !== null && this.zone === key && this.dropTarget(key) !== null;
    const enter = (cx) => {
      if (!this.drag || this.zone === key) return;
      this.drag.moved = true;
      this.zone = key;
      cx.notify();
    };
    return div().id(`drop-${key}`).relative().flex_none().h(gap)
      .on_hover((on, cx) => {
        if (on) return enter(cx);
        if (this.zone === key) { this.zone = null; cx.notify(); }
      })
      .on_mouse_move((_e, cx) => enter(cx))
      .on_mouse_up("left", (_e, cx) => {
        const to = this.drag ? this.dropTarget(key) : null;
        const id = this.drag?.id;
        this.drag = null;
        this.zone = null;
        if (to !== null) run("space.move", { id, index: to });
        cx.notify();
      })
      .when(rest || hot, (el) => el.child(div().absolute().left(8).right(8).top(line).h(hot ? 2 : 1).bg(hot ? t.accent : t.input)));
  }

  // `away`: the heading of a further checkout inside a space (worktree look): no avatar, add button, repo name, drag or space menu.
  spaceRow({ w, i, g, away, parent }, t) {
    const space = !away;
    const color = (shared("space.colors") ?? {})[parent ?? w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    const folded = this.folded.has(w.id);
    const servers = folded ? [] : this.liberty[g?.top] ?? [];
    const hot = this.hovered === w.id;
    // A detached HEAD has no branch to name: its line is only the status, and only when there is one.
    const detached = g?.branch === "(detached)";
    const marks = g?.st ? statusMarks(g.st) : "";
    const gitLine = Boolean(g?.branch) && (!detached || Boolean(marks)) && !folded;
    const mrEntry = g ? this.mrs[g.top] : null;
    const mr = !folded && g && mrEntry?.branch === g.branch ? mrEntry.mr : null;
    const mrStyle = mr ? mrLook(mr.status) : null;
    // The Jira key in the branch name (feature/ZLPRODEV-3349-...), if it has one.
    const jira = this.jiraUrl && g && !folded && !detached ? JIRA_KEY.exec(g.branch)?.[0] : null;
    const db = g && !folded ? this.dbs[g.top] : null;
    const header = h_flex().relative().h(30).gap(9).items_center()
      // A worktree's marker is its space's avatar color: it belongs to that space.
      .when(away, (el) => el.pl(20).child(div().absolute().left(6).top(12).size(6).rounded(2).bg(fill)))
      .when(space, (el) => el.child(h_flex().size(18).flex_none().rounded(5).bg(fill).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child([...w.name][0]?.toUpperCase() ?? "?")))
      .child(div().flex_initial().min_w(SIDE_MIN).truncate().font_medium().text_color(t.dim).child(w.name))
      .child(space && g ? this.gitTail(g, w.name, t) : div().flex_1())
      .when(hot && space, (el) => el.child(this.control(t, `space-add-${w.id}`, svg(`${ICONS}/plus.svg`).size(12), () => {
        if (!w.active) run("space.select", { id: w.id });
        openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 });
      })))
      .when(folded && w.status && w.status !== "idle", (el) => el.child(status(t, w.status)))
      .when(hot || folded, (el) => el.child(this.control(t, `space-fold-${w.id}`,
        svg(`${ICONS}/chevron-${folded ? "right" : "down"}.svg`).size(15), (cx) => this.fold(w.id, cx))));
    // A click on the plain info rows (branch, DB) is not a click on the space or worktree: it must not select or fold it.
    const keep = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => cx.stop_propagation());
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(PAD)
      .mt(i === 0 ? 0 : 4)
      .flex_none()
      .rounded(10)
      .on_hover((on, cx) => {
        this.hover(w.id)(on, cx);
        if (!on && this.drag?.id === w.id) this.drag.moved = true; // the pointer left the pressed header: dragging
      })
      .when(space && this.drag?.id === w.id && this.drag.moved, (el) => el.opacity(0.5))
      // A press on a space header may start a drag; a click is a press and release on it. The drop is the zones'.
      .on_mouse_down("left", () => { if (space) this.drag = { id: w.id, moved: false }; })
      .on_click((_e, cx) => this.fold(w.id, cx))
      .on_mouse_down("right", () => away
        ? openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { folder: g.top, machine: w.machine, action: "open" } })
        : openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } }))
      .child(header)
      // Under the name: its git (branch, status on the right), aligned with the name.
      .when(gitLine || servers.length > 0 || Boolean(mr) || Boolean(db) || Boolean(jira), (el) => el.pb(4))
      .when(gitLine, (el) => el.child(
        keep(infoRow(t).id(`info-branch-${w.id}`))
          .child(h_flex().id(`branch-${w.id}`).flex_1().min_w(0).gap(8).items_center().tooltip(g.linked ? "Branch of a linked worktree" : "Branch")
            .when(!detached, (b) => b
              .child(iconCell(svg(`${ICONS}/branch.svg`).size(11).flex_none()))
              .child(div().min_w(0).truncate().child(g.branch))))
          .when(Boolean(marks), (m) => m.child(div().id(`git-${w.id}`).flex_none().tooltip("Git status").child(marks)))))
      // The branch's Jira ticket: click opens it.
      .when(Boolean(jira), (el) => el.child(
        infoRow(t).id(`jira-${w.id}`)
          .tooltip(`Open ${this.jiraUrl}/browse/${jira}`)
          .cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(`${this.jiraUrl}/browse/${jira}`); })
          .child(iconCell(svg("mods/pe-sidebar/jira.svg").size(11).flex_none()))
          .child(div().min_w(0).truncate().child(jira))))
      // The branch's open MR: its number and its pipeline's status; click opens it in GitLab.
      .when(Boolean(mr), (el) => el.child(
        infoRow(t).id(`mr-${w.id}`)
          .tooltip([`Open ${mr.url}`, mr.status && `${mrStyle.mark} ${mr.status}`, mr.conflicts && "has conflicts", mr.unresolved > 0 && `${mr.unresolved} unresolved threads`].filter(Boolean).join(", "))
          .cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(mr.url); })
          .child(iconCell(svg("mods/pe-sidebar/gitlab.svg").size(11).flex_none()))
          .child(div().min_w(0).truncate().child(`!${mr.iid}${mr.draft ? " draft" : ""}`))
          .when(Boolean(mr.status), (r) => r.child(div().id(`pipeline-${w.id}`).flex_none().text_color(t[mrStyle.color])
            .tooltip(`Open pipeline ${mr.pipelineUrl ?? mr.url}`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(mr.pipelineUrl ?? mr.url); })
            .child(`${mrStyle.mark} ${mr.status}`)))
          .when(mr.conflicts, (r) => r.child(div().flex_none().text_color(t.ansi1).child("conflicts")))
          .when(mr.unresolved > 0, (r) => r.child(h_flex().flex_none().gap(4).items_center().text_color(t.ansi3).child(String(mr.unresolved)).child(svg("mods/pe-sidebar/comment.svg").size(11).flex_none().text_color(t.ansi3))))))
      // The checkout's branch database: its name, nothing to click.
      .when(Boolean(db), (el) => el.child(
        keep(infoRow(t).id(`db-${w.id}`))
          .tooltip("Branch database")
          .child(iconCell(svg("mods/pe-sidebar/db.svg").size(11).flex_none()))
          .child(div().min_w(0).truncate().child(db))))
      // One line per running Liberty of this checkout: its port; click opens the SPA.
      .when(servers.length > 0, (el) => el.child(
        v_flex().children(servers.map((p) => infoRow(t).id(`liberty-${w.id}-${p.port}`)
          .tooltip(`Open ${p.url}`)
          .cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(p.url); })
          .child(iconCell(svg("mods/pe-sidebar/globe.svg").size(11).flex_none()))
          .child(div().min_w(0).truncate().child(String(p.port)))))));
  }

  // A space's tabs, grouped by the checkout each one's agent works in now: main first, then the
  // worktrees in tab order. The one checkout, or else the first main checkout, is the space itself:
  // its git is on the space row (`g`) and its tabs follow it, after the tabs outside any repo. Every
  // other checkout gets a heading, so only a space row carries a letter badge.
  spaceTabs(w, t, ctx, ps) {
    const groups = new Map();
    for (const tab of w.tabs ?? []) {
      const g = this.git[ctx.leads.get(tab.id)?.cwd] ?? null;
      const key = g?.top ?? "";
      (groups.get(key) ?? groups.set(key, { g, tabs: [] }).get(key)).tabs.push(tab);
    }
    const repos = [...groups.values()].filter((x) => x.g).sort((a, b) => Number(a.g.linked) - Number(b.g.linked));
    const own = repos.length === 1 || repos[0]?.g.linked === false ? repos[0] : null;
    const others = repos.filter((x) => x !== own);
    // A checkout's heading and tabs sit in one block. The block
    // is one child of the list, so the scroll-into-view index of a tab inside it is the block's.
    const heading = ({ g, tabs }) => {
      const start = ctx.index;
      const before = this.activeAt;
      ctx.index += 1;
      const key = `away-${w.id}-${g.top}`;
      const row = this.spaceRow({ w: { id: key, name: base(g.top), active: false, status: null, machine: w.machine }, i: 0, g, away: true, parent: w.id }, t);
      const rows = this.folded.has(key) ? [row] : [row, ...this.tabRows(w, t, ctx, tabs)];
      if (this.activeAt !== before) this.activeAt = start;
      ctx.index = start + 1;
      return [v_flex().id(`group-${key}`).flex_none().mt(6).mb(2).children(rows)];
    };
    // No headings: the tabs keep the order they were opened in.
    const here = others.length ? [...(groups.get("")?.tabs ?? []), ...(own?.tabs ?? [])] : (w.tabs ?? []);
    return {
      g: own?.g ?? (repos.length ? null : this.git[where(w, ps)] ?? null),
      rows: this.folded.has(w.id) ? [] : [...this.tabRows(w, t, ctx, here), ...others.flatMap(heading)],
    };
  }

  // One row per tab, named after its agent or program, with its sub-agents under it.
  tabRows(w, t, ctx, tabs) {
    const { leads, byPane, listed, all, f, order } = ctx;
    // macOS: the selection is the accent color while the window is in front, gray otherwise.
    const selFill = window()?.active ? t.selected : t.hover;
    return tabs.flatMap((tab) => {
      const lead = leads.get(tab.id);
      const on = w.active && tab.active;
      const tabPanes = byPane.get(tab.id) ?? [];
      const work = tabPanes.flatMap((p) => {
        const w = ctx.work[p.terminal];
        return w ? [...w.subagents.map((x) => ({ ...x, kind: "subagent" })), ...w.tasks] : [];
      });
      const kids = lead ? tree(all, lead.terminal, [], work.length > 0) : [];
      const count = kids.length + work.length;
      // How full its context window is: yellow from 50%, red from 80%.
      const info = ctx.work[lead?.terminal];
      const used = info?.context;
      const effort = info?.effort && info.effort !== "medium" ? info.effort : null;
      const indent = TAB_X; // under the tab's icon; the name starts 24 further
      const foldKey = `kids-${lead?.terminal}`;
      const open = !this.folded.has(foldKey);
      const showing = on && lead && f?.pane === lead.pane ? f.shown : null;
      for (const p of tabPanes) if (listed.has(p.terminal)) order.push(p.terminal);
      const select = () => {
        if (!w.active) run("space.select", { id: w.id });
        if (!tab.active) run("tab.select", { id: tab.id });
      };
      // A command run with sudo: shown without it, and its icon red.
      const { full, sudo, name } = tabName(tab, lead);
      const hot = this.hovered === tab.id;
      const idle = !on && (!tab.status || tab.status === "idle");
      if (on && !showing) this.activeAt = ctx.index;
      ctx.index += 1;
      const row = v_flex()
        .id(`tab-${tab.id}`)
        .flex_none()
        .rounded(10)
        .cursor_pointer()
        .when(on && !showing, (el) => el.bg(selFill))
        .on_hover(this.hover(tab.id))
        .on_click(() => {
          if (!lead) return select();
          // A sub-agent shown in the lead pane goes back to the pane's own terminal.
          if (f?.pane === lead.pane && f.shown) run("terminal.show", { pane: lead.pane });
          run("pane.focus", { pane: lead.pane });
        })
        .on_mouse_down("right", () => openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: tab.id, space: w.id } } }))
        .child(h_flex().h(32).pl(indent).pr(8).gap(8).items_center()
          .child(iconCell(tabIcon(lead?.program, sudo, t)))
          .child(div().id(`tab-title-${tab.id}`).flex_1().min_w(0).truncate().text_color(idle ? t.muted : t.foreground).when(on && !showing, (el) => el.font_semibold()).tooltip(full).child(name))
          .children(usageChips(t, `ctx-${tab.id}`, effort, used, "Context used"))
          .when(count > 0 && (hot || !open), (el) => el.child(this.control(t, `fold-${tab.id}`,
            h_flex().gap(3).items_center().child(svg(`${ICONS}/chevron-${open ? "down" : "right"}.svg`).size(15)).when(!open, (el) => el.child(String(count))),
            (cx) => this.fold(foldKey, cx))))
          .child(status(t, tabMark(this.track, tab))));
      if (!open) return [row];
      const subs = kids.map((s) => {
        const k = s.t;
        const shownHere = k.address === showing;
        if (shownHere) this.activeAt = ctx.index;
        ctx.index += 1;
        const kp = icon(k.program, 13, t.foreground);
        return h_flex()
          .id(`sub-${k.address}`)
          .h(28)
          .flex_none()
          .pl(indent + LINE_UNDER_ICON)
          .pr(8)
          .items_center()
          .rounded(10)
          .text_size(12.5)
          .cursor_pointer()
          .when(shownHere, (el) => el.bg(selFill))
          .on_click(() => {
            // A kept sub-agent has a pane of its own; the rest show in the tab's lead pane.
            const own = ctx.paneOf.get(k.address);
            if (own) return run("pane.focus", { pane: own });
            select();
            run("terminal.show", { terminal: k.address, pane: lead.pane });
          })
          .children(s.lines.map((l) => div().w(9).h(28).mr(4).flex_none()
            .when(Boolean(l), (el) => el.border_l(1.5).border_color(t.input))))
          .when(Boolean(kp), (el) => el.child(div().mr(7).child(kp)))
          .child(div().id(`sub-title-${k.address}`).flex_1().min_w(0).truncate().text_color(shownHere ? t.foreground : t.muted).when(shownHere, (el) => el.font_semibold()).tooltip(kidTitle(k)).child(kidTitle(k)))
          .child(div().ml(8).child(status(t, kidStatus(k, listed))));
      });
      return [row, ...subs, ...work.map((x, i) => { ctx.index += 1; return this.workRow(t, x, [i === work.length - 1 ? "└" : "├"]); })];
    });
  }

  // "Herdr · space · session": the shown tab's name, as its row reads.
  windowTitle(sp, leads) {
    const w = sp.find((s) => s.active);
    const tab = w?.tabs.find((c) => c.active);
    const session = tab ? tabTitle(tab, leads.get(tab.id)) : null;
    const title = ["Herdr", w?.name, session].filter(Boolean).join(" · ");
    if (title !== this.title) {
      this.title = title;
      setWindowTitle(title);
    }
  }

  render(cx) {
    const t = theme();
    const sp = spaces();
    const ps = panes();
    this.sync(sp, ps, cx);
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const ids = new Set(sp.map((p) => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = (c) => Object.values(kept).filter((v) => v === c).length;
      kept[p.id] = palette.reduce((best, c) => (uses(c) < uses(best) ? c : best));
      changed = true;
    }
    if (changed) setShared("space.colors", kept);

    const leads = leadPanes(ps);
    this.windowTitle(sp, leads);
    const all = terminals();
    const work = workOf(ps, all, Date.now(), this.ended);
    this.work = work;
    this.prune(work);
    const byPane = new Map();
    for (const p of ps) if (p.terminal) (byPane.get(p.tab) ?? byPane.set(p.tab, []).get(p.tab)).push(p);
    const ctx = {
      leads,
      work,
      byPane,
      paneOf: new Map(ps.filter((p) => p.terminal).map((p) => [p.terminal, p.pane])),
      listed: new Map(agents().map((a) => [a.address, a.status])),
      all,
      f: focused(),
      order: [],
      index: 0,
    };
    this.activeAt = -1;
    const list = sp.flatMap((w, i) => {
      // Above each space, a drop zone: its line separates it from the one before, and the first has only a small gap.
      const zone = this.dropZone(t, w.id, i === 0 ? { gap: 6, line: 2, rest: false } : { gap: 22, line: 10, rest: true });
      ctx.index += 2; // the drop zone and the space row: the scroll-into-view index counts every child of the list
      const { g, rows } = this.spaceTabs(w, t, ctx, ps);
      return [zone, this.spaceRow({ w, i, g, away: false }, t), ...rows];
    });
    setAgentOrder(ctx.order);
    // Bring the shown tab into view when it, or its place in the list, changes.
    const active = `${focused()?.tab}:${this.activeAt}`;
    if (active !== this.revealed) {
      this.revealed = active;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex().id("pe-list").size_full().min_h(0).bg(t.chrome).text_size(13).px(10).pb(14).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
      .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
      // Wherever a drag is released (over a terminal, outside the window), it is over: a moment later, so a zone's own
      // release handler, which acts on it, runs first whatever order the two are called in.
      .on_window_mouse_up("left", (_e, cx) => {
        const drag = this.drag;
        if (drag) cx.timer.after(150, (cx) => { if (this.drag === drag) { this.drag = null; this.zone = null; cx.notify(); } });
      })
      .children([...list, this.dropZone(t, "end", { gap: 13, line: 4, rest: false })]);
  }
}
