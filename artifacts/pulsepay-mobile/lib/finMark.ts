export const DETAIL_MIN_SIZE = 28;

export const FIN_MARK_GEOMETRY = {
  containerFill: { x: 1.6, y: 1.6, size: 20.8, rx: 6.2 },
  containerLine: { x: 2.7, y: 2.7, size: 18.6, rx: 5.6, strokeWidth: 1.9 },
  stem: 'M6.9 6.0h2.7v12.0H6.9z',
  armTop: 'M9.6 6.0h6.8l-2.5 2.8H9.6z',
  armMid: 'M9.6 10.8h4.6l-2.4 2.7H9.6z',
  bars: [
    { x: 15.0, y: 14.4, width: 2.1, height: 3.7, rx: 0.6 },
    { x: 17.9, y: 11.9, width: 2.1, height: 6.2, rx: 0.6 },
  ],
} as const;
