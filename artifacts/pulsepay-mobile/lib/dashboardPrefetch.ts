import type { QueryClient } from '@tanstack/react-query';

import { api } from './api';
import { PREFETCH_SPECS } from './dashboardQueries';

export async function prefetchDashboard(queryClient: QueryClient): Promise<void> {
  await Promise.all(
    PREFETCH_SPECS.map((spec) =>
      queryClient
        .prefetchQuery({
          queryKey: [...spec.key],
          queryFn: () => api.get(spec.path),
          staleTime: spec.staleTime,
          retry: false,
        })
        .catch(() => {}),
    ),
  );
}
