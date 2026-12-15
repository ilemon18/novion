/**
 * Classifies the active workspace root by where its bytes live.
 *
 * The backend is the source of truth (`StorageState.storage`), but the sidebar
 * footer only has the root string and renders before that probe finishes. The
 * iCloud root has a fixed, distinctive suffix, so the path is enough there.
 * A remote session is decided separately by `useRemote`: its root belongs to
 * the host and must not be mistaken for a local iCloud folder.
 */
export type WorkspaceLocation = "local" | "icloud";

const ICLOUD_MARKER = "/library/mobile documents/com~apple~clouddocs/";

export function storageLocationOf(root: string): WorkspaceLocation {
  const normalized = root.replace(/\\/g, "/").toLowerCase();
  return normalized.includes(ICLOUD_MARKER) ? "icloud" : "local";
}
