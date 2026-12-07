// The running Liberty of a git checkout and the URL of its SPA, read from the server's own log. macOS, this computer only.
import { exec } from "herdr";
import { readdir } from "fs/promises";

const roots = new Map(); // folder -> git toplevel, or null outside a repo

async function gitRoot(folder) {
  if (roots.has(folder)) return roots.get(folder);
  const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder }).catch(() => null);
  const root = r?.code === 0 ? r.stdout.trim() : null;
  roots.set(folder, root);
  return root;
}

// Liberty's "Web application available" line names the SPA's port and path; only http, on the LAN address.
const LINE = String.raw`CWWKT0016I.*http://[^/ ]+:([0-9]+)([^ ]*/zlpfall/web/)$`;

// The SPA's `{ port, url }` for the newest such line of a server's messages.log, or null.
async function spaUrl(log) {
  const r = await exec("grep", ["-E", LINE, log]).catch(() => null);
  const m = r?.code === 0 ? new RegExp(LINE).exec(r.stdout.trim().split("\n").at(-1)) : null;
  return m ? { port: Number(m[1]), url: `http://localhost:${m[1]}${m[2]}` } : null;
}

// messages.log is replaced on every start but survives a stop: only a port that accepts a connection counts.
async function open(port) {
  const r = await exec("nc", ["-z", "-w1", "localhost", String(port)]).catch(() => null);
  return r?.code === 0;
}

async function inCheckout(root) {
  const servers = `${root}/OpenLiberty/wlp/usr/servers`;
  const names = await readdir(servers).catch(() => []);
  const found = await Promise.all(names.map(async (n) => {
    const spa = await spaUrl(`${servers}/${n}/logs/messages.log`);
    return spa && (await open(spa.port)) ? spa : null;
  }));
  return found.filter(Boolean);
}

// { gitRoot: [{ port, url }] } for the checkouts with a running Liberty. `folders`: every folder something works in now.
export async function scanLiberty(folders) {
  const roots = new Set((await Promise.all([...new Set(folders)].map(gitRoot))).filter(Boolean));
  const byRoot = {};
  await Promise.all([...roots].map(async (root) => {
    const found = await inCheckout(root);
    if (found.length) byRoot[root] = found;
  }));
  return byRoot;
}
