/**
 * Bridge capability (defense in depth; see `BridgeCapability` in Swift). The native side injects a per-load
 * random token at document start. `captureBridgeCapabilities` runs first thing in boot.ts — before any
 * other module, bundled dependency or PDF content can run — and:
 *   - reads the token and deletes it from `window`, so later script cannot read it;
 *   - keeps private references to `postMessage` and `JSON.stringify`, so later script cannot patch them to
 *     intercept a message (and the token inside it).
 * Every web → native message carries the token; native drops any message without it.
 */

export const WEBKIT_HANDLER_NAME = "pdfMarkupBridge";
export const BRIDGE_TOKEN_PROPERTY = "__pdfMarkupBridgeToken";
export const BRIDGE_TOKEN_KEY = "bridgeToken";

export interface WebKitMessageHandler {
  postMessage(body: unknown): void;
}

export interface CapabilityWindow {
  webkit?: { messageHandlers?: Record<string, WebKitMessageHandler | undefined> };
  [BRIDGE_TOKEN_PROPERTY]?: unknown;
}

export interface BridgeCapabilities {
  /** Null when the native side did not inject one (native will then reject every message, loudly). */
  readonly token: string | null;
  /** `postMessage` bound to the native handler at capture time, or null outside the WKWebView. */
  readonly post: ((body: string) => void) | null;
  readonly stringify: (value: unknown) => string;
}

const captured = new WeakMap<object, BridgeCapabilities>();

export function captureBridgeCapabilities(win: CapabilityWindow): BridgeCapabilities {
  const existing = captured.get(win);
  if (existing) return existing;
  const raw = win[BRIDGE_TOKEN_PROPERTY];
  const token = typeof raw === "string" && raw.length > 0 ? raw : null;
  try {
    delete win[BRIDGE_TOKEN_PROPERTY];
  } catch {
    // Non-configurable (should not happen): the token stays readable, which only weakens this layer.
  }
  const handler = win.webkit?.messageHandlers?.[WEBKIT_HANDLER_NAME];
  const postMessage = handler?.postMessage;
  const post = handler && typeof postMessage === "function" ? (body: string) => Reflect.apply(postMessage, handler, [body]) : null;
  const stringify = JSON.stringify.bind(JSON) as (value: unknown) => string;
  const caps: BridgeCapabilities = Object.freeze({ token, post, stringify });
  captured.set(win, caps);
  return caps;
}
