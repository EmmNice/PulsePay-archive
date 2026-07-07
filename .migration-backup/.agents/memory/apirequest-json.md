---
name: apiRequest JSON pattern
description: apiRequest returns a Response object; callers must parse JSON explicitly.
---

# apiRequest JSON Pattern

**Rule:** `apiRequest(method, url, data)` in `@/lib/queryClient` returns `Promise<Response>`, NOT parsed JSON. Any mutation that needs response data must call `.json()` on the result.

**Why:** The function is a thin wrapper around `fetch` that only calls `throwIfResNotOk` for error handling. It intentionally returns the raw Response to allow callers to choose how to handle the body (json, text, blob, etc.).

**How to apply:**
```ts
// CORRECT
const mutation = useMutation({
  mutationFn: async (data) => {
    const res = await apiRequest("POST", "/api/endpoint", data);
    return res.json();  // <-- required
  },
  onSuccess: (data) => { /* data is now parsed JSON */ }
});

// WRONG — data will be a Response object
const mutation = useMutation({
  mutationFn: (data) => apiRequest("POST", "/api/endpoint", data),
  onSuccess: (data) => { console.log(data.someField); }  // undefined!
});
```

Mutations where `onSuccess` ignores the return value are fine without `.json()`.
