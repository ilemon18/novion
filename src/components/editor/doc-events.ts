/**
 * Tiny in-process event bus for document writes.
 *
 * Embedded-note blocks need to know when the note they mirror was written, and
 * the open editor needs to replace its local copy after an in-app agent tool
 * writes the same document. Keeping this local avoids re-rendering every tree
 * consumer on each autosave.
 */
type Listener = (docId: string) => void;

const savedListeners = new Set<Listener>();
const changedListeners = new Set<Listener>();

export function onDocSaved(listener: Listener): () => void {
  savedListeners.add(listener);
  return () => {
    savedListeners.delete(listener);
  };
}

export function emitDocSaved(docId: string): void {
  for (const listener of savedListeners) listener(docId);
}

export function onDocChanged(listener: Listener): () => void {
  changedListeners.add(listener);
  return () => {
    changedListeners.delete(listener);
  };
}

export function emitDocChanged(docId: string): void {
  for (const listener of changedListeners) listener(docId);
}
