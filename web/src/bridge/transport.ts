import {
  BRIDGE_TOKEN_KEY,
  captureBridgeCapabilities,
  type BridgeCapabilities,
  type CapabilityWindow,
  WEBKIT_HANDLER_NAME,
} from "./capability";
import { decodeNativeMessage, type NativeToWebMessage, type WebToNativeMessage } from "./protocol";

export { WEBKIT_HANDLER_NAME } from "./capability";

/**
 * Injectable transport. Production uses WebKitTransport; tests and the standalone browser build use the
 * in-memory pair, so the web core runs headless with no WKWebView.
 */
export interface BridgeTransport {
  send(message: WebToNativeMessage): void;
  /** Registers a handler for decoded native messages. Returns an unsubscribe function. */
  onMessage(handler: (message: NativeToWebMessage) => void): () => void;
}

interface WebKitWindow extends CapabilityWindow {
  /** Native calls this via callAsyncJavaScript with a JSON string argument. */
  __pdfMarkupReceive?: (json: string) => void;
}

/**
 * Transport for the WKWebView shell: postMessage out (carrying the bridge capability token), and
 * window.__pdfMarkupReceive in (defined read-only, so later script cannot swap it to read native messages).
 */
export class WebKitTransport implements BridgeTransport {
  private readonly handlers = new Set<(m: NativeToWebMessage) => void>();
  private readonly post: (body: string) => void;

  constructor(
    private readonly win: WebKitWindow,
    private readonly onDecodeError: (error: unknown) => void = () => undefined,
    private readonly capabilities: BridgeCapabilities = captureBridgeCapabilities(win),
  ) {
    if (!capabilities.post) throw new Error("WebKit message handler is not installed");
    this.post = capabilities.post;
    const receive = (json: string) => {
      let message: NativeToWebMessage;
      try {
        message = decodeNativeMessage(json);
      } catch (error) {
        this.onDecodeError(error);
        return;
      }
      for (const fn of this.handlers) fn(message);
    };
    Object.defineProperty(win, "__pdfMarkupReceive", { value: receive, writable: false, configurable: false, enumerable: false });
  }

  static isAvailable(win: WebKitWindow): boolean {
    return Boolean(win.webkit?.messageHandlers?.[WEBKIT_HANDLER_NAME]);
  }

  send(message: WebToNativeMessage): void {
    this.post(this.capabilities.stringify({ ...message, [BRIDGE_TOKEN_KEY]: this.capabilities.token }));
  }

  onMessage(handler: (message: NativeToWebMessage) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}

/** In-memory transport: `web` is handed to the web core, `native` is driven by the test (or the dev page). */
export interface MemoryTransportPair {
  web: BridgeTransport;
  native: {
    sent: WebToNativeMessage[];
    deliver(message: NativeToWebMessage): void;
    onSend(handler: (message: WebToNativeMessage) => void): () => void;
  };
}

export function createMemoryTransportPair(): MemoryTransportPair {
  const webHandlers = new Set<(m: NativeToWebMessage) => void>();
  const nativeHandlers = new Set<(m: WebToNativeMessage) => void>();
  const sent: WebToNativeMessage[] = [];
  return {
    web: {
      send(message) {
        // Round-trip through JSON so tests see exactly what Swift would receive.
        const copy = JSON.parse(JSON.stringify(message)) as WebToNativeMessage;
        sent.push(copy);
        for (const fn of nativeHandlers) fn(copy);
      },
      onMessage(handler) {
        webHandlers.add(handler);
        return () => webHandlers.delete(handler);
      },
    },
    native: {
      sent,
      deliver(message) {
        const decoded = decodeNativeMessage(JSON.stringify(message));
        for (const fn of webHandlers) fn(decoded);
      },
      onSend(handler) {
        nativeHandlers.add(handler);
        return () => nativeHandlers.delete(handler);
      },
    },
  };
}
