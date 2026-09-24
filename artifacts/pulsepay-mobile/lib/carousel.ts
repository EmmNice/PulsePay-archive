export function pageIndexFromOffset(
  offsetX: number,
  pageWidth: number,
  pageCount: number,
): number {
  if (pageCount <= 0) return 0;
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return 0;
  if (!Number.isFinite(offsetX)) return 0;

  return clampPageIndex(Math.round(offsetX / pageWidth), pageCount);
}

export function clampPageIndex(index: number, pageCount: number): number {
  if (pageCount <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  const whole = index | 0;
  if (whole < 0) return 0;
  if (whole > pageCount - 1) return pageCount - 1;
  return whole;
}

export function pageOffset(index: number, pageWidth: number, pageCount: number): number {
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return 0;
  return clampPageIndex(index, pageCount) * pageWidth;
}

export function pageDotLabel(index: number, pageCount: number): string {
  return `Card ${clampPageIndex(index, pageCount) + 1} of ${Math.max(pageCount, 1)}`;
}
