import { describe, expect, it } from "vitest";
import { navKey, pageForInput, printedLabel, textColumn } from "../src/components/pageNav";
import { ZoomController } from "../src/geometry/zoom";

const key = (k: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {}) => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe("Update009: printed page numbers", () => {
  const labels = ["i", "ii", "iii", "1", "2", "3"];
  it("shows a printed number only when it differs from the real page", () => {
    expect(printedLabel(labels, 2)).toBe("ii");
    expect(printedLabel(labels, 5)).toBe("2");
    expect(printedLabel(["1", "2"], 2)).toBeNull();
    expect(printedLabel(null, 1)).toBeNull();
    expect(printedLabel(["", " "], 1)).toBeNull();
  });
  it("the page box takes a real page number or a printed label", () => {
    expect(pageForInput("4", labels, 6)).toBe(4);
    expect(pageForInput(" III ", labels, 6)).toBe(3);
    expect(pageForInput("xiv", labels, 6)).toBeNull();
    expect(pageForInput("iv", null, 6)).toBeNull();
    expect(pageForInput("", labels, 6)).toBeNull();
  });
});

describe("Update009: Fit Text and Fit Page", () => {
  it("the text column spans the leftmost to the rightmost non-blank run", () => {
    const runs = [
      { str: "Body text", rect: { x: 72, y: 100, width: 400, height: 12 } },
      { str: "   ", rect: { x: 5, y: 120, width: 600, height: 12 } },
      { str: "wide", rect: { x: 90, y: 140, width: 450, height: 12 } },
    ];
    expect(textColumn(runs, 612)).toEqual({ left: 72, right: 540 });
    expect(textColumn([], 612)).toBeNull();
    expect(textColumn([{ str: "x", rect: { x: -10, y: 0, width: 700, height: 10 } }], 612)).toEqual({ left: 0, right: 612 });
  });
  it("Fit Page fits the page height, or the width when that is tighter", () => {
    const z = new ZoomController(1);
    // 612×792 page in a 1000×800 viewport: the height decides (800 / (792 + 24)).
    expect(z.fitPageScale(1000, 800, 612, 792, 12)).toBeCloseTo(800 / 816, 6);
    // A wide 960×540 slide in a 600×800 viewport: the width decides.
    expect(z.fitPageScale(600, 800, 960, 540, 12)).toBeCloseTo((600 - 32) / 960, 6);
  });
  it("Fit Text fills the viewport width with the text column", () => {
    const z = new ZoomController(1);
    expect(z.fitTextScale(1000, 468)).toBeCloseTo(968 / 468, 6);
    expect(z.fitTextScale(1000, 0)).toBe(1);
  });
});

describe("Update009: navigation keys", () => {
  it("Home / ⌘↑ go to the top, End / ⌘↓ to the end, ⌥↑ / ⌥↓ one page", () => {
    expect(navKey(key("Home"))).toBe("top");
    expect(navKey(key("ArrowUp", { metaKey: true }))).toBe("top");
    expect(navKey(key("End"))).toBe("end");
    expect(navKey(key("ArrowDown", { metaKey: true }))).toBe("end");
    expect(navKey(key("ArrowUp", { altKey: true }))).toBe("previousPage");
    expect(navKey(key("ArrowDown", { altKey: true }))).toBe("nextPage");
  });
  it("leaves other keys alone", () => {
    expect(navKey(key("ArrowUp"))).toBeNull();
    expect(navKey(key("ArrowDown", { metaKey: true, shiftKey: true }))).toBeNull();
    expect(navKey(key("Home", { shiftKey: true }))).toBeNull();
    expect(navKey(key("ArrowUp", { metaKey: true, altKey: true }))).toBeNull();
    expect(navKey(key("End", { ctrlKey: true }))).toBeNull();
  });
});
