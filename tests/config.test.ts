import { describe, expect, it } from "vitest";
import {
  AY_CLOCK,
  PERIOD_MAX,
  PERIOD_MIN,
  VOLUME_TABLE,
  clampPeriod,
  midiToHz,
  tonePeriod,
} from "../src/engine/config";

describe("AY-3-8910 pitch constants", () => {
  it("uses period 254 for A4", () => {
    expect(tonePeriod(69, AY_CLOCK)).toBe(254);
    expect(midiToHz(69)).toBeCloseTo(440, 6);
  });

  it("uses period 428 for C4", () => {
    expect(tonePeriod(60, AY_CLOCK)).toBe(428);
  });

  it("moves out-of-range pitches by octaves", () => {
    const low = clampPeriod(0, AY_CLOCK);
    expect(low.period).toBeGreaterThanOrEqual(PERIOD_MIN);
    expect(low.period).toBeLessThanOrEqual(PERIOD_MAX);
    expect(low.pitch).toBeGreaterThan(0);
    expect(low.octaveShift).toBeGreaterThan(0);

    const high = clampPeriod(127, AY_CLOCK);
    expect(high.period).toBeGreaterThanOrEqual(PERIOD_MIN);
    expect(high.period).toBeLessThanOrEqual(PERIOD_MAX);
    expect(high.pitch).toBeLessThanOrEqual(127);
  });

  it("keeps the logarithmic volume table monotonic", () => {
    expect(VOLUME_TABLE[0]).toBe(0);
    expect(VOLUME_TABLE[15]).toBe(1);
    for (let i = 1; i < VOLUME_TABLE.length; i += 1) {
      expect(VOLUME_TABLE[i]).toBeGreaterThan(VOLUME_TABLE[i - 1]);
    }
  });
});