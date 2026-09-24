import React from 'react';
import Svg, { Path } from 'react-native-svg';

export interface AssistMarkProps {
  size?: number;
  color: string;
  strokeWidth?: number;
}

export function AssistMark({ size = 24, color, strokeWidth = 1.75 }: AssistMarkProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      {}
      <Path
        d="M9.5 5.5H6.25A2.25 2.25 0 0 0 4 7.75v5.5a2.25 2.25 0 0 0 2.25 2.25H7.5v3l3.25-3"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {}
      <Path
        d="M14.5 18.5h3.25A2.25 2.25 0 0 0 20 16.25v-5.5a2.25 2.25 0 0 0-2.25-2.25H16.5v-3l-3.25 3"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {}
      <Path
        d="M8.75 12h1.75l1.25-2.25L13.75 14l1-2h1.75"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity={0.9}
      />
    </Svg>
  );
}
