import { describe, expect, it } from "vitest";
import { BRIDGE_TOKEN_PROPERTY, captureBridgeCapabilities, WEBKIT_HANDLER_NAME } from "../src/bridge/capability";
import { WebKitTransport } from "../src/bridge/transport";

/** A fresh fake WKWebView window: the native handler records what it receives; the token is pre-injected. */
function fakeWindow(token: string | null = "a1b2c3") {
  const posted: unknown[] = [];
  const handler = { postMessage: (body: unknown) => void posted.push(body) };
  const win: Record<string, unknown> = { webkit: { messageHandlers: { [WEBKIT_HANDLER_NAME]: handler } } };
  if (token !== null) {
    Object.defineProperty(win, BRIDGE_TOKEN_PROPERTY, { value: token, configurable: true, enumerable: false, writable: false });
  }
  return { win, handler, posted };
}

describe("bridge capability token (audit 20261111: forged web → native messages)", () => {
  it("captures the token and removes it from window so later script cannot read it", () => {
    const { win } = fakeWindow("deadbeef");
    const caps = captureBridgeCapabilities(win);
    expect(caps.token).toBe("deadbeef");
    expect(BRIDGE_TOKEN_PROPERTY in win).toBe(false);
    // A second capture on the same window returns the first result, not a now-missing token.
    expect(captureBridgeCapabilities(win).token).toBe("deadbeef");
  });

  it("adds the token to every message the transport posts", () => {
    const { win, posted } = fakeWindow("cafe01");
    const transport = new WebKitTransport(win);
    transport.send({ type: "dirtyChanged", dirty: true });
    expect(JSON.parse(posted[0] as string)).toEqual({ type: "dirtyChanged", dirty: true, bridgeToken: "cafe01" });
  });

  it("is not fooled by postMessage or JSON.stringify being patched after capture", () => {
    const { win, handler, posted } = fakeWindow("feed42");
    const transport = new WebKitTransport(win);
    const stolen: unknown[] = [];
    const realStringify = JSON.stringify;
    handler.postMessage = (body: unknown) => void stolen.push(body);
    JSON.stringify = ((v: unknown) => {
      stolen.push(v);
      return realStringify(v);
    }) as typeof JSON.stringify;
    try {
      transport.send({ type: "dirtyChanged", dirty: false });
    } finally {
      JSON.stringify = realStringify;
    }
    expect(stolen).toEqual([]);
    expect(posted).toHaveLength(1);
  });

  it("defines the native → web entry point read-only", () => {
    const { win } = fakeWindow();
    new WebKitTransport(win);
    const original = win.__pdfMarkupReceive;
    expect(typeof original).toBe("function");
    expect(() => {
      "use strict";
      (win as { __pdfMarkupReceive?: unknown }).__pdfMarkupReceive = () => undefined;
    }).toThrow(TypeError);
    expect(win.__pdfMarkupReceive).toBe(original);
  });

  it("sends a null token when native injected none, so native rejects instead of trusting", () => {
    const { win, posted } = fakeWindow(null);
    new WebKitTransport(win).send({ type: "ready", protocolVersion: 1 });
    expect(JSON.parse(posted[0] as string).bridgeToken).toBeNull();
  });
});
