import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { groupProfiles, profileName } from "../src/paths.js";
import { computeMetrics } from "../src/metrics.js";
import { merge, parseHistoryText } from "../src/parse-core.js";
import { decode, decodeMany, encode, encodeMany } from "../src/codec.js";

test("profile names come from the config dir's basename", () => {
  assert.equal(profileName("/Users/me/.claude"), null);
  assert.equal(profileName("/Users/me/.config/claude"), null);
  assert.equal(profileName("/Users/me/.claude-quture"), "quture");
  assert.equal(profileName("/Users/me/.claude.work"), "work");
  assert.equal(profileName("/Users/me/.claude_alt"), "alt");
  assert.equal(profileName("/data/cc"), "cc");
});

test("dirs group by profile, the default first and merged", () => {
  const groups = groupProfiles(["/data/cc", "/Users/me/.claude-quture", "/Users/me/.claude", "/Users/me/.config/claude"]);
  assert.deepEqual(groups, [
    { profile: null, dirs: ["/Users/me/.claude", "/Users/me/.config/claude"] },
    { profile: "cc", dirs: ["/data/cc"] },
    { profile: "quture", dirs: ["/Users/me/.claude-quture"] },
  ]);
  assert.deepEqual(groupProfiles([]), []);
});

const fixture = fileURLToPath(new URL("./fixtures/history.sample.jsonl", import.meta.url));
const m = computeMetrics(merge(parseHistoryText(readFileSync(fixture, "utf8"))), { machines: ["box"] });

test("one part encodes exactly like encode()", async () => {
  const one = await encodeMany([{ metrics: m, label: "box" }]);
  assert.equal(one, await encode(m, "box"));
  assert.ok(!one.includes("~"));
  const back = await decodeMany(one);
  assert.equal(back.length, 1);
  assert.deepEqual(back[0], await decode(one));
  assert.equal(back[0].label, "box");
});

test("two parts round-trip in order", async () => {
  const other = computeMetrics(merge(parseHistoryText(readFileSync(fixture, "utf8"))), { machines: ["box (work)"] });
  const many = await encodeMany([
    { metrics: m, label: "box" },
    { metrics: other, label: "box (work)" },
  ]);
  assert.equal(many.split("~").length, 2);
  const back = await decodeMany(many);
  assert.deepEqual(back.map((p) => p.label), ["box", "box (work)"]);
  assert.deepEqual(back[0].series, m.series);
  assert.deepEqual(back[1].stats, other.stats);
});
