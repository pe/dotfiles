// The red label on Herdr's Dock icon: how many agents need you (blocked). It renders whenever
// the agents change; a mounted 0 px block in the layout keeps it alive. macOS only, no-op elsewhere.

import { View, div } from "gpui-kit";
import { agents, setBadge } from "herdr";

export default class Badge extends View {
  render() {
    const n = agents().filter((a) => a.status === "blocked").length;
    if (n !== this.n) setBadge((this.n = n) ? String(n) : null);
    return div();
  }
}
