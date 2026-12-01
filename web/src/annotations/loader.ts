import { AnnotatedPdf, AnnotationsUnavailableError } from "./pdfAnnotations";

/**
 * Production `loadAnnotations`: fetches the PDF once from the native scheme handler (same origin) and
 * parses its annotations. A PDF pdf-lib cannot take (encrypted, malformed) still opens for reading and
 * Excalidraw markup; only Annotate mode is turned off, with the reason.
 */
export async function loadAnnotatedPdf(pdfURL: string): Promise<{ bytes: Uint8Array; annotated: AnnotatedPdf | null; reason: string | null }> {
  const response = await fetch(pdfURL);
  if (!response.ok) throw new Error(`could not load the PDF (HTTP ${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  try {
    return { bytes, annotated: await AnnotatedPdf.load(bytes), reason: null };
  } catch (error) {
    const reason = error instanceof AnnotationsUnavailableError ? error.message : `Annotations are unavailable: ${(error as Error).message}`;
    return { bytes, annotated: null, reason };
  }
}
