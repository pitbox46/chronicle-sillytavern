import { describe, it } from "node:test";
import assert from "node:assert";
import { ageAndCapBullets, dedupAndCapBullets, addBullet, normalizeBulletKey } from "../src/helpers.js";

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
});
