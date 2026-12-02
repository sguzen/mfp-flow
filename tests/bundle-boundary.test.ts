/**
 * The one rule that keeps the API key off a public page: nothing the browser
 * bundle reaches may touch `ws` or `ws-node.ts`.
 *
 * It is enforced here rather than by a comment because the failure is silent
 * and expensive — an accidental import would ship a key-shaped code path into
 * a page anyone can read. Walking the real import graph from the real entry
 * point is the only check that cannot drift.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");
const ENTRIES = ["src/main.ts", "src/ext/embed.ts"];

/** Every relative specifier in a module, as written. */
function importsOf(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)) out.push(m[1]);
  return out;
}

function resolveSpecifier(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null; // a package, not a file in this tree
  const base = join(dirname(from), spec);
  for (const cand of [base, `${base}.ts`, base.replace(/\.js$/, ".ts"), join(base, "index.ts")]) {
    try {
      readFileSync(resolve(ROOT, cand), "utf8");
      return cand.replace(/\\/g, "/");
    } catch {
      /* try the next shape */
    }
  }
  return null;
}

/** Modules reachable from `entry`, plus the bare packages they pull in. */
function graph(entry: string): { files: Set<string>; packages: Map<string, string[]> } {
  const files = new Set<string>();
  const packages = new Map<string, string[]>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    let src: string;
    try {
      src = readFileSync(resolve(ROOT, file), "utf8");
    } catch {
      continue; // a .css or .json leaf
    }
    for (const spec of importsOf(src)) {
      const rel = resolveSpecifier(file, spec);
      if (rel) queue.push(rel);
      else if (!spec.startsWith(".")) packages.set(spec, [...(packages.get(spec) ?? []), file]);
    }
  }
  return { files, packages };
}

describe("the browser bundle", () => {
  it("is reachable at all (the walk would pass vacuously otherwise)", () => {
    const { files } = graph("src/main.ts");
    expect(files.size).toBeGreaterThan(20);
    expect(files).toContain("src/data/stream.ts");
  });

  for (const entry of ENTRIES)
    it(`never reaches ws-node.ts or ws from ${entry}`, () => {
      const { files, packages } = graph(entry);
      const offenders = [...files].filter((f) => /ws-node/.test(f));
      expect(offenders, "a browser entry point imports the Node-only socket").toEqual([]);
      expect([...packages.keys()], "a browser entry point imports the ws package").not.toContain("ws");
    });

  it("keeps the Node-only socket to Node callers", () => {
    // ws-node.ts is where the key is read and the header is set; every importer
    // of it must be a server, a script or a test, never part of the page
    const nodeOnly = ["relay/relay.ts", "recorder/server.ts", "src/mcp/feeds.ts", "scripts/smoke.ts", "relay/server.ts"];
    for (const f of nodeOnly) expect(readFileSync(resolve(ROOT, f), "utf8")).toBeTruthy();
    const { files } = graph("src/main.ts");
    for (const f of nodeOnly) expect(files).not.toContain(relative(ROOT, resolve(ROOT, f)).replace(/\\/g, "/"));
  });
});
