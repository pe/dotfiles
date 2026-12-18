// The open merge request of a checkout's branch and its pipeline, from glab. This computer only.
import { exec } from "herdr";

async function glab(cwd, args) {
  const r = await exec("glab", args, { cwd, timeout: 20000 }).catch(() => null);
  try { return r?.code === 0 ? JSON.parse(r.stdout) : undefined; } catch { return undefined; }
}

// Resolvable discussions of an MR that still have an unresolved note; null when they can't be read (the count is optional).
async function unresolved(cwd, iid) {
  const list = await glab(cwd, ["api", `projects/:id/merge_requests/${iid}/discussions?per_page=100`]);
  if (!Array.isArray(list)) return null;
  return list.filter((d) => d.notes?.some((n) => n.resolvable && !n.resolved)).length;
}

// The open MR of `branch` in `cwd`'s repo: { iid, url, draft, status, pipelineUrl, conflicts, unresolved } (status: the head pipeline's,
// or null; unresolved: open threads, or null), null when it has none, undefined when glab failed (GitLab unreachable).
// The list names the MR, the view has its pipeline; with several open MRs the newest counts.
export async function mrOf(cwd, branch) {
  const list = await glab(cwd, ["mr", "list", "--source-branch", branch, "--output", "json"]);
  if (!Array.isArray(list)) return undefined;
  const found = list.find((m) => m.state === "opened");
  if (!found) return null;
  const [mr, open] = await Promise.all([glab(cwd, ["mr", "view", String(found.iid), "--output", "json"]), unresolved(cwd, found.iid)]);
  if (typeof mr?.iid !== "number") return undefined;
  return {
    iid: mr.iid,
    url: mr.web_url,
    draft: mr.draft === true,
    status: mr.head_pipeline?.status ?? null,
    pipelineUrl: mr.head_pipeline?.web_url ?? null,
    conflicts: mr.has_conflicts === true,
    unresolved: open,
  };
}

const DONE = new Set(["success", "failed", "canceled", "skipped"]);
export const finished = (status) => status != null && DONE.has(status);

// A pipeline status's theme colour name and mark.
export function look(status) {
  switch (status) {
    case "success": return { mark: "✔", color: "ansi2" };
    case "failed": return { mark: "✘", color: "ansi1" };
    case "running": return { mark: "●", color: "working" };
    case "manual": return { mark: "▶", color: "ansi3" };
    case "canceled": case "skipped": return { mark: "⊘", color: "dim" };
    default: return { mark: "◌", color: "ansi3" };
  }
}
