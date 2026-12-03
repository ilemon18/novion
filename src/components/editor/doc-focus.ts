export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Clamp a page point to 1px inside the editable surface.
 *
 * Clicks in the page gutters or past the last block land outside the
 * contenteditable DOM, where ProseMirror's `posAtCoords` returns null. Clamping
 * the point into the editor rect makes it resolve to the nearest line instead.
 */
export function caretPointInRect(
  clientX: number,
  clientY: number,
  rect: RectLike,
): { left: number; top: number } {
  const maxLeft = Math.max(rect.left, rect.right - 1);
  const maxTop = Math.max(rect.top, rect.bottom - 1);
  return {
    left: Math.min(Math.max(clientX, rect.left + 1), maxLeft),
    top: Math.min(Math.max(clientY, rect.top + 1), maxTop),
  };
}
