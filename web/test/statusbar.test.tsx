import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { appVersion, StatusBar } from "../src/components/StatusBar";
import { isAppMenuKey } from "../src/components/appKeys";

const key = (k: string, code: string, mods: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}) => ({
  key: k,
  code,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  ...mods,
});

describe("status bar (Update007)", () => {
  afterEach(() => {
    cleanup();
    delete (window as { __PDFMARKUP_VERSION__?: string }).__PDFMARKUP_VERSION__;
  });

  it("reads only a numeric version injected by the app", () => {
    expect(appVersion({ __PDFMARKUP_VERSION__: "1.0.17" })).toBe("1.0.17");
    expect(appVersion({ __PDFMARKUP_VERSION__: "<b>x</b>" })).toBe("");
    expect(appVersion({})).toBe("");
    expect(appVersion(undefined)).toBe("");
  });

  it("shows the page, the mode and the version at the right end", () => {
    (window as { __PDFMARKUP_VERSION__?: string }).__PDFMARKUP_VERSION__ = "1.0.17";
    render(<StatusBar page={3} pageCount={12} mode="annotate" readOnly={false} />);
    expect(screen.getByText("Page 3 of 12")).toBeTruthy();
    expect(screen.getByText("Annotate")).toBeTruthy();
    const version = screen.getByText("v1.0.17");
    expect(version.className).toBe("statusbar-version");
    expect(version.parentElement!.lastElementChild).toBe(version);
  });

  it("leaves the version out when the app did not provide one (browser harness)", () => {
    render(<StatusBar page={1} pageCount={1} mode="markup" readOnly />);
    expect(screen.getByText("Markup · read-only")).toBeTruthy();
    expect(document.querySelector(".statusbar-version")).toBeNull();
  });
});

describe("app menu keys pass through the page (Update007)", () => {
  it("lets ⌘O, ⌘W, ⌥⌘S and ⌃Tab reach the menu", () => {
    expect(isAppMenuKey(key("o", "KeyO", { metaKey: true }))).toBe(true);
    expect(isAppMenuKey(key("W", "KeyW", { metaKey: true }))).toBe(true);
    expect(isAppMenuKey(key("ß", "KeyS", { metaKey: true, altKey: true }))).toBe(true);
    expect(isAppMenuKey(key("Tab", "Tab", { ctrlKey: true }))).toBe(true);
  });

  it("leaves Excalidraw's own shortcuts alone", () => {
    expect(isAppMenuKey(key("s", "KeyS", { metaKey: true }))).toBe(false);
    expect(isAppMenuKey(key("z", "KeyZ", { metaKey: true }))).toBe(false);
    expect(isAppMenuKey(key("o", "KeyO"))).toBe(false);
    expect(isAppMenuKey(key("Tab", "Tab"))).toBe(false);
  });
});
