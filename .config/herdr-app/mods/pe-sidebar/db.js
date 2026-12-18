// The branch database (PDB) of a checkout: the service `zlpdb create` wrote to its .mvn/maven.config, if any.
import { readFile } from "fs/promises";

// { gitRoot: service } for the checkouts that have one; a checkout without the line runs against the default.
export async function scanDb(roots) {
  const found = await Promise.all(roots.map(async (root) => {
    const text = await readFile(`${root}/.mvn/maven.config`, "utf8").catch(() => "");
    return [root, /^-Dzlp\.db\.service=(\S+)/m.exec(text)?.[1] ?? null];
  }));
  return Object.fromEntries(found.filter(([, service]) => service));
}
