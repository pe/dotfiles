// Bar above the panes, as the Terminals layout has: tabs of the shown space, new tab, Changes toggle.
// It exists only while the sidebar is hidden (it sizes itself to 0 otherwise), leaving room for the macOS traffic lights and shows the space picker.
// Tab titles, icons and marks come from tabs.js (a copy of pe-sidebar's: keep the two identical).
// Dragging it moves the window.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, focused, run, theme, window, layout, settings, openOverlay } from "herdr";

import { leadPanes, tabName, tabIcon, tabMark, trackFinished, status } from "./tabs.js";

const ICONS = "mods/workspace-chrome";

const find = (n, id) => n?.id === id ? n : (n?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null;
const stop = (_e, cx) => cx.stop_propagation();

export default class Topbar extends View {
  init() {
    this.track = { ran: {}, finished: new Set() }; // see trackFinished (tabs.js)
  }

  render() {
    const t = theme();
    const w = window();
    const root = layout();
    const sidebar = find(root, "sidebar");
    const panel = find(root, "panel");
    const bar = find(root, "topbar");
    const want = sidebar?.hidden ? 40 : 0;
    if (bar && bar.size?.px !== want) run("layout.resize", { id: "topbar", px: want });
    const all = panes();
    const sp = spaces();
    trackFinished(this.track, sp, all);
    if (!sidebar?.hidden) return div();
    const space = sp.find((s) => s.active);
    const leads = leadPanes(all);
    const f = focused();
    const panelOn = panel && !panel.hidden;
    const shown = find(root, "panel-body")?.active;
    // A panel button shows its tab, or hides the panel when that tab is already the one open.
    const toggle = (child) => () => {
      if (panelOn && shown === child) return run("layout.hide", { id: "panel" });
      run("layout.select", { stack: "panel-body", child });
      run("layout.show", { id: "panel" });
    };
    const lights = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? (root.traffic_lights[0] + 64) / settings().zoom
      : 10;

    const button = (id, tip, icon, on, onClick) => div().id(id).size(28).flex_none().flex().items_center().justify_center().rounded(6)
      .bg(on ? t.selected : t.canvas).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip).on_mouse_down("left", stop).on_click(onClick).child(svg(icon).size(15));

    const tab = (c) => {
      const lead = leads.get(c.id);
      const { full, sudo, name } = tabName(c, lead);
      const pic = tabIcon(lead?.program, sudo, t);
      const idle = !c.active && (!c.status || c.status === "idle");
      return h_flex().id(`pt-${c.id}`).flex_shrink(1).min_w(0).max_w(240).h(28).pl(6).pr(8).gap(8).items_center().rounded(6).text_size(12.5)
        .bg(c.active ? t.selected : t.canvas)
        .hover((s) => s.bg(c.active ? t.selected : t.hover))
        .on_mouse_down("left", stop)
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } });
        })
        .on_click(() => {
          if (!lead) return run("tab.select", { id: c.id });
          // A sub-agent shown in the lead pane goes back to the pane's own terminal.
          if (f?.pane === lead.pane && f.shown) run("terminal.show", { pane: lead.pane });
          run("pane.focus", { pane: lead.pane });
        })
        .child(h_flex().w(16).flex_none().justify_center().child(pic))
        .child(div().id(`pt-title-${c.id}`).min_w(0).truncate().text_color(idle ? t.muted : t.foreground).tooltip(full).child(name))
        .child(status(t, tabMark(this.track, c)));
    };

    // pb(8) mirrors the 8 px padding above the bar (the work column's), so the row looks centered.
    return h_flex().size_full().min_w(0).pl(lights).pr(10).pb(8).gap(3).items_center()
      .when(Boolean(space), (el) => el.child(
        h_flex().id("pt-space").h(28).px(10).mr(4).flex_none().items_center().rounded(6).text_size(12.5)
          .bg(t.hover).text_color(t.foreground).on_mouse_down("left", stop)
          .on_click(() => openOverlay({ mod: "picker", kind: "popup", at: "top", offset: 40, width: 640, height: 0.8 }))
          .child(svg("mods/terminals-bar/stack.svg").size(14).flex_none().mr(6).text_color(t.muted))
          .child(div().max_w(160).truncate().child(space.name))))
      .child(h_flex().flex_1().min_w(0).gap(3).items_center().children((space?.tabs ?? []).map(tab)))
      .child(button("pt-new", "New tab", `${ICONS}/plus.svg`, false, () => run("tab.new", { space: space?.id })))
      .child(button("pt-files", "Files", `${ICONS}/files.svg`, panelOn && shown === "files", toggle("files")))
      .child(button("pt-changes", "Changes (cmd-g)", "mods/changes/changes.svg", panelOn && shown === "changes", toggle("changes")));
  }
}
