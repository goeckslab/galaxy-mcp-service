import { mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createUsage, type Usage } from "../../apps/service/src/usage.js";

const key = Buffer.alloc(32, 7);
const started: Usage[] = [];
afterEach(() => started.splice(0).forEach((usage) => usage.stop()));

function setup(start: string) {
  const dir = mkdtempSync(join(tmpdir(), "usage-"));
  const clock = { now: new Date(start) };
  const usage = createUsage(dir, key, () => clock.now);
  started.push(usage);
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  const lines = (path: string) =>
    read(path)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  // Every file the directory holds, for checking that no account appears anywhere.
  const everything = () =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
      .join("\n");
  const call = (subject: string, tool = "get_histories", ok = true) =>
    usage.record({ subject, client: "https://claude.ai/oauth/x", site: "us", tool, ok });
  return { dir, clock, usage, read, lines, everything, call };
}

describe("usage counts", () => {
  it("leaves out the scheduled user check, and keeps only when it last called", () => {
    const { usage, read, dir } = setup("2026-12-09T10:00:00Z");
    const before = readdirSync(dir, { recursive: true });
    usage.record({
      subject: "check-account",
      client: "galaxy-user-check",
      site: "test",
      tool: "run_tool",
      ok: true,
    });
    expect(read("user-check")).toBe("2026-12-09T10:00:00.000Z\n");
    expect(readdirSync(dir, { recursive: true }).sort()).toEqual([...before, "user-check"].sort());
  });

  it("count calls without an account, and people only as numbers once a day or month is over", () => {
    const { clock, usage, lines, read, everything, call, dir } = setup("2026-12-09T10:00:00Z");
    call("alice");
    call("alice", "run_tool", false);
    call("bob");
    expect(lines("calls/2026-12-09.jsonl")).toEqual([
      { tool: "get_histories", client: "https://claude.ai/oauth/x", site: "us", ok: true },
      { tool: "run_tool", client: "https://claude.ai/oauth/x", site: "us", ok: false },
      { tool: "get_histories", client: "https://claude.ai/oauth/x", site: "us", ok: true },
    ]);
    // Each person is written once for the day, as a keyed hash.
    expect(read("active/day-2026-12-09.txt").split("\n").filter(Boolean)).toHaveLength(2);

    clock.now = new Date("2026-12-10T09:00:00Z");
    call("alice");
    call("carol");
    usage.close();
    expect(lines("days.jsonl")).toEqual([{ period: "2026-12-09", users: 2, new_users: 2 }]);
    expect(readdirSync(join(dir, "active")).sort()).toEqual([
      "day-2026-12-10.txt",
      "month-2026-12.txt",
    ]);

    clock.now = new Date("2027-01-01T01:00:00Z");
    usage.close();
    expect(lines("days.jsonl")).toEqual([
      { period: "2026-12-09", users: 2, new_users: 2 },
      { period: "2026-12-10", users: 2, new_users: 1 },
    ]);
    expect(lines("months.jsonl")).toEqual([{ period: "2026-12", users: 3 }]);
    expect(readdirSync(join(dir, "active"))).toEqual([]);
    // What lasts: everyone counted so far, as hashes, with nothing else beside them.
    expect(read("seen.txt").split("\n").filter(Boolean)).toHaveLength(3);
    expect(everything()).not.toMatch(/alice|bob|carol/);
  });

  it("closes a period only a few minutes after it ends, so a call made at midnight is still counted", () => {
    const { clock, usage, call, dir } = setup("2026-12-09T23:59:00Z");
    call("alice");
    clock.now = new Date("2026-12-10T00:02:00Z");
    usage.close();
    expect(readdirSync(join(dir, "active"))).toContain("day-2026-12-09.txt");
    clock.now = new Date("2026-12-10T00:06:00Z");
    usage.close();
    expect(readdirSync(join(dir, "active"))).not.toContain("day-2026-12-09.txt");
  });

  it("leaves closing to a process that holds the lock, and clears a lock left by a crash", () => {
    const { clock, usage, call, dir } = setup("2026-12-09T10:00:00Z");
    call("alice");
    mkdirSync(join(dir, ".lock"));
    clock.now = new Date("2026-12-11T00:00:00Z");
    utimesSync(join(dir, ".lock"), clock.now, clock.now);
    usage.close();
    expect(readdirSync(join(dir, "active"))).toContain("day-2026-12-09.txt");
    const old = new Date(clock.now.getTime() - 120_000);
    utimesSync(join(dir, ".lock"), old, old);
    usage.close(); // clears the stale lock
    usage.close();
    expect(readdirSync(join(dir, "active"))).not.toContain("day-2026-12-09.txt");
  });

  it("refuses a short key", () => {
    expect(() => createUsage(mkdtempSync(join(tmpdir(), "usage-")), Buffer.alloc(16))).toThrow(
      /32 bytes/,
    );
  });
});
