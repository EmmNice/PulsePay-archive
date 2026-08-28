#!/usr/bin/env python3
"""
Render the launcher, adaptive and splash assets from the official PulsePay mark.

## Why this script exists

The mark lives in exactly one place —
artifacts/pulsepay-web/src/components/brand/PulsePayMark.tsx, mirrored as a
standalone asset in artifacts/pulsepay-web/public/brand/pulsepay-mark.svg. Every
raster the app ships should be derived from it, because the last time a raster was
maintained by hand the app shipped the wrong logo for two design generations: the
launcher icon was a lightning bolt in a blue square long after the product became
coral, and components/Logo.tsx carries a docblock about that exact mistake.

Re-run this when the brand mark or the coral ramp changes. Nothing in the normal
build calls it; the PNGs it writes are checked in, the way exported design assets
normally are.

    pip install pillow cairosvg
    python3 scripts/generate-app-icons.py

## The geometry, and why each asset is sized differently

The three paths live on a 64x64 viewBox but the mark does NOT fill it. Its true
bounding box, measured from a 2048px render rather than read off the path data, is
x=[12, 52] and y=[5.5, 63.81]: 40 wide by 58.31 tall, aspect 0.686, centred on
(32, 34.656) rather than (32, 32). So scaling about the viewBox centre — what
public/favicon.svg does with `translate(32 32) scale(0.66) translate(-32 -32)` —
leaves the mark about 1.75 units high. Every asset here is placed by its measured
bounding box instead, so the mark is optically centred.

Sizes are expressed as the fraction of the canvas height the mark should occupy:

  icon.png              0.60  Full-bleed square, no rounded corners. iOS applies
                              its own superellipse mask, so baked-in rounding
                              shows as pale wedges outside the mask. Opaque: the
                              App Store rejects an icon with an alpha channel.

  adaptive-icon.png     0.40  Android composites this over `backgroundColor` on a
                              108dp canvas of which only the central 72dp is
                              guaranteed visible. 0.40 of the full canvas is
                              0.40 x 108/72 = 0.60 of the visible window, so the
                              mark reads at the same size as it does on iOS, and
                              sits well inside the safe zone at any mask shape.

  monochrome            0.40  Same framing, but solid white with no opacity
                              variation. Android 13+ themed icons tint this layer
                              by alpha, so a two-tone fold would come out muddy.

  splash-icon.png       0.90  Tightly framed; the displayed size is controlled by
                              `imageWidth` in app.json, not by this canvas.

  favicon.png           0.66  Mirrors public/favicon.svg, rounded tile included,
                              for the react-native-web target.

  notification-icon.png 0.90  Android status bar icon, 96x96. Android discards the
                              colour entirely and renders the alpha channel as a
                              silhouette, tinted by `color` in the app.json plugin
                              options — so this must be white on transparent with no
                              internal detail that depends on hue. The fold's 0.85
                              opacity is dropped for that reason: a partially
                              transparent plane becomes a grey wash in a silhouette.

The knockout treatment follows public/favicon.svg: the bowl at full white, the
left face and descender at 0.85, which keeps the fold legible without the gradient
that turns to mud at small sizes.
"""

import io
import os

import cairosvg
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "assets", "images")

# Keep in step with --primary in artifacts/pulsepay-web/src/index.css and
# constants/colors.ts. Coral is a brand constant across light and dark themes.
CORAL = "#D86552"

# Measured, not assumed. See the docstring.
BBOX = (12.0, 5.5, 52.0, 63.8125)

BOWL = "M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z"
FACE = "M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z"
STEM = "M12 47.2 L32 27.2 V43.8 L12 63.8 Z"


def mark(canvas: int, height_fraction: float, fold: bool) -> str:
    """The three paths, scaled and translated so the measured bbox is centred."""
    x0, y0, x1, y1 = BBOX
    scale = height_fraction * canvas / (y1 - y0)
    tx = canvas / 2 - scale * (x0 + x1) / 2
    ty = canvas / 2 - scale * (y0 + y1) / 2
    dim = ' opacity="0.85"' if fold else ""
    return (
        f'<g transform="translate({tx:.4f},{ty:.4f}) scale({scale:.6f})" fill="#FFFFFF">'
        f'<path d="{BOWL}"/>'
        f'<path d="{FACE}"{dim}/>'
        f'<path d="{STEM}"{dim}/>'
        f"</g>"
    )


def gradient_mark(canvas: int, height_fraction: float) -> str:
    """Full-colour variant. Stops match the coral ramp in pulsepay-mark.svg."""
    x0, y0, x1, y1 = BBOX
    scale = height_fraction * canvas / (y1 - y0)
    tx = canvas / 2 - scale * (x0 + x1) / 2
    ty = canvas / 2 - scale * (y0 + y1) / 2
    return (
        "<defs>"
        '<linearGradient id="l" x1="8" y1="6" x2="34" y2="58" gradientUnits="userSpaceOnUse">'
        '<stop stop-color="#E7907E"/><stop offset="1" stop-color="#D86552"/></linearGradient>'
        '<linearGradient id="r" x1="52" y1="8" x2="34" y2="56" gradientUnits="userSpaceOnUse">'
        '<stop stop-color="#D86552"/><stop offset="1" stop-color="#B44430"/></linearGradient>'
        "</defs>"
        f'<g transform="translate({tx:.4f},{ty:.4f}) scale({scale:.6f})">'
        f'<path d="{BOWL}" fill="url(#r)"/>'
        f'<path d="{FACE}" fill="url(#l)"/>'
        f'<path d="{STEM}" fill="url(#l)"/>'
        f"</g>"
    )


def write(name: str, canvas: int, body: str, opaque: bool) -> None:
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{canvas}" height="{canvas}" '
        f'viewBox="0 0 {canvas} {canvas}">{body}</svg>'
    )
    png = cairosvg.svg2png(
        bytestring=svg.encode(), output_width=canvas, output_height=canvas
    )
    im = Image.open(io.BytesIO(png)).convert("RGBA")
    if opaque:
        # Flatten onto the tile colour and drop alpha entirely. A launcher icon
        # with an alpha channel is rejected by App Store Connect.
        bg = Image.new("RGB", im.size, CORAL)
        bg.paste(im, mask=im.split()[3])
        im = bg
    path = os.path.join(OUT, name)
    im.save(path, "PNG", optimize=True)
    kb = os.path.getsize(path) / 1024
    print(f"  {name:<32} {canvas}x{canvas} {im.mode:<5} {kb:7.1f} KB")


def main() -> None:
    print("Writing app icons from the official PulsePay mark:")

    # iOS icon and the shared fallback. Square, opaque, no baked rounding.
    write("icon.png", 1024, f'<rect width="1024" height="1024" fill="{CORAL}"/>'
          + mark(1024, 0.60, fold=True), opaque=True)

    # Android adaptive foreground. Transparent; Android supplies the background.
    write("adaptive-icon.png", 1024, mark(1024, 0.40, fold=True), opaque=False)

    # Android 13+ themed icon layer. Solid, no fold.
    write("adaptive-icon-monochrome.png", 1024, mark(1024, 0.40, fold=False),
          opaque=False)

    # Splash. Full-colour mark; legible on both #FFF6F5 and #0F1115.
    write("splash-icon.png", 1024, gradient_mark(1024, 0.90), opaque=False)

    # Web target, mirroring public/favicon.svg including the rounded tile.
    write("favicon.png", 64,
          f'<rect width="64" height="64" rx="14" fill="{CORAL}"/>'
          + mark(64, 0.66, fold=True), opaque=True)

    # Android status bar. Solid, because Android reads only the alpha channel.
    write("notification-icon.png", 96, mark(96, 0.90, fold=False), opaque=False)


if __name__ == "__main__":
    main()
