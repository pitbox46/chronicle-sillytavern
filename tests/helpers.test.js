import { describe, it } from "node:test";
import assert from "node:assert";
import { ageAndCapBullets, dedupAndCapBullets, addBullet, removeBullet, prunePreserving, isNotebookTagged, normalizeNotebookKey, normalizeBulletKey, applyNotebookRules, normalizeNotebookEntries } from "../src/helpers.js";

const gun = {
  name: "Chekhov's Gun",
  config: {
    rules: {
      aging: { by: 1, deleteAt: 10, lockedFrozen: true },
      cap: { maxActive: 6, maxLocked: 4 },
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
    assert.deepEqual(out, ["Loose hook (w2, a9/10)", "Mira's sword (w3, a3/10) [LOCKED]"]);
    // Locked stays frozen; unlocked hits deleteAt (10) next age and drops.
    assert.deepEqual(ageAndCapBullets(gun, out), ["Mira's sword (w3, a3/10) [LOCKED]"]);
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
