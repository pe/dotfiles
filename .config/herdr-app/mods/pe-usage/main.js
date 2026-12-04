// Claude's plan usage at the foot of the sidebar: the five-hour session and the weekly
// limit, as bars (the % is in each bar's tooltip). The pe-usage-tap mod (~/.claude/local-mods) sets it as the `pe_limits`
// label on each Claude Code's terminal; the newest one is read here. It moves when a
// Claude Code session does, which is when it changes.

import { View, div, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, terminals } from "herdr";

// "3d 12h", "2h 15m" or "40m".
function until(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d ? `${d}d ${h % 24}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}

// The newest limits any terminal carries as the `pe_limits` label, or null.
function newestLimits() {
  let best = null;
  for (const k of terminals()) {
    let l = null;
    try { l = JSON.parse(k.labels?.pe_limits ?? "null"); } catch {}
    if (l && typeof l.at === "number" && (!best || l.at > best.at)) best = l;
  }
  return best;
}

export default class Usage extends View {
  // render runs again whenever Herdr's terminals change, so there is nothing to poll.
  render() {
    const limits = newestLimits();
    const t = theme();
    const tone = (n) => (n >= 90 ? t.blocked : n >= 75 ? t.ansi3 : t.accent);
    // Five blocks in one row: icon, "5h", bar, "7d", bar. Labels and icon are fixed;
    // the two bars are flex_1 siblings, so they always get the same width.
    const label = (text) => div().flex_none().text_color(t.dim).child(text);
    const bar = (id, w) => {
      // A window past its reset starts again from nothing.
      const left = until((w?.resets_at ?? NaN) * 1000 - Date.now());
      const n = typeof w?.used_percentage === "number" ? (left ? w.used_percentage : 0) : null;
      const pct = n == null ? 0 : Math.max(0, Math.min(100, n));
      return div().id(id).flex_1().min_w(0).h(4).rounded(2).bg(t.border).overflow_hidden()
        .when(Boolean(left), (el) => el.tooltip(`${n == null ? "–" : Math.round(n) + "%"} used, resets in ${left}`))
        .child(div().h(4).w(`${pct}%`).rounded(2).bg(tone(pct)));
    };
    return h_flex().id("pe-usage").size_full().bg(t.chrome).px(16).pb(8).gap(6).items_center()
      .text_size(11.5)
      .child(div().id("u-icon").flex_none().mr(6).tooltip("Claude plan usage").child(image("icons/claude.svg").w(16).h(16)))
      .child(label("5h"))
      .child(bar("u-5h", limits?.five_hour))
      .child(label("7d").ml(8))
      .child(bar("u-wk", limits?.seven_day));
  }
}
