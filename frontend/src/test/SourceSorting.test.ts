import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useDocumentSelection } from "@/hooks/documents/useDocumentSelection";
import type { Document } from "@/stores/documentStore";

const documents: Document[] = [
  { id: 1, filename: "notes.txt", title: "Zulu notes", created_at: "2026-11-04T03:00:00Z", index: 1 },
  { id: 2, filename: "paper.PDF", title: "Alpha paper", created_at: "2026-11-04T01:00:00Z", index: 2 },
  { id: 3, filename: "references.bibtex", created_at: "2026-11-04T02:00:00Z", index: 3 },
  { id: 4, filename: "upgraded.txt", has_full_pdf: true, created_at: "2026-11-04T04:00:00Z", index: 4 },
  { id: 5, filename: "draft.docx", created_at: "2026-11-04T05:00:00Z", index: 5 },
  { id: 6, filename: "10.1234/example", has_full_pdf: false, created_at: "2026-11-04T06:00:00Z", index: 6 },
  { id: 7, filename: "outline.md", created_at: "2026-11-04T07:00:00Z", index: 7 },
  { id: 8, filename: "citations.ris", created_at: "2026-11-04T08:00:00Z", index: 8 },
  { id: 9, filename: "unrecognized", created_at: "2026-11-04T09:00:00Z", index: 9 },
];

describe("Source sorting", () => {
  it("groups ascending by the displayed type, including uppercase PDF and upgraded TXT sources", () => {
    const { result } = renderHook(() => useDocumentSelection(documents));
    act(() => result.current.setSortBy("type"));
    expect(result.current.sortedDocuments.map((doc) => doc.id)).toEqual([3, 5, 6, 7, 2, 4, 8, 1, 9]);
  });

  it("reverses type groups while preserving the original order within each group", () => {
    const { result } = renderHook(() => useDocumentSelection(documents));
    act(() => { result.current.setSortBy("type"); result.current.setSortDirection("desc"); });
    expect(result.current.sortedDocuments.map((doc) => doc.id)).toEqual([1, 9, 8, 2, 4, 7, 6, 5, 3]);
  });

  it("does not mutate source order, citation indices, or selection", () => {
    const snapshot = structuredClone(documents);
    const { result } = renderHook(() => useDocumentSelection(documents));
    act(() => result.current.toggleDocSelection(2));
    act(() => result.current.setSortBy("type"));
    expect(documents).toEqual(snapshot);
    expect(result.current.sortedDocuments.every((doc) => doc.index === doc.id)).toBe(true);
    expect(result.current.selectedDocList.map((doc) => doc.id)).toEqual([1, 3, 4, 5, 6, 7, 8, 9]);
    expect(result.current.selectedDocs[2]).toBe(false);
  });

  it("preserves date defaults and existing title/date sorting", () => {
    const { result } = renderHook(() => useDocumentSelection(documents));
    expect(result.current.sortBy).toBe("date");
    expect(result.current.sortDirection).toBe("asc");
    expect(result.current.sortedDocuments.map((doc) => doc.id)).toEqual([2, 3, 1, 4, 5, 6, 7, 8, 9]);
    act(() => result.current.setSortBy("title"));
    expect(result.current.sortedDocuments.at(-1)?.id).toBe(1);
    act(() => { result.current.setSortBy("date"); result.current.setSortDirection("desc"); });
    expect(result.current.sortedDocuments.map((doc) => doc.id)).toEqual([9, 8, 7, 6, 5, 4, 1, 3, 2]);
  });

  it("handles empty and single-source lists", () => {
    const { result, rerender } = renderHook(({ docs }) => useDocumentSelection(docs), { initialProps: { docs: [] as Document[] } });
    act(() => result.current.setSortBy("type"));
    expect(result.current.sortedDocuments).toEqual([]);
    rerender({ docs: [documents[0]] });
    expect(result.current.sortedDocuments).toEqual([documents[0]]);
  });
});
