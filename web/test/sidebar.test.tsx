import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { PDFDocument } from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quadFromRect } from "../src/annotations/model";
import { AnnotatedPdf } from "../src/annotations/pdfAnnotations";
import { createMemoryTransportPair } from "../src/bridge/transport";
import { Sidebar, type SidebarTab } from "../src/components/Sidebar";
import { DocumentController } from "../src/controller/documentController";
import { FakeScheduler, fakePdfSource } from "./fixtures/fakes";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  const doc = await PDFDocument.create();
  doc.addPage();
  doc.addPage();
  const bytes = await doc.save();
  const pair = createMemoryTransportPair();
  const source = fakePdfSource([{ width: 612, height: 792 }, { width: 612, height: 792 }]);
  const controller = new DocumentController({
    transport: pair.web,
    openPdf: async () => source,
    rasterize: async () => null,
    scheduler: new FakeScheduler(),
    loadAnnotations: async () => ({ bytes, annotated: await AnnotatedPdf.load(bytes), reason: null }),
  });
  controller.start();
  pair.native.deliver({ type: "openDocument", pdfURL: "x", fileName: "a.pdf", sha256: "s", sidecarJSON: null, platform: "macos", storageMode: "sibling" });
  await tick();
  return { controller, source };
}

afterEach(cleanup);

describe("Sidebar (Update004)", () => {
  it("adds, renames and navigates bookmarks, and lists annotations and markup", async () => {
    const { controller, source } = await boot();
    const onNavigate = vi.fn();
    const view = (tab: SidebarTab) => (
      <Sidebar tab={tab} onTab={() => undefined} state={controller.getState()} controller={controller} source={source} currentPage={2} onNavigate={onNavigate} renameRequest={null} />
    );
    const r = render(view("bookmarks"));
    expect(r.getByText(/No bookmarks yet/)).toBeTruthy();
    act(() => fireEvent.click(r.getByText("+ Bookmark page 2")));
    r.rerender(view("bookmarks"));
    const field = r.getByLabelText("Bookmark title") as HTMLInputElement;
    expect(field.value).toBe("Page 2");
    act(() => {
      fireEvent.change(field, { target: { value: "Key slide" } });
      fireEvent.keyDown(field, { key: "Enter" });
    });
    r.rerender(view("bookmarks"));
    fireEvent.click(r.getByText("Key slide"));
    expect(onNavigate).toHaveBeenCalledWith(2);

    r.rerender(view("outline"));
    expect(r.getByText("Key slide")).toBeTruthy();

    controller.addTextMarkup(1, "underline", [quadFromRect({ x: 10, y: 50, width: 40, height: 10 })]);
    r.rerender(view("annotations"));
    expect(r.getByText("Underline")).toBeTruthy();
    fireEvent.click(r.getByText("Underline"));
    expect(onNavigate).toHaveBeenLastCalledWith(1, 50);

    r.rerender(view("markup"));
    expect(r.getByText(/No Excalidraw markup yet/)).toBeTruthy();
  });
});
