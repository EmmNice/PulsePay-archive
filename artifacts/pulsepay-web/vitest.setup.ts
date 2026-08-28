/**
 * Minimal Web Storage stub.
 *
 * The lock policy persists its preference and its background timestamp through
 * localStorage/sessionStorage, and the distinction between the two matters to its
 * behaviour (the lock flag is per-tab, the timestamp deliberately is not). Two
 * independent stores are therefore required, not one shared map.
 */
class MemoryStorage implements Storage {
  private store = new Map<string, string>();
  get length(): number { return this.store.size; }
  clear(): void { this.store.clear(); }
  getItem(key: string): string | null { return this.store.has(key) ? this.store.get(key)! : null; }
  key(index: number): string | null { return Array.from(this.store.keys())[index] ?? null; }
  removeItem(key: string): void { this.store.delete(key); }
  setItem(key: string, value: string): void { this.store.set(key, String(value)); }
}

Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), writable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), writable: true });
