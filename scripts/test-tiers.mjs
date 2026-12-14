#!/usr/bin/env node
// Test tiers (tests/README.md “测试分级”): runs a tier of Vitest files chosen by
// their measured duration in tests/test-tiers.json, or refreshes those
// durations from Vitest's local results cache.
//
//   node scripts/test-tiers.mjs fast [--measured-only] [vitest args…]
//                                                         files measured < fast_seconds, plus unmeasured ones unless --measured-only
//   node scripts/test-tiers.mjs related [--with-slow] [vitest args…]
//                                                         tests importing the files changed against HEAD, slow ones left out
//   node scripts/test-tiers.mjs slow [vitest args…]       files measured ≥ slow_seconds
//   node scripts/test-tiers.mjs list                      how many files and minutes each tier holds
//   node scripts/test-tiers.mjs measure                   rewrite tests/test-tiers.json from the last runs
// No tier picks a file in tests/quarantine.json.
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { quarantine } from "./test-guard.mjs";

const root = new URL("..", import.meta.url).pathname;
const tiersFile = join(root, "tests/test-tiers.json");
const vitest = join(root, "node_modules/.bin/vitest");
const testRoots = ["apps", "packages"];

/** Every Vitest file the root config collects (sandbox/ and .claude/ are excluded there). */
function testFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.test\.tsx?$/.test(entry.name)) out.push(relative(root, path));
    }
  };
  for (const top of testRoots)
    if (existsSync(join(root, top))) walk(join(root, top));
  return out.sort();
}

function readTiers() {
  if (!existsSync(tiersFile))
    throw new Error(
      "tests/test-tiers.json is missing: run `node scripts/test-tiers.mjs measure` after a test run",
    );
  return JSON.parse(readFileSync(tiersFile, "utf8"));
}

const held = quarantine(root).held;

function select(tier, tiers, all, measuredOnly = false) {
  const seconds = tiers.files;
  const fast = tiers.fast_seconds,
    slow = tiers.slow_seconds;
  const files = all.filter((f) => !held.includes(f));
  if (tier === "fast")
    return files.filter((f) =>
      seconds[f] === undefined ? !measuredOnly : seconds[f] < fast,
    );
  if (tier === "slow")
    return files.filter((f) => seconds[f] !== undefined && seconds[f] >= slow);
  throw new Error(`unknown tier ${tier}`);
}

function minutes(list, seconds) {
  return (list.reduce((s, f) => s + (seconds[f] ?? 0), 0) / 60).toFixed(1);
}

function run(args) {
  const result = spawnSync(
    vitest,
    ["run", "--passWithNoTests=false", ...args],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  process.exit(result.status ?? 1);
}

function changedFiles() {
  const git = (args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  const names = new Set([
    ...git(["diff", "--name-only", "HEAD"]),
    ...git(["ls-files", "--others", "--exclude-standard"]),
  ]);
  return [...names].filter(
    (f) =>
      testRoots.some((top) => f.startsWith(`${top}/`)) &&
      /\.(m?[jt]sx?|css)$/.test(f) &&
      existsSync(join(root, f)),
  );
}

const say = (line) => process.stdout.write(`${line}\n`);

const [command, ...rest] = process.argv.slice(2);

if (command === "measure") {
  const cacheDir = join(root, "node_modules/.vite/vitest");
  const caches = existsSync(cacheDir)
    ? readdirSync(cacheDir).map((d) => join(cacheDir, d, "results.json"))
    : [];
  const files = new Set(testFiles());
  const old = existsSync(tiersFile) ? readTiers() : null;
  const seconds = { ...(old?.files ?? {}) };
  for (const cache of caches.filter((c) => existsSync(c)))
    for (const [key, value] of JSON.parse(readFileSync(cache, "utf8"))
      .results) {
      const file = key.replace(/^[^:]*:/, "");
      if (files.has(file) && value.duration > 0)
        seconds[file] = Math.round(value.duration / 100) / 10;
    }
  for (const file of Object.keys(seconds))
    if (!files.has(file)) delete seconds[file];
  const sorted = Object.fromEntries(
    Object.entries(seconds).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(
    tiersFile,
    `${JSON.stringify(
      {
        measured: new Date().toISOString().slice(0, 10),
        fast_seconds: old?.fast_seconds ?? 10,
        slow_seconds: old?.slow_seconds ?? 60,
        files: sorted,
      },
      null,
      2,
    )}\n`,
  );
  say(
    `tests/test-tiers.json: ${Object.keys(sorted).length} of ${files.size} test files measured`,
  );
} else if (command === "list") {
  const tiers = readTiers(),
    files = testFiles(),
    seconds = tiers.files;
  const fast = select("fast", tiers, files),
    slow = select("slow", tiers, files);
  const unmeasured = files.filter((f) => seconds[f] === undefined);
  say(`measured ${tiers.measured}; ${files.length} test files`);
  say(
    `fast  (< ${tiers.fast_seconds} s): ${fast.length} files, ${minutes(fast, seconds)} min one after another (${unmeasured.length} unmeasured counted here)`,
  );
  say(
    `slow  (≥ ${tiers.slow_seconds} s): ${slow.length} files, ${minutes(slow, seconds)} min one after another`,
  );
  say(
    `all: ${minutes(files, seconds)} min one after another; Vitest runs about four files at once`,
  );
  say(
    `quarantine (tests/quarantine.json): ${held.length} files, not in any tier`,
  );
} else if (command === "fast" || command === "slow") {
  const measuredOnly = command === "fast" && rest.includes("--measured-only");
  const list = select(command, readTiers(), testFiles(), measuredOnly);
  run([...list, ...rest.filter((a) => a !== "--measured-only")]);
} else if (command === "related") {
  const withSlow = rest.includes("--with-slow");
  const args = rest.filter((a) => a !== "--with-slow");
  const changed = changedFiles();
  if (!changed.length) {
    say("No changed source or test files against HEAD.");
    process.exit(0);
  }
  const slow = withSlow ? [] : select("slow", readTiers(), testFiles());
  if (slow.length)
    say(
      `Leaving out ${slow.length} slow files (≥ ${readTiers().slow_seconds} s); add --with-slow to include them.`,
    );
  const result = spawnSync(
    vitest,
    [
      "related",
      "--run",
      "--passWithNoTests",
      ...changed,
      ...[...slow, ...held].flatMap((f) => ["--exclude", f]),
      ...args,
    ],
    { cwd: root, stdio: "inherit" },
  );
  process.exit(result.status ?? 1);
} else {
  process.stderr.write(
    "usage: node scripts/test-tiers.mjs fast [--measured-only]|related [--with-slow]|slow|list|measure [vitest args…]\n",
  );
  process.exit(2);
}
