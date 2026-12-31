import { describe, it } from "node:test";
import assert from "node:assert";
import { ageAndCapBullets, dedupAndCapBullets, addBullet, removeBullet, prunePreserving, isNotebookTagged, normalizeNotebookKey, normalizeBulletKey, applyNotebookRules, normalizeNotebookEntries, parseBullet, unlockBullet, chekhovThreshold, evaluateChekhov } from "../src/helpers.js";

const gun = {
  name: "Chekhov's Gun",
  config: {
    rules: {
      chekhov: true,
      aging: { by: 1, deleteAt: 10, lockedFrozen: true },
      cap: { maxActive: 6, maxLocked: 4 },
      firedMax: 3,
      lockDeleteAt: 12,
    },
  },
};

describe("Chekhov bullet dedup", () => {
  it("normalizeBulletKey ignores punctuation and case", () => {
    assert.equal(normalizeBulletKey("Mira's Sword."), normalizeBulletKey("Mira's sword"));
    assert.equal(normalizeBulletKey("  Mira   sword "), "mira sword");
  });
  it("ageAndCapBullets dedups near-duplicates and ages once", () => {
    const out = ageAndCapBullets(gun, [
      "Mira's sword (w2, a3/10)",
      "Mira's sword. (w1, a5/10)",
    ]);
    assert.equal(out.length, 1);
    assert.equal(out[0], "Mira's sword (w2, a4/10)"); // aged once, first kept
  });
  it("addBullet ignores a duplicate description", () => {
    const items = ["Mira's sword (w2, a3/10)"];
    assert.deepEqual(addBullet(items, "Mira's sword (w1, a0/10)"), items);
  });
  it("addBullet starts new bullets at a0", () => {
    const out = addBullet(["Mira's sword (w2, a3/10)"], "New hook (w2, a5/10)");
    assert.equal(out[1], "New hook (w2, a0/10)");
  });
  it("aging preserves description, weight and locked — only age changes", () => {
    const out = ageAndCapBullets(gun, ["Mira's sword (w3, a3/10) [LOCKED]", "Loose hook (w2, a8/10)"]);
    assert.deepEqual(out, ["Loose hook (w2, a9/10)", "Mira's sword (w3, a3/10) [LOCKED] (t1)"]);
    // Locked stays frozen (age unchanged); unlocked hits deleteAt (10) next age and drops.
    assert.deepEqual(ageAndCapBullets(gun, out), ["Mira's sword (w3, a3/10) [LOCKED] (t2)"]);
  });
  it("add then cap does not age twice", () => {
    const aged = ageAndCapBullets(gun, ["Mira's sword (w2, a3/10)"]);
    const out = dedupAndCapBullets(gun, addBullet(aged, "New hook (w1, a0/10)"));
    assert.deepEqual(out, ["Mira's sword (w2, a4/10)", "New hook (w1, a0/10)"]);
  });
  it("normalizeBulletKey treats possessives as the same description", () => {
    assert.equal(normalizeBulletKey("Mira's sword"), normalizeBulletKey("Mira sword"));
    assert.equal(normalizeBulletKey("Mira's sword."), normalizeBulletKey("Mira sword"));
  });
  it("removeBullet drops a stale bullet by normalized description only", () => {
    const items = ["Mira's sword (w2, a3/10)", "Loose hook (w1, a2/10)"];
    assert.deepEqual(removeBullet(items, "Mira sword"), ["Loose hook (w1, a2/10)"]);
    assert.deepEqual(removeBullet(items, "No such hook"), items);
  });
});

describe("GM's Notebook pruning", () => {
  const nb = {
    name: "GM's Notebook",
    config: { keepLast: 10, rules: { notebook: { max: 10, preservePrefix: "[R]" } } },
  };
  it("isNotebookTagged requires [R], [T] or [D] plus text", () => {
    assert.equal(isNotebookTagged("[R] Keep this"), true);
    assert.equal(isNotebookTagged("[T] Thread"), true);
    assert.equal(isNotebookTagged("[D] Check"), true);
    assert.equal(isNotebookTagged("Untagged entry"), false);
    assert.equal(isNotebookTagged("[X] Nope"), false);
    assert.equal(isNotebookTagged("[R]"), false);
  });
  it("normalizeNotebookEntries drops untagged and dedups by content", () => {
    assert.deepEqual(
      normalizeNotebookEntries(["Untagged", "[T] Mira's sword", "[D] Mira sword", "[R] Keep"], 10),
      ["[T] Mira's sword", "[R] Keep"],
    );
  });
  it("prunePreserving drops oldest non-[R] first and never [R]", () => {
    const entries = ["[T] Old thread", "[R] Reminder", "[T] Middle", "[D] Debug", "[T] New"];
    assert.deepEqual(prunePreserving(entries, 3, "[R]"), ["[R] Reminder", "[D] Debug", "[T] New"]);
    // All preserved: stays over max (never prune [R]).
    assert.deepEqual(prunePreserving(["[R] One", "[R] Two"], 1, "[R]"), ["[R] One", "[R] Two"]);
    // Under max: untouched, order preserved.
    assert.deepEqual(prunePreserving(["[T] A", "[R] B"], 10, "[R]"), ["[T] A", "[R] B"]);
  });
  it("applyNotebookRules prunes over 10, preserving [R]", () => {
    const entries = Array.from({ length: 12 }, (_, i) => `[T] Thread ${i}`);
    entries[2] = "[R] Reminder";
    const out = applyNotebookRules(nb, entries);
    assert.equal(out.length, 10);
    assert.ok(out.includes("[R] Reminder"));
    assert.ok(!out.includes("[T] Thread 0"));
    assert.ok(!out.includes("[T] Thread 1"));
  });
});

describe("Chekhov formalization", () => {
  it("parseBullet keeps dep, secret and lock fields", () => {
    const b = parseBullet("Mira's sword (w3, a4/10) [dep: Mira] [secret] [LOCKED: TIME: 04:20 PM (t2)]");
    assert.equal(b.weight, 3);
    assert.equal(b.age, 4);
    assert.equal(b.dep, "Mira");
    assert.equal(b.secret, true);
    assert.equal(b.locked, true);
    assert.equal(b.lockType, "TIME");
    assert.equal(b.lockTarget, "04:20 PM");
    assert.equal(b.lockTurns, 2);
  });
  it("structured addBullet uses initial details only, age a0, ≤8 words", () => {
    const out = addBullet([], {
      desc: "Mira meets the stranger in the tavern tonight please keep this short",
      w: 9, dep: "Mira", secret: true, locked: true, lockType: "CHAR", lockTarget: "Mira",
    });
    assert.equal(out.length, 1);
    const b = parseBullet(out[0]);
    assert.equal(b.text, "Mira meets the stranger in the tavern tonight");
    assert.equal(b.weight, 3);
    assert.equal(b.age, 0);
    assert.equal(b.locked, true);
    assert.equal(b.lockType, "CHAR");
    assert.equal(b.lockTarget, "Mira");
    assert.equal(b.lockTurns, 0);
  });
  it("locked bullets expire after lockDeleteAt turns, age stays frozen", () => {
    let items = ["Locked hook (w2, a3/10) [LOCKED: CHAR: Mira (t11)]"];
    const out = ageAndCapBullets(gun, items);
    assert.deepEqual(out, []);
  });
  it("fired bullets are capped to last 3 and pass through aging", () => {
    const items = [
      "FIRED: Old one (w1, a4/10)",
      "FIRED: Second one (w1, a4/10)",
      "FIRED: Third one (w1, a4/10)",
      "FIRED: Fourth one (w1, a4/10)",
    ];
    const out = ageAndCapBullets(gun, items);
    assert.equal(out.length, 3);
    assert.ok(out[0].startsWith("FIRED: Second one"));
  });
  it("unlockBullet unlocks TIME/CHAR/CROWD when conditions are met", () => {
    const ctx = { nowMinutes: 980, presentNames: new Set(["mira", "bob", "carol"]), locationName: "Tavern" }; // 04:20 PM
    const time = parseBullet("Deadline hook (w2, a3/10) [LOCKED: TIME: 04:20 PM]");
    assert.equal(unlockBullet(time, ctx).locked, false);
    const char = parseBullet("Mira hook (w2, a3/10) [LOCKED: CHAR: Mira]");
    assert.equal(unlockBullet(char, ctx).locked, false);
    const crowd = parseBullet("Crowd hook (w2, a3/10) [LOCKED: CROWD: none]");
    assert.equal(unlockBullet(crowd, ctx).locked, false);
    const state = parseBullet("State hook (w2, a3/10) [LOCKED: STATE: calm]");
    assert.equal(unlockBullet(state, ctx).locked, true);
  });
  it("threshold is base minus age, minus present/location, minus urgency", () => {
    const ctx = { nowMinutes: 260, presentNames: new Set(["mira"]), locationName: "Tavern" };
    // w3 base 8, age 4 → 4; present "Mira" → 3; location "Tavern" → 2.
    assert.equal(chekhovThreshold(parseBullet("Mira in Tavern (w3, a4/10)"), ctx), 2);
    // w1 base 18, age 0 → 18.
    assert.equal(chekhovThreshold(parseBullet("Far hook (w1, a0/10)"), ctx), 18);
  });
  it("evaluateChekhov fires at age >= 4, jams on Nat 1, keeps last 3 fired", () => {
    const ctx = { nowMinutes: 260, presentNames: new Set(), locationName: "" };
    const res = evaluateChekhov(gun, [
      "Young hook (w1, a3/10)",
      "Old hook (w3, a4/10)",
      "Jam hook (w3, a4/10)",
    ], ctx, [20, 1, 10]); // seeds go only to age>=4 bullets: Old=20 fires, Jam=1 jams
    assert.ok(res.items.some((i) => i.startsWith("FIRED: Old hook")));
    assert.equal(res.jammed[0], "Jam hook");
    assert.ok(!res.items.some((i) => parseBullet(i).text === "Jam hook"));
    assert.ok(res.items.some((i) => i.startsWith("Young hook")));
  });
  it("Nat 20 with ≥2 fires grants −4 to remaining eligible", () => {
    const ctx = { nowMinutes: 260, presentNames: new Set(), locationName: "" };
    const res = evaluateChekhov(gun, [
      "First hook (w3, a4/10)",
      "Second hook (w3, a4/10)",
      "Third hook (w3, a4/10)",
    ], ctx, [20, 10, 3]); // thresholds: 8−4=4; 3 < 4 but ≥ 4−4=0 → fires in −4 pass
    assert.equal(res.items.filter((i) => i.startsWith("FIRED:")).length, 3);
  });
  it("Nat 1 with ≥2 fires flags calamity on fired entries", () => {
    const ctx = { nowMinutes: 260, presentNames: new Set(), locationName: "" };
    const res = evaluateChekhov(gun, [
      "First hook (w3, a4/10)",
      "Second hook (w3, a4/10)",
      "Jam hook (w3, a4/10)",
    ], ctx, [20, 10, 1]);
    assert.equal(res.calamity, true);
    assert.ok(res.items.some((i) => i.includes("[CALAMITY]")));
  });
});
