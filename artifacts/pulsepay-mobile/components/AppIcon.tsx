import React from 'react';
import { Feather, MaterialCommunityIcons } from '@expo/vector-icons';

/**
 * The app's menu and tile icons: solid, filled glyphs (Material Community Icons), the way the
 * reference banking apps draw them, instead of thin outlines that read as placeholders.
 *
 * Screens keep naming icons with the Feather names they already use; this maps each to its
 * filled equivalent. A name with no mapping falls back to the Feather outline.
 */
const FILLED: Partial<Record<keyof typeof Feather.glyphMap, keyof typeof MaterialCommunityIcons.glyphMap>> = {
  headphones: 'headset',
  'file-text': 'file-document',
  'bar-chart-2': 'speedometer',
  shield: 'shield-account',
  briefcase: 'briefcase',
  'edit-3': 'account-edit',
  'edit-2': 'pencil',
  lock: 'lock',
  bell: 'bell',
  settings: 'cog',
  'log-out': 'logout',
  user: 'account',
  users: 'account-multiple',
  list: 'format-list-bulleted',
  target: 'bullseye-arrow',
  wifi: 'wifi',
  'trending-up': 'trending-up',
  award: 'gift-open',
  gift: 'gift',
  'refresh-cw': 'autorenew',
  'help-circle': 'help-circle',
  calendar: 'calendar-month',
  'more-horizontal': 'dots-horizontal',
  smartphone: 'cellphone',
  phone: 'phone',
  zap: 'flash',
  tv: 'television-classic',
  globe: 'web',
  repeat: 'swap-horizontal',
  'plus-circle': 'plus-circle',
  'credit-card': 'credit-card',
  send: 'send',
  maximize: 'qrcode-scan',
  grid: 'qrcode',
  key: 'key',
  unlock: 'lock-open',
  'pause-circle': 'pause-circle',
  'play-circle': 'play-circle',
  sliders: 'tune-variant',
  'trash-2': 'delete',
  trash: 'delete',
  'link-2': 'link-variant',
  link: 'link-variant',
  'user-check': 'account-check',
  clock: 'clock',
  monitor: 'monitor',
  tablet: 'tablet',
  'shopping-bag': 'shopping',
  'alert-triangle': 'alert',
  'alert-circle': 'alert-circle',
  info: 'information',
  'check-circle': 'check-circle',
  'x-circle': 'close-circle',
  'arrow-down-left': 'arrow-bottom-left',
  'arrow-up-right': 'arrow-top-right',
  eye: 'eye',
  'eye-off': 'eye-off',
  'dollar-sign': 'currency-usd',
  percent: 'percent',
  mail: 'email',
  'message-circle': 'message',
  camera: 'camera',
  image: 'image',
  'map-pin': 'map-marker',
  home: 'home',
  'shield-off': 'shield-off',
  activity: 'pulse',
  'rotate-ccw': 'undo-variant',
  'minus-circle': 'minus-circle',
  'file': 'file',
  download: 'download',
  share: 'share-variant',
  'share-2': 'share-variant',
  copy: 'content-copy',
  'log-in': 'login',
  'user-plus': 'account-plus',
  'user-x': 'account-remove',
  flag: 'flag',
  star: 'star',
  heart: 'heart',
  layers: 'layers',
  package: 'package-variant',
  'pie-chart': 'chart-pie',
  'trending-down': 'trending-down',
};

export function AppIcon({
  name,
  size = 20,
  color,
}: {
  name: keyof typeof Feather.glyphMap;
  size?: number;
  color: string;
}) {
  const filled = FILLED[name];
  if (filled) return <MaterialCommunityIcons name={filled} size={size + 2} color={color} />;
  return <Feather name={name} size={size} color={color} />;
}

export const FILLED_ICON_NAMES = FILLED;
