#!/usr/bin/env python3
"""Render the downloadable PulsePay 72-second portrait motion prototype.

The output is a mobile-first 9:16 MP4 with timed neural English narration. It is
an illustrative motion storyboard, not a filmed / physically rendered 3D ad.
"""

from __future__ import annotations

import asyncio
import math
import subprocess
import tempfile
from pathlib import Path

import edge_tts
import imageio.v2 as imageio
import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "docs" / "pulsepay-product-film-mobile-vertical.mp4"
W, H, FPS, DURATION = 720, 1280, 12, 72
INK = "#151A21"
BLUSH = "#FFF6F5"
CARD = "#FBE8E5"
CORAL = "#D86552"
CORAL_DARK = "#D0472F"
MUTED = "#6D676A"
WHITE = "#FFFFFF"
DARK = "#101015"
FONT = "/usr/share/fonts/google-noto/NotoSans-Regular.ttf"
FONT_BOLD = "/usr/share/fonts/google-noto/NotoSans-Bold.ttf"


def font(size: int, bold: bool = False):
    return ImageFont.truetype(FONT_BOLD if bold else FONT, size)


def rr(draw: ImageDraw.ImageDraw, box, radius, fill, outline=None, width=1):
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def text(draw: ImageDraw.ImageDraw, xy, value: str, size: int, fill=INK, bold=False, anchor=None):
    draw.text(xy, value, fill=fill, font=font(size, bold), anchor=anchor)


def fit_text(draw: ImageDraw.ImageDraw, value: str, x: int, y: int, max_width: int, size: int, fill=INK, bold=False, line_gap=5):
    words, line, lines = value.split(), "", []
    for word in words:
        candidate = f"{line} {word}".strip()
        if draw.textbbox((0, 0), candidate, font=font(size, bold))[2] <= max_width:
            line = candidate
        else:
            lines.append(line)
            line = word
    if line:
        lines.append(line)
    for index, line in enumerate(lines):
        text(draw, (x, y + index * (size + line_gap)), line, size, fill, bold)


def background(t: float) -> Image.Image:
    # Vectorised base gradient keeps the 72-second render practical in a sandbox.
    y, x = np.ogrid[:H, :W]
    radial = np.clip(1 - np.sqrt((x - W * 0.53) ** 2 + (y - H * 0.48) ** 2) / 760, 0, 1)
    coral = np.clip(1 - np.sqrt((x - W * 0.78) ** 2 + (y - H * 0.15) ** 2) / 480, 0, 1)
    rgb = np.empty((H, W, 3), dtype=np.uint8)
    rgb[..., 0] = 12 + radial * 13 + coral * 6
    rgb[..., 1] = 13 + radial * 9
    rgb[..., 2] = 18 + radial * 14
    img = Image.fromarray(rgb, "RGB")
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    drift = math.sin(t * 0.35) * 22
    d.ellipse((-120 + drift, 170, 840 + drift, 1160), fill=(216, 101, 82, 24))
    overlay = overlay.filter(ImageFilter.GaussianBlur(95))
    return Image.alpha_composite(img.convert("RGBA"), overlay).convert("RGB")


def top_bar(draw: ImageDraw.ImageDraw):
    text(draw, (24, 19), "9:41", 10, INK, True)
    draw.rounded_rectangle((306, 20, 326, 29), 4, fill=INK)
    draw.rounded_rectangle((330, 21, 341, 29), 2, outline=INK, width=1)
    draw.rectangle((342, 23, 344, 27), fill=INK)


def header(draw: ImageDraw.ImageDraw, title: str, back=False):
    if back:
        text(draw, (24, 55), "‹", 31, INK)
    text(draw, (48 if back else 24, 58), title, 19, INK, True)


def home_screen(updated=False) -> Image.Image:
    im = Image.new("RGB", (360, 620), BLUSH)
    d = ImageDraw.Draw(im)
    top_bar(d)
    text(d, (24, 58), "Good evening, Ada", 19, INK, True)
    text(d, (24, 84), "Welcome back", 11, MUTED)
    rr(d, (20, 112, 340, 238), 20, CORAL_DARK)
    text(d, (42, 137), "Available balance", 11, "#FFEDEC")
    text(d, (42, 164), "₦ 186,450.00" if updated else "₦ 212,450.00", 28, WHITE, True)
    text(d, (42, 207), "•••• 2481", 11, "#FFEDEC")
    text(d, (23, 269), "Quick services", 14, INK, True)
    services = [("Airtime", "◉"), ("Data", "◌"), ("Cable TV", "▣"), ("Vault", "◆")]
    for index, (label, icon) in enumerate(services):
        x = 22 + index * 82
        rr(d, (x, 292, x + 70, 361), 14, WHITE)
        text(d, (x + 35, 313), icon, 19, CORAL, True, anchor="mm")
        text(d, (x + 35, 343), label, 9, INK, anchor="mm")
    text(d, (23, 394), "Recent activity", 14, INK, True)
    records = [("DStv subscription", "− ₦10,500", "Today") , ("MTN airtime", "− ₦1,000", "Today")] if updated else [("Wallet funding", "+ ₦250,000", "Today"), ("Transfer", "− ₦37,550", "Yesterday")]
    for index, (name, amount, day) in enumerate(records):
        y = 423 + index * 67
        rr(d, (20, y, 340, y + 54), 14, WHITE)
        rr(d, (31, y + 11, 63, y + 43), 10, CARD)
        text(d, (47, y + 27), "✓", 15, CORAL_DARK, True, anchor="mm")
        text(d, (76, y + 14), name, 11, INK, True)
        text(d, (76, y + 31), day, 9, MUTED)
        text(d, (326, y + 22), amount, 10, INK, True, anchor="rm")
    return im


def vault_screen(deposited=False) -> Image.Image:
    im = Image.new("RGB", (360, 620), BLUSH)
    d = ImageDraw.Draw(im)
    top_bar(d); header(d, "Pulse Vault", True)
    rr(d, (20, 102, 340, 246), 21, CORAL_DARK)
    text(d, (42, 127), "Emergency fund", 18, WHITE, True)
    text(d, (42, 158), "Saved", 11, "#FFEDEC")
    text(d, (42, 181), "₦ 185,000" if deposited else "₦ 160,000", 27, WHITE, True)
    text(d, (42, 218), "Target  ₦ 300,000", 11, "#FFEDEC")
    text(d, (23, 277), "Your goal", 14, INK, True)
    rr(d, (20, 303, 340, 322), 9, "#F0D1CB")
    rr(d, (20, 303, 216 if deposited else 196, 322), 9, CORAL)
    text(d, (23, 347), "Remaining", 11, MUTED)
    text(d, (23, 366), "₦ 115,000" if deposited else "₦ 140,000", 18, INK, True)
    rr(d, (20, 420, 174, 472), 16, CORAL_DARK)
    text(d, (97, 447), "Deposit", 13, WHITE, True, anchor="mm")
    rr(d, (186, 420, 340, 472), 16, WHITE, outline="#E8D7D4")
    text(d, (263, 447), "Withdraw", 13, INK, True, anchor="mm")
    rr(d, (20, 500, 340, 574), 17, WHITE)
    text(d, (38, 518), "Automatic funding", 12, INK, True)
    text(d, (38, 540), "Monthly • Next funding Nov 8", 10, MUTED)
    return im


def airtime_screen(step: str) -> Image.Image:
    im = Image.new("RGB", (360, 620), BLUSH)
    d = ImageDraw.Draw(im)
    top_bar(d); header(d, "Buy Airtime", True)
    if step == "success":
        text(d, (180, 194), "✓", 60, CORAL_DARK, True, anchor="mm")
        text(d, (180, 259), "Airtime sent", 23, INK, True, anchor="mm")
        text(d, (180, 288), "₦1,000 to 0803 123 4567", 12, MUTED, anchor="mm")
        rr(d, (20, 340, 340, 408), 16, WHITE)
        text(d, (38, 360), "MTN", 12, INK, True)
        text(d, (38, 382), "Transaction confirmed", 10, MUTED)
        rr(d, (20, 512, 340, 565), 16, CORAL_DARK)
        text(d, (180, 539), "Done", 14, WHITE, True, anchor="mm")
        return im
    if step == "review":
        text(d, (24, 109), "Review your purchase", 17, INK, True)
        for label, value, y in [("Network", "MTN", 153), ("Phone number", "0803 123 4567", 213), ("Amount", "₦1,000", 273), ("Fee", "Free", 333)]:
            rr(d, (20, y, 340, y + 48), 13, WHITE)
            text(d, (37, y + 11), label, 10, MUTED)
            text(d, (323, y + 25), value, 12, INK, True, anchor="rm")
        rr(d, (20, 500, 340, 555), 16, CORAL_DARK)
        text(d, (180, 528), "Confirm & Pay", 14, WHITE, True, anchor="mm")
        return im
    text(d, (24, 106), "Mobile number", 12, INK, True)
    rr(d, (20, 126, 340, 180), 14, WHITE, outline="#E8D7D4")
    text(d, (38, 153), "0803 123 4567", 15, INK)
    text(d, (24, 208), "Network", 12, INK, True)
    rr(d, (20, 228, 340, 282), 14, WHITE)
    rr(d, (35, 239, 77, 271), 10, "#FFCC00")
    text(d, (56, 255), "MTN", 11, "#4B3D00", True, anchor="mm")
    text(d, (93, 255), "MTN Nigeria", 13, INK, True)
    text(d, (24, 310), "Choose an amount", 12, INK, True)
    for i, amount in enumerate(["₦100", "₦200", "₦500", "₦1,000", "₦2,000", "₦5,000"]):
        x = 20 + (i % 3) * 107; y = 332 + (i // 3) * 50
        rr(d, (x, y, x + 96, y + 38), 12, CORAL if amount == "₦1,000" else WHITE)
        text(d, (x + 48, y + 20), amount, 11, WHITE if amount == "₦1,000" else INK, amount == "₦1,000", anchor="mm")
    rr(d, (20, 512, 340, 565), 16, CORAL_DARK)
    text(d, (180, 539), "Continue", 14, WHITE, True, anchor="mm")
    return im


def cable_screen(step: str) -> Image.Image:
    im = Image.new("RGB", (360, 620), BLUSH)
    d = ImageDraw.Draw(im)
    top_bar(d); header(d, "Cable TV", True)
    if step == "success":
        text(d, (180, 185), "✓", 60, CORAL_DARK, True, anchor="mm")
        text(d, (180, 251), "Payment successful", 22, INK, True, anchor="mm")
        text(d, (180, 280), "DStv Compact", 13, MUTED, anchor="mm")
        rr(d, (20, 329, 340, 415), 16, WHITE)
        text(d, (38, 351), "₦10,500", 22, INK, True)
        text(d, (38, 382), "A. Adeyemi • confirmed", 10, MUTED)
        rr(d, (20, 512, 340, 565), 16, CORAL_DARK)
        text(d, (180, 539), "Done", 14, WHITE, True, anchor="mm")
        return im
    if step == "review":
        text(d, (24, 108), "Confirm bill payment", 17, INK, True)
        for label, value, y in [("Provider", "DStv", 153), ("Smartcard", "4123 4567 89", 213), ("Package", "Compact", 273), ("Total", "₦10,500", 333)]:
            rr(d, (20, y, 340, y + 47), 13, WHITE)
            text(d, (38, y + 10), label, 10, MUTED)
            text(d, (323, y + 25), value, 12, INK, True, anchor="rm")
        rr(d, (20, 500, 340, 555), 16, CORAL_DARK)
        text(d, (180, 528), "Confirm & Pay", 14, WHITE, True, anchor="mm")
        return im
    text(d, (24, 107), "Select a provider", 12, INK, True)
    rr(d, (20, 128, 340, 188), 15, WHITE, outline=CORAL)
    rr(d, (34, 140, 88, 176), 11, "#0067B1")
    text(d, (61, 158), "DStv", 14, WHITE, True, anchor="mm")
    text(d, (105, 158), "DStv", 14, INK, True)
    text(d, (24, 216), "Smartcard / IUC number", 12, INK, True)
    rr(d, (20, 236, 340, 289), 14, WHITE)
    text(d, (38, 262), "4123 4567 89", 14, INK)
    rr(d, (20, 305, 340, 351), 14, "#EAF4EC")
    text(d, (39, 328), "✓  A. Adeyemi verified", 12, "#23744C", True)
    text(d, (24, 380), "Select package", 12, INK, True)
    rr(d, (20, 400, 340, 455), 14, WHITE, outline=CORAL)
    text(d, (38, 416), "Compact", 13, INK, True)
    text(d, (38, 435), "₦10,500 / month", 10, MUTED)
    rr(d, (20, 512, 340, 565), 16, CORAL_DARK)
    text(d, (180, 539), "Pay ₦10,500", 14, WHITE, True, anchor="mm")
    return im


def subscriptions_screen(done=False) -> Image.Image:
    im = Image.new("RGB", (360, 620), BLUSH)
    d = ImageDraw.Draw(im)
    top_bar(d); header(d, "Subscriptions", True)
    text(d, (24, 105), "Manage recurring payments", 12, MUTED)
    rr(d, (20, 137, 340, 248), 18, WHITE)
    rr(d, (36, 153, 92, 194), 11, "#0067B1")
    text(d, (64, 174), "DStv", 14, WHITE, True, anchor="mm")
    text(d, (109, 157), "DStv Compact", 14, INK, True)
    text(d, (109, 180), "Monthly • ₦10,500", 10, MUTED)
    text(d, (109, 205), "Next payment  Nov 8, 2026" if not done else "Paid  Nov 8, 2026", 10, CORAL_DARK, True)
    text(d, (24, 281), "Repeat automatically", 14, INK, True)
    rr(d, (20, 307, 340, 411), 18, WHITE)
    text(d, (39, 330), "Monthly", 13, INK, True)
    text(d, (39, 355), "Available wallet balance will be used", 10, MUTED)
    rr(d, (276, 329, 322, 353), 12, CORAL_DARK)
    d.ellipse((300, 332, 318, 350), fill=WHITE)
    text(d, (24, 447), "Next payment", 12, INK, True)
    rr(d, (20, 468, 340, 520), 14, WHITE)
    text(d, (40, 494), "November 8, 2026", 14, INK, True)
    return im


def end_card() -> Image.Image:
    im = Image.new("RGB", (360, 620), "#17151A")
    d = ImageDraw.Draw(im)
    # An understated coral pulse mark, aligned with the app's warm brand color.
    d.ellipse((132, 201, 228, 297), fill=CORAL_DARK)
    text(d, (180, 249), "P", 52, WHITE, True, anchor="mm")
    text(d, (180, 346), "PULSEPAY", 28, WHITE, True, anchor="mm")
    text(d, (180, 382), "Money, made simpler.", 13, "#F5DBD7", anchor="mm")
    return im


def notify(base: Image.Image, message: str) -> Image.Image:
    im = base.copy(); d = ImageDraw.Draw(im)
    rr(d, (20, 41, 340, 104), 16, "#F4F4F6")
    rr(d, (34, 55, 61, 82), 9, CORAL_DARK)
    text(d, (47, 68), "P", 13, WHITE, True, anchor="mm")
    text(d, (73, 54), "PULSEPAY", 8, INK, True)
    fit_text(d, message, 73, 67, 245, 9, INK)
    return im


def screen(t: float) -> Image.Image:
    if t < 8:
        return home_screen()
    if t < 20:
        return vault_screen(deposited=t > 14)
    if t < 25:
        return airtime_screen("form")
    if t < 28:
        return airtime_screen("review")
    if t < 31:
        return airtime_screen("success")
    if t < 37:
        return cable_screen("form")
    if t < 40:
        return cable_screen("review")
    if t < 43:
        return cable_screen("success")
    if t < 52:
        return subscriptions_screen()
    if t < 55:
        return notify(subscriptions_screen(), "Your scheduled DStv payment is being processed.")
    if t < 58:
        return notify(subscriptions_screen(True), "Your DStv subscription payment was successful.")
    if t < 65:
        return home_screen(updated=True)
    return end_card()


def tap_position(t: float):
    # Screen-relative touch locations for the deliberate UI interactions.
    ranges = [
        (8.1, 8.7, (275, 445)), (10.0, 10.6, (102, 446)), (13.0, 13.6, (98, 447)),
        (20.4, 21.0, (55, 345)), (22.0, 22.6, (250, 351)), (24.0, 24.6, (180, 539)),
        (27.0, 27.6, (180, 528)), (31.2, 31.8, (180, 158)), (34.0, 34.6, (200, 430)),
        (36.0, 36.6, (180, 539)), (39.0, 39.6, (180, 528)), (44.0, 44.6, (300, 341)),
        (47.0, 47.6, (300, 341)), (50.0, 50.6, (180, 494)),
    ]
    for start, end, point in ranges:
        if start <= t <= end:
            return point, (t - start) / (end - start)
    return None


def draw_phone(frame: Image.Image, display: Image.Image, t: float):
    # Physical phone and soft projected shadow.
    scale = 1.42 + (0.07 * min(t / 8, 1) if t < 8 else 0.025 * math.sin(t * 0.25))
    pw, ph = int(408 * scale), int(674 * scale)
    px = (W - pw) // 2 + int(math.sin(t * 0.25) * 8)
    py = 58 + int(math.sin(t * 0.18) * 5)
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.ellipse((px - 35, py + ph - 1, px + pw + 35, py + ph + 30), fill=(0, 0, 0, 125))
    shadow = shadow.filter(ImageFilter.GaussianBlur(20))
    frame.alpha_composite(shadow)
    rr(d, (px, py, px + pw, py + ph), int(48 * scale), "#08090B", outline="#3C3E43", width=2)
    rr(d, (px + int(7 * scale), py + int(10 * scale), px + pw - int(7 * scale), py + ph - int(10 * scale)), int(39 * scale), "#000000")
    screen_w, screen_h = int(pw - 26 * scale), int(ph - 34 * scale)
    rendered = display.resize((screen_w, screen_h), Image.Resampling.LANCZOS)
    mask = Image.new("L", (screen_w, screen_h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, screen_w, screen_h), radius=int(31 * scale), fill=255)
    sx, sy = px + int(13 * scale), py + int(17 * scale)
    layer.paste(rendered, (sx, sy), mask)
    # Speaker/camera cutout and glass reflection
    rr(d, (px + pw // 2 - int(42 * scale), py + int(21 * scale), px + pw // 2 + int(42 * scale), py + int(34 * scale)), int(7 * scale), "#050506")
    reflection = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    rd = ImageDraw.Draw(reflection)
    rd.polygon([(sx + screen_w * 0.60, sy), (sx + screen_w, sy), (sx + screen_w, sy + screen_h * 0.35), (sx + screen_w * 0.78, sy + screen_h * 0.15)], fill=(255, 255, 255, 12))
    layer = Image.alpha_composite(layer, reflection)
    tap = tap_position(t)
    if tap:
        (tx, ty), progress = tap
        tx = sx + int(tx / 360 * screen_w); ty = sy + int(ty / 620 * screen_h)
        radius = int(10 + progress * 24)
        d = ImageDraw.Draw(layer)
        d.ellipse((tx - radius, ty - radius, tx + radius, ty + radius), outline=(216, 101, 82, max(30, int(220 * (1 - progress)))), width=3)
        d.ellipse((tx - 5, ty - 5, tx + 5, ty + 5), fill=(216, 101, 82, 120))
    frame.alpha_composite(layer)


def subtitle(frame: Image.Image, t: float):
    items = [
        (0.5, 7.6, "Your money should work around your life — not the other way around."),
        (8.4, 19.7, "With Pulse Vault, you can set money aside, stay organized, and keep your goals within reach."),
        (20.35, 30.7, "From everyday essentials like airtime, PulsePay keeps payments simple and fast."),
        (31.35, 42.5, "Pay your everyday bills directly from your phone, with everything clearly confirmed along the way."),
        (43.1, 57.4, "And for recurring bills, you can schedule payments ahead of time — so when the time comes, PulsePay takes care of it automatically."),
        (58.25, 64.7, "One app. Everyday payments, organized around you."),
    ]
    active = next(((s, e, line) for s, e, line in items if s <= t <= e), None)
    if not active:
        return
    _, _, line = active
    d = ImageDraw.Draw(frame, "RGBA")
    words, lines, current = line.split(), [], ""
    for word in words:
        proposed = f"{current} {word}".strip()
        if d.textbbox((0, 0), proposed, font=font(19, True))[2] <= 610:
            current = proposed
        else:
            lines.append(current); current = word
    if current: lines.append(current)
    height = len(lines) * 30 + 28
    top = H - height - 34
    rr(d, (24, top, W - 24, H - 22), 17, (7, 8, 11, 220))
    for i, item in enumerate(lines):
        text(d, (W // 2, top + 25 + i * 30), item, 19, WHITE, True, anchor="mm")


VOICE_ITEMS = [
    (0.5, "Your money should work around your life — not the other way around."),
    (8.4, "With Pulse Vault, you can set money aside, stay organized, and keep your goals within reach."),
    (20.35, "From everyday essentials like airtime, PulsePay keeps payments simple and fast."),
    (31.35, "Pay your everyday bills directly from your phone, with everything clearly confirmed along the way."),
    (43.1, "And for recurring bills, you can schedule payments ahead of time — so when the time comes, PulsePay takes care of it automatically."),
    (58.25, "One app. Everyday payments, organized around you."),
]


async def render_voice_clips(directory: Path) -> list[Path]:
    clips = []
    for index, (_, words) in enumerate(VOICE_ITEMS):
        path = directory / f"voice-{index}.mp3"
        narration = edge_tts.Communicate(words, voice="en-GB-SoniaNeural", rate="-4%", volume="+4%")
        await narration.save(str(path))
        clips.append(path)
        print(f"Generated voice line {index + 1} / {len(VOICE_ITEMS)}", flush=True)
    return clips


def mux_voice(silent_video: Path, voice_clips: list[Path]):
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    command = [ffmpeg, "-y", "-i", str(silent_video), "-f", "lavfi", "-t", str(DURATION), "-i", "anullsrc=r=48000:cl=stereo"]
    for clip in voice_clips:
        command.extend(["-i", str(clip)])
    delayed = []
    for index, (start, _) in enumerate(VOICE_ITEMS):
        delay_ms = round(start * 1000)
        input_index = index + 2
        delayed.append(f"[{input_index}:a]adelay={delay_ms}:all=1,volume=1.1[v{index}]")
    inputs = "[1:a]" + "".join(f"[v{i}]" for i in range(len(VOICE_ITEMS)))
    filter_graph = ";".join(delayed + [f"{inputs}amix=inputs={len(VOICE_ITEMS) + 1}:duration=first:normalize=0,alimiter=limit=0.95[aout]"])
    command.extend([
        "-filter_complex", filter_graph,
        "-map", "0:v:0", "-map", "[aout]",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "160k",
        "-movflags", "+faststart", "-t", str(DURATION), str(OUTPUT),
    ])
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def render():
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="pulsepay-film-") as temp_name:
        temp = Path(temp_name)
        silent_video = temp / "silent.mp4"
        writer = imageio.get_writer(str(silent_video), fps=FPS, codec="libx264", quality=7, pixelformat="yuv420p", macro_block_size=None)
        try:
            for frame_no in range(FPS * DURATION):
                t = frame_no / FPS
                frame = background(t).convert("RGBA")
                draw_phone(frame, screen(t), t)
                subtitle(frame, t)
                writer.append_data(np.asarray(frame.convert("RGB")))
                if frame_no % (FPS * 12) == 0:
                    print(f"Rendered {int(t):02d}s / {DURATION}s", flush=True)
        finally:
            writer.close()
        clips = asyncio.run(render_voice_clips(temp))
        mux_voice(silent_video, clips)
    print(f"Wrote {OUTPUT}")


if __name__ == "__main__":
    render()
