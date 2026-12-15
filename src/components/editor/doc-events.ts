/**
 * Tiny in-process event bus for document saves.
 *
 * Embedded-note blocks need to know when the note they mirror was written, but
 * routing that through the workspace store would re-render every consumer on
 * each autosave. A module-level set keeps the subscription local to the blocks
 * that actually care.
 */
type Listener = (docId: string) => void;

const listeners = new Set<Listener>();

export function onDocSaved(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitDocSaved(docId: string): void {
  for (const listener of listeners) listener(docId);
}
