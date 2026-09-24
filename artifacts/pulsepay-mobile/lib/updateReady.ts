type UpdateReadyListener = () => void;

const listeners = new Set<UpdateReadyListener>();
let updateReady = false;

export function isUpdateReady(): boolean {
  return updateReady;
}

export function onUpdateReady(listener: UpdateReadyListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyUpdateReady(): void {
  if (updateReady) return;
  updateReady = true;
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
    }
  });
}

export function __resetUpdateReadyForTests(): void {
  updateReady = false;
  listeners.clear();
}
