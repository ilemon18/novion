import Table from "@tiptap/extension-table";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";

/**
 * Cell background colour and table width.
 *
 * Colours come from the fixed `HIGHLIGHT_COLORS` palette, so a note written
 * months ago still looks like the same note. Only a hex value is ever written
 * to the document: an HTML paste cannot smuggle arbitrary CSS in through
 * `style`.
 */

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export function cellBackgroundStyle(color: unknown): Record<string, string> {
  if (typeof color !== "string" || !HEX.test(color)) return {};
  // the palette is pastel, so the cell needs its own dark ink in both themes
  return { style: `background-color: ${color}; color: #2f2f2c;` };
}

function backgroundAttribute() {
  return {
    backgroundColor: {
      default: null as string | null,
      parseHTML: (element: HTMLElement) => {
        const value = element.style.backgroundColor;
        return HEX.test(value) ? value : null;
      },
      renderHTML: (attributes: Record<string, unknown>) =>
        cellBackgroundStyle(attributes.backgroundColor),
    },
  };
}

export const ColoredTableCell = TableCell.extend({
  addAttributes() {
    return { ...this.parent?.(), ...backgroundAttribute() };
  },
});

export const ColoredTableHeader = TableHeader.extend({
  addAttributes() {
    return { ...this.parent?.(), ...backgroundAttribute() };
  },
});

/** Tables are full width by default; `fitContent` opts a small one out. */
export const FitTable = Table.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      fitContent: {
        default: false,
        parseHTML: (element: HTMLElement) => element.classList.contains("table-fit"),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.fitContent ? { class: "table-fit" } : {},
      },
    };
  },
});
