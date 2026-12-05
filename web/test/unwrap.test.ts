import { describe, expect, it } from "vitest";
import { unwrapText } from "../src/components/unwrapCopy";

describe("unwrapText (Update008)", () => {
  it("joins the lines of a paragraph with single spaces", () => {
    expect(unwrapText("The quick brown\nfox jumps over\n  the lazy dog.")).toBe("The quick brown fox jumps over the lazy dog.");
  });

  it("keeps paragraph breaks as one blank line", () => {
    expect(unwrapText("First line\nof one.\n\n\nSecond\nparagraph.")).toBe("First line of one.\n\nSecond paragraph.");
  });

  it("joins a word split by a hyphen before a lowercase letter", () => {
    expect(unwrapText("a linear regres-\nsion model")).toBe("a linear regression model");
  });

  it("keeps the hyphen before a capital or a digit", () => {
    expect(unwrapText("the Fisher-\nYates shuffle")).toBe("the Fisher-Yates shuffle");
    expect(unwrapText("COVID-\n19 cases")).toBe("COVID-19 cases");
  });

  it("drops soft hyphens and joins after a dash without a space", () => {
    expect(unwrapText("hyphen­ation and\nmore")).toBe("hyphenation and more");
    expect(unwrapText("exam­\nple")).toBe("example");
    expect(unwrapText("one thing—\nanother")).toBe("one thing—another");
  });

  it("collapses runs of spaces, handles CRLF, and drops empty paragraphs", () => {
    expect(unwrapText("  a   b \r\n c\r\n\r\n\n  \n")).toBe("a b c");
    expect(unwrapText("")).toBe("");
  });

  it("does not treat a spaced hyphen as a split word", () => {
    expect(unwrapText("pages 3 -\n5")).toBe("pages 3 - 5");
  });
});
