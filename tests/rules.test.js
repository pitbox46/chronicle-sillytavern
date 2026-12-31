import { describe, it } from "node:test";
import assert from "node:assert";
import {
  clamp, clampInt, rollDice, rollDiceMany, dcBand, diceOutcome,
  scoreModifier, applyPeriodic, applyDelta, ageBullets, capList,
  selectTable, eventFromTable, advanceClock, advanceDate,
  parseDateParts, isDateValue, isClock, isDate,
} from "../src/rules.js";

describe("clamps and dice", () => {
  it("clamps", () => {
    assert.equal(clampInt(25, -5, 20), 20);
    assert.equal(clampInt(-9, -5, 20), -5);
    assert.equal(clamp(50, 0, 100), 50);
  });
  it("rollDice is 1..sides and injectable", () => {
    assert.equal(rollDice(20, () => 0), 1);
    assert.equal(rollDice(20, () => 0.999), 20);
    assert.deepEqual(rollDiceMany(3, 20, () => 0.5), [11, 11, 11]);
  });
});

describe("DC bands and outcomes", () => {
  it("canonical bands are non-overlapping", () => {
    assert.equal(dcBand(5).label, "Easy");
    assert.equal(dcBand(6).label, "Mod");
    assert.equal(dcBand(15).label, "Hard");
    assert.equal(dcBand(16).label, "Impossible");
  });
  it("outcome tiers", () => {
    assert.equal(diceOutcome(20, 20).tier, "Crit Success");
    assert.equal(diceOutcome(12, 10).tier, "Success");
    assert.equal(diceOutcome(9, 10).tier, "Failure"); // below DC, no Near Miss
    assert.equal(diceOutcome(5, 10).tier, "Failure");
    assert.equal(diceOutcome(1, 10).tier, "Crit Failure");
    assert.equal(diceOutcome(10, 3).tier, "Success"); // delta +7
    assert.equal(diceOutcome(10, 10).tier, "Success"); // equal to DC
    assert.equal(diceOutcome(19, 20).tier, "Failure"); // below DC despite high roll
  });
  it("clock and date advance forward only", () => {
    assert.equal(advanceClock("04:20 PM", 40), "05:00 PM");
    assert.equal(advanceClock("11:50 PM", 20), "12:10 AM");
    assert.equal(advanceClock("04:20 PM", -10), "04:20 PM"); // no backwards
    assert.equal(advanceClock("not a time", 10), "not a time");
    assert.equal(advanceDate("2026-01-01", 2), "2026-01-03");
    assert.equal(advanceDate("2026-12-31", 1), "2027-01-01");
    assert.equal(advanceDate("2026-01-01", -5), "2026-01-01"); // no backwards
    assert.equal(advanceDate("Day 1 - Monday, September 14, 2024", 1), "Day 2 - Sunday, September 15, 2024");
    assert.equal(advanceDate("September 14, 2024", 1), "September 15, 2024");
  });
  it("date parsing and name detection", () => {
    assert.deepEqual(parseDateParts("Day 1 - Monday, September 14, 2024"), { month: 8, day: 14, year: 2024 });
    assert.equal(parseDateParts("not a date"), null);
    assert.equal(isDateValue("2026-01-01"), true);
    assert.equal(isDateValue("September 14, 2024"), true);
    assert.equal(isDateValue("14/09/2024"), false);
    assert.equal(isClock({ name: "Time", config: {} }), true);
    assert.equal(isDate({ name: "Date", config: {} }), true);
    assert.equal(isClock({ name: "Weather", config: {} }), false);
  });
  it("clamp tolerates undefined bounds", () => {
    assert.equal(clamp(10, undefined, 20), 10);
    assert.equal(clamp(30, undefined, 20), 20);
    assert.equal(clamp(10, 5, undefined), 10);
    assert.equal(clampInt(10, undefined, undefined), 10);
  });
  it("scoreModifier tiers", () => {
    const tiers = [{ min: 15, mod: 4 }, { min: 8, mod: 2 }, { min: 4, mod: 1 },
                   { max: -5, mod: -3 }, { max: -3, mod: -2 }];
    assert.equal(scoreModifier(15, tiers), 4);
    assert.equal(scoreModifier(8, tiers), 2);
    assert.equal(scoreModifier(-3, tiers), -2);
    assert.equal(scoreModifier(0, tiers), 0);
  });
});

describe("periodic and conversion-only", () => {
  it("periodic only on ct % every == 0", () => {
    const rule = { every: 3, threshold: 3, field: "grudge", target: "bond", delta: -1, reset: 0, decay: true };
    assert.deepEqual(applyPeriodic({ bond: 5, grudge: 3 }, rule, 4), { bond: 5, grudge: 3 });
    const r = applyPeriodic({ bond: 5, grudge: 3 }, rule, 3, { bond: { min: -5, max: 20 } });
    assert.equal(r.bond, 4); assert.equal(r.grudge, 0);
    assert.equal(applyPeriodic({ bond: 5, grudge: 1 }, rule, 6).grudge, 0);
  });
  it("sparks-style conversion on ct % 5", () => {
    const rule = { every: 5, threshold: 3, field: "sparks", target: "bond", delta: 1, reset: 0 };
    const r = applyPeriodic({ bond: 5, sparks: 3 }, rule, 5, { bond: { min: -5, max: 20 } });
    assert.equal(r.bond, 6); assert.equal(r.sparks, 0);
  });
  it("conversion-only blocks direct increases", () => {
    const rules = { bond: { min: -5, max: 20, onlyVia: "sparks" } };
    assert.equal(applyDelta({ bond: 5 }, "bond", 1, "direct", rules).bond, 5);
    assert.equal(applyDelta({ bond: 5 }, "bond", 1, "sparks", rules).bond, 6);
    assert.equal(applyDelta({ bond: 5 }, "bond", -2, "direct", rules).bond, 3);
  });
});

describe("aging, caps, tables", () => {
  it("aging deletes unlocked >= 10, locks frozen", () => {
    const out = ageBullets([{ age: 9 }, { age: 5, locked: true }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].age, 5);
  });
  it("capList keeps last max", () => {
    assert.deepEqual(capList([1, 2, 3, 4], 2), [3, 4]);
  });
  it("table selection", () => {
    const tables = { duo: "D", standard: "S" };
    assert.equal(selectTable(2, 1, tables), "D");
    assert.equal(selectTable(3, 0, tables), "D");
    assert.equal(selectTable(3, 1, tables), "S");
  });
  it("eventFromTable ranges", () => {
    const t = [{ min: 1, max: 2, event: "CALM" }, { min: 3, max: 4, event: "ENTER" }];
    assert.equal(eventFromTable(t, 3), "ENTER");
    assert.equal(eventFromTable(t, 20), "CALM");
  });
});
