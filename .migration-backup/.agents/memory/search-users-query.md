---
name: Search users query pattern
description: User search endpoint needs a custom queryFn because the default fetcher joins key segments with "/".
---

# Search Users Query Pattern

**Rule:** The `/api/users/search?q=...` endpoint requires a custom `queryFn` — do NOT rely on the default fetcher for search queries that need URL params.

**Why:** The default `getQueryFn` joins `queryKey` segments with `"/"`. So `queryKey: ["/api/users/search", "john"]` resolves to `/api/users/search/john` (wrong path), not `/api/users/search?q=john`.

**How to apply:**
```ts
useQuery({
  queryKey: ["/api/users/search", searchQuery],
  queryFn: async () => {
    if (!searchQuery || searchQuery.length < 2) return [];
    const res = await fetch(`/api/users/search?q=${encodeURIComponent(searchQuery)}`, { credentials: "include" });
    if (!res.ok) return [];
    return res.json();
  },
  enabled: searchQuery.length >= 2,
});
```

This pattern applies to any endpoint with query string parameters.
