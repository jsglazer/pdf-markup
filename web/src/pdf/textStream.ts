import type { PDFPageProxy } from "pdfjs-dist";

export type TextItems = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>["items"];

/**
 * The page's text items, read from PDF.js's text stream with a reader. Not `page.getTextContent()`: that
 * reads the stream with `for await`, which needs ReadableStream async iteration, and WebKit (the app's
 * WKWebView) does not have it, so every call failed there and find (Update006) found nothing. The text
 * layer reads the same stream with getReader(), which WebKit has.
 */
export async function readTextItems(page: Pick<PDFPageProxy, "streamTextContent">): Promise<TextItems> {
  const reader = page.streamTextContent().getReader();
  const items: TextItems = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value?.items) items.push(...(value.items as TextItems));
    }
  } finally {
    reader.releaseLock();
  }
  return items;
}
