export type Direction = "back" | "forward";
export interface Trail {
  back: string[];
  forward: string[];
  closed: string[];
}

export const emptyTrail: Trail = { back: [], forward: [], closed: [] };

export function visit(trail: Trail, from: string | null): Trail {
  return { ...trail, back: from ? [from, ...trail.back].slice(0, 80) : trail.back, forward: [] };
}

export function travel(trail: Trail, direction: Direction, current: string | null, valid: (id: string) => boolean) {
  const stack = trail[direction];
  const index = stack.findIndex(id => id !== current && valid(id));
  if (index < 0) return null;
  const skipped = stack.slice(0, index).reverse();
  const opposite = direction === "back" ? "forward" : "back";
  return {
    target: stack[index],
    trail: {
      ...trail,
      [direction]: stack.slice(index + 1),
      [opposite]: [...skipped, ...(current ? [current] : []), ...trail[opposite]].slice(0, 80),
    },
  };
}

export function closedAfter(closed: string[], before: string[], after: string[]) {
  const remaining = new Set(after);
  const removed = before.filter(id => !remaining.has(id)).reverse();
  return [...new Set([...removed, ...closed])].filter(id => !remaining.has(id)).slice(0, 24);
}
