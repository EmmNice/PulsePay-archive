/**
 * PulsePay brand design tokens — mirroring web app index.css HSL values exactly.
 * Primary (light): hsl(221,83%,53%) → #2563EB
 * Background dark: hsl(222,47%,11%) → #0F172A
 */
const colors = {
  light: {
    text: '#0F172A',
    tint: '#2563EB',
    background: '#F8FAFC',
    foreground: '#0F172A',
    card: '#FFFFFF',
    cardForeground: '#0F172A',
    primary: '#2563EB',
    primaryForeground: '#FFFFFF',
    secondary: '#EFF6FF',
    secondaryForeground: '#1E40AF',
    muted: '#F1F5F9',
    mutedForeground: '#64748B',
    accent: '#DBEAFE',
    accentForeground: '#1E40AF',
    destructive: '#EF4444',
    destructiveForeground: '#FFFFFF',
    border: '#E2E8F0',
    input: '#E2E8F0',
    success: '#22C55E',
    successForeground: '#FFFFFF',
    warning: '#F59E0B',
    warningForeground: '#FFFFFF',
  },
  dark: {
    text: '#F8FAFC',
    tint: '#3B82F6',
    background: '#0F172A',
    foreground: '#F8FAFC',
    card: '#1E293B',
    cardForeground: '#F8FAFC',
    primary: '#3B82F6',
    primaryForeground: '#FFFFFF',
    secondary: '#1E3A5F',
    secondaryForeground: '#BFDBFE',
    muted: '#1E293B',
    mutedForeground: '#94A3B8',
    accent: '#1E3A5F',
    accentForeground: '#BFDBFE',
    destructive: '#DC2626',
    destructiveForeground: '#FFFFFF',
    border: '#334155',
    input: '#334155',
    success: '#16A34A',
    successForeground: '#FFFFFF',
    warning: '#D97706',
    warningForeground: '#FFFFFF',
  },
  radius: 10,
};

export default colors;
