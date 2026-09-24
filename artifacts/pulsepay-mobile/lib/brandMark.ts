export const PULSEPAY_MARK_PATHS = [
  {
    d: 'M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z',
    face: 'right',
  },
  {
    d: 'M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z',
    face: 'left',
  },
  {
    d: 'M12 47.2 L32 27.2 V43.8 L12 63.8 Z',
    face: 'left',
  },
] as const satisfies ReadonlyArray<{ d: string; face: 'left' | 'right' }>;

export const PULSEPAY_MARK_VIEWBOX = '0 0 64 64';

export function pulsePayMarkSvg({
  size,
  color,
}: {
  size: number;
  color: string;
}): string {
  const paths = PULSEPAY_MARK_PATHS.map(
    (p) => '<path d="' + p.d + '" fill="' + color + '" />',
  ).join('');

  return (
    '<svg width="' +
    size +
    '" height="' +
    size +
    '" viewBox="' +
    PULSEPAY_MARK_VIEWBOX +
    '" fill="none" aria-hidden="true" focusable="false">' +
    paths +
    '</svg>'
  );
}
