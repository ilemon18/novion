/** Index into the rendered rows, including wraparound for keyboard navigation. */
export function moveSelection(index: number, step: 1 | -1, count: number) {
  return count ? (Math.min(index, count - 1) + step + count) % count : 0;
}
