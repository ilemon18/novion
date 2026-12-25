export const schemes = ["Paper", "Linen", "Sage", "Slate"] as const;
export type Scheme = typeof schemes[number];

export function readScheme(value: string | null): Scheme {
  return schemes.find(name => name === value) ?? "Paper";
}
