let epoch = 0;
let principal: string | null = null;

export function authEpoch(): number {
  return epoch;
}

export function beginAuthTransition(nextPrincipal: string | null = null): number {
  epoch += 1;
  principal = nextPrincipal;
  return epoch;
}

export function commitAuthPrincipal(startedEpoch: number, userId: string | null): boolean {
  if (startedEpoch !== epoch) return false;
  principal = userId;
  return true;
}

export function authCommitIsCurrent(startedEpoch: number, userId?: string | null): boolean {
  if (startedEpoch !== epoch) return false;
  return userId === undefined || principal === null || principal === userId;
}

export function currentAuthPrincipal(): string | null {
  return principal;
}
