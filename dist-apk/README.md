PulsePay Android **1.0.0 (versionCode 22)** — built locally, free, signed with the existing keystore.

## Install
Download `pulsepay-v22.apk` and open it. It installs **over** your current app — **do not uninstall first** (uninstalling clears the device binding → email OTP + ₦20,000/24h cap).

## Signature — verified identical to your installed app
```
installed v20/v21 : 428b00948eb2f584b5a2ae7447bb65f0390ad291523e24ae648c8fd1bea6c09b
this v22          : 428b00948eb2f584b5a2ae7447bb65f0390ad291523e24ae648c8fd1bea6c09b
```
APK SHA-256: `8cc4282178750c6dcd3fe12788f0da9010297846937d4806d44c3e45d35c30ef`

## What's in it (PR #323)
1. Stable device id — reinstalling on the same phone no longer triggers the CBN ₦20,000/24h cap (Android SSAID / iOS IDFV, hashed). Dex-verified `expo-application` is compiled in.
2. No more white navigation-bar band on Data / Bank / Utility screens. Dex-verified `expo-navigation-bar` is compiled in.
3. Electricity & Cable scroll the meter/smartcard field and Verified-Name card above the keyboard.
4. PIN sheet: clearer spacing and more visible dots.
5. The data % you set in admin now shows in the app (discounted price + "Save …" pill).

Note on #5: this shows the percentage as a **discount to the customer** (the existing model). If you meant a **markup** (you keep the margin, customer pays more), tell me — that's a separate change.
