import { describe, expect, it, vi } from "vitest";
vi.mock("../src/ingest", () => ({ sameSecret: async () => false }));
import { widgetData } from "../src/widget";

const day = (date: string, data: Record<string, number | null>) => ({ date, complete: true, data });

describe("widgetData", () => {
  it("ends on the newest day with a value and keeps gaps as null", () => {
    const r = widgetData([
      day("2026-01-01", { resting_hr: 50 }),
      day("2026-01-08", { resting_hr: 48, steps: 9 }),
      day("2026-01-10", { resting_hr: 47, sleep_h: 7.4 }),
      day("2026-01-11", { resting_hr: null, steps: 10 }),
    ]);
    expect(r.date).toBe("2026-01-10");
    expect(r.dates[0]).toBe("2026-01-04");
    expect(r.metrics.resting_hr).toEqual([null, null, null, null, 48, null, 47]);
    expect(r.metrics.sleep_h.at(-1)).toBe(7.4);
    expect(r.metrics).not.toHaveProperty("steps");
  });
  it("has no date when there is nothing to show", () => {
    expect(widgetData([day("2026-01-01", { steps: 5 })]).date).toBeNull();
  });
});
