// The sidebar's top row, as Herdr's default brand row: its icon and "Herdr", past the macOS
// traffic lights, with new-space, Files and Changes buttons in place of search and the sidebar toggle.
// Dragging it moves the window.

import { div, image, svg, View } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, focused, layout, panes, run, spaces, theme, window } from "herdr";

const find = (n, id) => n?.id === id ? n : (n?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null;

// Opens the shown space's git checkout (its worktree root, else the live folder) in IntelliJ.
async function openInIdea() {
  const space = spaces().find((s) => s.active);
  if (!space || space.machine) return;
  const tabs = new Set(space.tabs.map((t) => t.id));
  const cwd = focused()?.cwd || panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || space.folder;
  if (!cwd) return;
  let root = cwd;
  try {
    const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd });
    if (r.code === 0 && r.stdout.trim()) root = r.stdout.trim();
  } catch {}
  try {
    if ((await exec("open", ["-a", "IntelliJ IDEA", root])).code === 0) return;
  } catch {}
  await exec("idea", [root]).catch(() => {});
}

export default class Header extends View {
  render() {
    const t = theme();
    const w = window();
    const root = layout();
    const panelOn = !find(root, "panel")?.hidden;
    const shown = find(root, "panel-body")?.active;
    // A panel button shows its tab, or hides the panel when that tab is already the one open.
    const toggle = (child) => () => {
      if (panelOn && shown === child) return run("layout.hide", { id: "panel" });
      run("layout.select", { stack: "panel-body", child });
      run("layout.show", { id: "panel" });
    };
    const button = (id, tip, icon, on, onClick) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6)
      .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(onClick).child(svg(icon).size(15));
    return h_flex().size_full().bg(t.chrome).pl(14).pr(10).gap(4).items_center().text_size(13.5)
      .when(w?.platform === "macos" && !w?.fullscreen, (el) => el.pl(76))
      .child(h_flex().flex_1().gap(8).items_center()
        .child(image("frame/welcome/herdr.png").size(20).rounded(5))
        .child(div().font_semibold().text_color(t.foreground).child("Herdr")))
      .child(button("space-new", "New space", "mods/workspace-chrome/plus.svg", false, () => run("space.new")))
      .child(button("panel-files", "Files", "mods/workspace-chrome/files.svg", panelOn && shown === "files", toggle("files")))
      .child(button("panel-changes", "Changes (cmd-g)", "mods/changes/changes.svg", panelOn && shown === "changes", toggle("changes")))
      .child(button("open-idea", "Open in IntelliJ", "mods/pe-header/idea.svg", false, openInIdea));
  }
}
