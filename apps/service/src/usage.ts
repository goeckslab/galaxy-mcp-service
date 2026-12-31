import { createHmac } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Usage counts, kept without a record of anyone's use.
 *
 * Every tool call adds one line to that day's calls file: the tool, the client, the site and
 * whether it succeeded, with no account. Counting people needs to tell the same person apart
 * from another, so each account is reduced to a keyed hash and held only for the current day and
 * month. When a day or month is over, only how many there were is kept, and the hashes are
 * deleted. The one lasting list is seen.txt, the hashes of everyone counted so far, which tells
 * a new user from a returning one. It holds no dates, tools or sites.
 *
 * The scheduled user check is not counted. user-check holds the time of its last call, so that the
 * server monitor (deploy/server/monitor.sh) notices when the check, on another machine, stops.
 *
 * Several processes may share one directory: lines are appended, and a period is closed under a
 * lock by whichever process gets there first.
 */
export interface Usage {
  record(call: { subject: string; client: string; site: string; tool: string; ok: boolean }): void;
  /** Close every day and month that is over. Runs on its own every hour once started. */
  close(now?: Date): void;
  stop(): void;
}

// A call made just before midnight may still be writing; a period closes a little after it ends.
const GRACE_MS = 5 * 60 * 1000;
const STALE_LOCK_MS = 60 * 1000;

/** The scheduled user check (deploy/server/user-check.py) is not a person using the service. */
const USER_CHECK_CLIENT = "galaxy-user-check";

const dayOf = (time: Date) => time.toISOString().slice(0, 10);
const monthOf = (time: Date) => time.toISOString().slice(0, 7);
const unique = (text: string) => new Set(text.split("\n").filter(Boolean));

export function createUsage(dir: string, key: Buffer, clock: () => Date = () => new Date()): Usage {
  if (key.length < 32) throw new Error("USAGE_HASH_KEY must hold at least 32 bytes.");
  const active = join(dir, "active");
  const calls = join(dir, "calls");
  mkdirSync(active, { recursive: true });
  mkdirSync(calls, { recursive: true });
  // Hashes this process has already written for the current day and month, to write each once.
  let written = { day: "", month: "", hashes: new Set<string>(), monthly: new Set<string>() };

  function record({ subject, client, site, tool, ok }: Parameters<Usage["record"]>[0]): void {
    const now = clock();
    const day = dayOf(now);
    const month = monthOf(now);
    appendFileSync(join(calls, `${day}.jsonl`), JSON.stringify({ tool, client, site, ok }) + "\n");
    if (written.day !== day) written = { ...written, day, hashes: new Set() };
    if (written.month !== month) written = { ...written, month, monthly: new Set() };
    const hash = createHmac("sha256", key).update(subject).digest("base64url");
    if (!written.hashes.has(hash)) {
      written.hashes.add(hash);
      appendFileSync(join(active, `day-${day}.txt`), hash + "\n");
    }
    if (!written.monthly.has(hash)) {
      written.monthly.add(hash);
      appendFileSync(join(active, `month-${month}.txt`), hash + "\n");
    }
  }

  function close(now = clock()): void {
    const settled = new Date(now.getTime() - GRACE_MS);
    const lock = join(dir, ".lock");
    try {
      mkdirSync(lock);
    } catch {
      // Another process is closing periods; a lock left by a crash is cleared for the next round.
      try {
        if (now.getTime() - statSync(lock).mtimeMs > STALE_LOCK_MS)
          rmSync(lock, { recursive: true, force: true });
      } catch {
        /* gone already */
      }
      return;
    }
    try {
      const seenPath = join(dir, "seen.txt");
      const seen = unique(readFileSync(seenPath, { encoding: "utf8", flag: "a+" }));
      for (const file of readdirSync(active).sort()) {
        const match = /^(day|month)-(\d{4}-\d{2}(?:-\d{2})?)\.txt$/.exec(file);
        if (!match) continue;
        const [, kind, period] = match as unknown as [string, "day" | "month", string];
        if (period >= (kind === "day" ? dayOf(settled) : monthOf(settled))) continue;
        const path = join(active, file);
        const hashes = unique(readFileSync(path, "utf8"));
        const entry: Record<string, unknown> = { period, users: hashes.size };
        if (kind === "day") {
          const fresh = [...hashes].filter((hash) => !seen.has(hash));
          entry.new_users = fresh.length;
          if (fresh.length) appendFileSync(seenPath, fresh.join("\n") + "\n");
          fresh.forEach((hash) => seen.add(hash));
        }
        appendFileSync(join(dir, `${kind}s.jsonl`), JSON.stringify(entry) + "\n");
        unlinkSync(path);
      }
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }

  close();
  const timer = setInterval(
    () => {
      try {
        close();
      } catch (error) {
        console.error(
          JSON.stringify({ event: "usage_close_failed", error_name: (error as Error).name }),
        );
      }
    },
    60 * 60 * 1000,
  );
  timer.unref();
  return {
    record(call) {
      // Counting never stands in the way of a tool call.
      try {
        if (call.client === USER_CHECK_CLIENT)
          writeFileSync(join(dir, "user-check"), clock().toISOString() + "\n");
        else record(call);
      } catch (error) {
        console.error(
          JSON.stringify({ event: "usage_record_failed", error_name: (error as Error).name }),
        );
      }
    },
    close,
    stop: () => clearInterval(timer),
  };
}
