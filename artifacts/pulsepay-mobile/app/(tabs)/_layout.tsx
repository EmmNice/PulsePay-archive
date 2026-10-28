import React from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { useThemePreference } from '@/context/ThemeContext';
import { Feather } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import { Redirect, Tabs } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { FinMark } from '@/components/brand/FinMark';
import { useAuth } from '@/context/AuthContext';
import { registrationHref, registrationStop } from '@/lib/registrationGate';
import { TAB_BAR_SIDE_INSET } from '@/lib/layout';

const tabLabel =
  (label: string) =>
  ({ focused, color }: { focused: boolean; color: string }) => (
    <Text
      numberOfLines={1}
      adjustsFontSizeToFit
      minimumFontScale={0.85}
      maxFontSizeMultiplier={1.2}
      style={{
        color,
        fontFamily: focused ? 'PlusJakartaSans_700Bold' : 'PlusJakartaSans_500Medium',
        fontSize: 11,
        marginBottom: 2,
        textAlign: 'center',
      }}
    >
      {label}
    </Text>
  );

export default function TabLayout() {
  const colors = useColors();
  const { effective } = useThemePreference();
  const isDark = effective === 'dark';
  const isIOS = Platform.OS === 'ios';
  const { tabBarHeight, tabBarFloat } = useScreenLayout();
  const { user } = useAuth();

  /*
   * Registration ends after verified contact details and the About You profile. Transaction-PIN
   * setup is deliberately deferred until the customer first confirms a transaction.
   */
  const stop = registrationStop(user);
  if (!user) return <Redirect href="/(auth)/login" />;
  if (stop) return <Redirect href={registrationHref(stop, user.email)} />;

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor: colors.background },
        tabBarActiveTintColor: colors.foreground,
        tabBarInactiveTintColor: colors.mutedForeground,
        /*
         * A floating pill, inset from the screen edges and lifted off the bottom.
         *
         * The bar itself is transparent and only positions the items; the visible pill is drawn by
         * tabBarBackground. The selected tab gets its own darker pill (tabBarActiveBackgroundColor,
         * clipped round by tabBarItemStyle), so the current tab reads at a glance in both themes.
         */
        tabBarActiveBackgroundColor: colors.background,
        tabBarStyle: {
          position: 'absolute',
          backgroundColor: 'transparent',
          borderTopWidth: 0,
          elevation: 0,
          shadowOpacity: 0,
          paddingTop: 0,
          paddingBottom: tabBarFloat,
          paddingHorizontal: TAB_BAR_SIDE_INSET + 6,
          height: tabBarHeight,
        },
        tabBarLabelStyle: {
          fontFamily: 'PlusJakartaSans_500Medium',
          fontSize: 11,
          marginBottom: 2,
        },
        tabBarItemStyle: {
          flex: 1,
          marginVertical: 6,
          marginHorizontal: 1,
          borderRadius: 999,
          overflow: 'hidden',
        },
        tabBarBackground: () => (
          <View
            style={[
              StyleSheet.absoluteFill,
              { paddingHorizontal: TAB_BAR_SIDE_INSET, paddingBottom: tabBarFloat },
            ]}
          >
            <View
              style={[
                styles.pill,
                {
                  backgroundColor: isIOS ? 'transparent' : colors.card,
                  borderColor: colors.border,
                  shadowColor: isDark ? '#000000' : '#2B1A17',
                },
              ]}
            >
              {isIOS ? (
                <BlurView intensity={90} tint={isDark ? 'dark' : 'light'} style={StyleSheet.absoluteFill}>
                  <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.card, opacity: 0.82 }]} />
                </BlurView>
              ) : null}
            </View>
          </View>
        ),
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          tabBarLabel: tabLabel('Home'),
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="house" tintColor={color} size={size ?? 24} />
            ) : (
              <Feather name="home" size={22} color={color} />
            ),
        }}
      />
      {}
      <Tabs.Screen
        name="money"
        options={{
          title: 'Money',
          tabBarLabel: tabLabel('Money'),
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="banknote" tintColor={color} size={size ?? 24} />
            ) : (
              <Feather name="dollar-sign" size={22} color={color} />
            ),
        }}
      />
      {}
      <Tabs.Screen
        name="fin"
        options={{
          title: 'Fin',
          tabBarLabel: tabLabel('Fin'),
          tabBarIcon: ({ color, focused }) => (
            <FinMark
              size={22}
              color={color}
              variant={focused ? 'fill' : 'line'}
              knockout={colors.background}
            />
          ),
        }}
      />
      {}
      <Tabs.Screen name="transfer" options={{ href: null }} />
      {}
      <Tabs.Screen name="bills" options={{ href: null }} />
      <Tabs.Screen
        name="cards"
        options={{
          title: 'Cards',
          tabBarLabel: tabLabel('Cards'),
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="creditcard" tintColor={color} size={size ?? 22} />
            ) : (
              <Feather name="credit-card" size={22} color={color} />
            ),
        }}
      />
      {}
      <Tabs.Screen
        name="more"
        options={{
          title: 'Services',
          tabBarLabel: tabLabel('Services'),
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="square.grid.2x2" tintColor={color} size={size ?? 22} />
            ) : (
              <Feather name="grid" size={22} color={color} />
            ),
        }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  pill: {
    flex: 1,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.16,
    shadowRadius: 18,
    elevation: 8,
  },
});
