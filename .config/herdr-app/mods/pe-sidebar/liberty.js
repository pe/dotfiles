// The running Liberty of a space's git checkout and the URL of its SPA, read from the server's own log. macOS, this computer only.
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

// { spaceId: [{ port, url }] }. `places`: [{ id, folder }], where each space is now; every space in a checkout lists its Liberty.
export async function scanLiberty(places) {
  const spaceRoots = await Promise.all(places.map(async (p) => [p.id, p.folder && (await gitRoot(p.folder))]));
  const perRoot = new Map();
  for (const [, root] of spaceRoots) if (root && !perRoot.has(root)) perRoot.set(root, inCheckout(root));
  const bySpace = {};
  for (const [id, root] of spaceRoots) {
    const found = root ? await perRoot.get(root) : [];
    if (found.length) bySpace[id] = found;
  }
  return bySpace;
}
