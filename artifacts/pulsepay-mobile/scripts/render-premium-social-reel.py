#!/usr/bin/env python3
"""Render an original, portrait PulsePay social reel inspired by premium fintech motion design."""

from __future__ import annotations

import asyncio
import importlib.util
import math
import subprocess
import tempfile
import wave
from pathlib import Path

import edge_tts
import imageio.v2 as imageio
import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "docs" / "pulsepay-premium-mobile-reel.mp4"
BASE_RENDERER = Path(__file__).with_name("render-product-film-prototype.py")
W, H, FPS, DURATION = 720, 1280, 25, 60
CORAL = (216, 101, 82)
CORAL_DARK = (208, 71, 47)
INK = (21, 26, 33)
WHITE = (255, 255, 255)
CREAM = (255, 246, 245)
FONT = "/usr/share/fonts/google-noto/NotoSans-Regular.ttf"
FONT_BOLD = "/usr/share/fonts/google-noto/NotoSans-Bold.ttf"

spec = importlib.util.spec_from_file_location("pulsepay_base_renderer", BASE_RENDERER)
base = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(base)


def fnt(size: int, bold=False):
    return ImageFont.truetype(FONT_BOLD if bold else FONT, size)


def ease(x: float) -> float:
    x = max(0.0, min(1.0, x))
    return 1 - (1 - x) ** 3


def smooth(x: float) -> float:
    x = max(0.0, min(1.0, x))
    return x * x * (3 - 2 * x)


def rr(d, box, radius, fill, outline=None, width=1):
    d.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def txt(d, xy, value, size, fill=WHITE, bold=False, anchor=None):
    d.text(xy, value, font=fnt(size, bold), fill=fill, anchor=anchor)


def gradient_bg(t: float, warm=1.0) -> Image.Image:
    y, x = np.ogrid[:H, :W]
    r1 = np.clip(1 - np.sqrt((x - (120 + 60 * math.sin(t * .14))) ** 2 + (y - 340) ** 2) / 780, 0, 1)
    r2 = np.clip(1 - np.sqrt((x - (650 + 45 * math.cos(t * .11))) ** 2 + (y - 920) ** 2) / 850, 0, 1)
    arr = np.empty((H, W, 3), dtype=np.uint8)
    arr[..., 0] = 14 + r1 * 34 * warm + r2 * 21
    arr[..., 1] = 13 + r1 * 7 + r2 * 8
    arr[..., 2] = 21 + r1 * 16 + r2 * 20
    return Image.fromarray(arr)


def grain(im: Image.Image, frame_no: int) -> Image.Image:
    rng = np.random.default_rng(frame_no)
    noise = rng.normal(0, 1.8, (H, W, 1))
    arr = np.asarray(im).astype(np.float32)
    return Image.fromarray(np.clip(arr + noise, 0, 255).astype(np.uint8))


def glow_blob(frame: Image.Image, xy, color, alpha=55, blur=90):
    layer = Image.new("RGBA", frame.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.ellipse(xy, fill=(*color, alpha))
    frame.alpha_composite(layer.filter(ImageFilter.GaussianBlur(blur)))


def phone(screen: Image.Image, width=545, reflection=True) -> Image.Image:
    scale = width / 408
    height = int(674 * scale)
    canvas = Image.new("RGBA", (width + 70, height + 70), (0, 0, 0, 0))
    shadow = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    rr(sd, (36, 34, width + 34, height + 32), int(49 * scale), (0, 0, 0, 205))
    shadow = shadow.filter(ImageFilter.GaussianBlur(24))
    canvas.alpha_composite(shadow)
    d = ImageDraw.Draw(canvas)
    rr(d, (27, 20, width + 27, height + 20), int(49 * scale), (6, 7, 10), (80, 82, 89), 3)
    rr(d, (34, 30, width + 20, height + 10), int(41 * scale), (0, 0, 0))
    sw, sh = int(width - 26 * scale), int(height - 34 * scale)
    content = screen.resize((sw, sh), Image.Resampling.LANCZOS)
    mask = Image.new("L", (sw, sh), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, sw, sh), radius=int(31 * scale), fill=255)
    sx, sy = int(27 + 13 * scale), int(20 + 17 * scale)
    canvas.paste(content, (sx, sy), mask)
    d = ImageDraw.Draw(canvas)
    rr(d, (width // 2 - int(40 * scale) + 27, 20 + int(21 * scale), width // 2 + int(40 * scale) + 27, 20 + int(35 * scale)), int(8 * scale), (2, 2, 3))
    if reflection:
        shine = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        q = ImageDraw.Draw(shine)
        q.polygon([(sx + sw * .62, sy), (sx + sw, sy), (sx + sw, sy + sh * .44), (sx + sw * .78, sy + sh * .18)], fill=(255, 255, 255, 16))
        canvas.alpha_composite(shine)
    return canvas


def place_phone(frame, screen, x, y, width=545, angle=0, opacity=255):
    p = phone(screen, width)
    if angle:
        p = p.rotate(angle, Image.Resampling.BICUBIC, expand=True)
    if opacity < 255:
        p.putalpha(p.getchannel("A").point(lambda a: a * opacity // 255))
    frame.alpha_composite(p, (int(x), int(y)))


def label(frame, text="PULSEPAY", y=58):
    d = ImageDraw.Draw(frame)
    txt(d, (45, y), text, 18, (*CORAL, 255), True)
    d.line((45, y + 31, 128, y + 31), fill=(*CORAL, 190), width=3)


def headline(frame, lines, y, size=54, highlight=None, alpha=255, offset=0):
    d = ImageDraw.Draw(frame)
    for i, line in enumerate(lines):
        yy = y + i * int(size * 1.12)
        if highlight and i == highlight:
            box = d.textbbox((43 + offset, yy), line, font=fnt(size, True))
            rr(d, (box[0] - 7, box[1] - 1, box[2] + 8, box[3] + 5), 10, (*CORAL_DARK, alpha))
        txt(d, (45 + offset, yy), line, size, (*WHITE, alpha), True)


def pill(frame, xy, title, subtitle="", color=(255, 255, 255), alpha=245):
    x, y, w = xy
    layer = Image.new("RGBA", frame.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    rr(d, (x, y, x + w, y + 75), 20, (*color, alpha))
    txt(d, (x + 20, y + 18), title, 17, (*INK, 255), True)
    if subtitle:
        txt(d, (x + 20, y + 46), subtitle, 12, (95, 91, 96, 255))
    frame.alpha_composite(layer)


def transition_alpha(local, duration):
    return min(ease(local / .7), ease((duration - local) / .65))


def opening(frame, t):
    label(frame)
    local = t
    enter = ease(local / 1.0)
    headline(frame, ["YOUR MONEY", "SHOULD MOVE", "WITH YOU."], 270, 58, 2, int(255 * enter), int((1 - enter) * 70))
    d = ImageDraw.Draw(frame, "RGBA")
    radius = 180 + local * 22
    d.ellipse((W / 2 - radius, 640 - radius, W / 2 + radius, 640 + radius), outline=(*CORAL, 75), width=2)
    d.ellipse((W / 2 - radius * .66, 640 - radius * .66, W / 2 + radius * .66, 640 + radius * .66), outline=(255, 255, 255, 34), width=1)
    txt(d, (45, 1110), "Everyday finance, organized around you.", 20, (238, 222, 220, 255))


def vault_scene(frame, t):
    local = t - 6
    label(frame)
    headline(frame, ["SAVE WITH", "INTENTION."], 120, 51, 1, offset=int((1 - ease(local / .8)) * -55))
    screen = base.vault_screen(deposited=local >= 5.0)
    rise = (1 - ease(local / 1.0)) * 170
    place_phone(frame, screen, 78, 260 + rise, 565, angle=-2 + math.sin(local * .55) * .7)
    if 3.0 < local < 7.8:
        a = int(240 * transition_alpha(local - 3.0, 4.8))
        pill(frame, (36, 942, 300), "+ ₦25,000", "Deposited to Emergency fund", (255, 246, 245), a)
    if local >= 6.0:
        pill(frame, (382, 1010, 295), "Goal updated", "₦185,000 saved", (251, 232, 229), 245)


def airtime_scene(frame, t):
    local = t - 16
    label(frame)
    headline(frame, ["EVERYDAY", "PAYMENTS.", "DONE FAST."], 110, 47, 1, offset=int((1 - ease(local / .8)) * 60))
    state = "form" if local < 3.0 else "review" if local < 6.0 else "success"
    slide = (1 - ease(local / .9)) * 180
    place_phone(frame, base.airtime_screen(state), 85 + slide, 320, 555, angle=2.3 - math.sin(local * .5))
    icons = [("MTN", (255, 204, 0)), ("Airtel", (228, 0, 0)), ("Glo", (0, 166, 81))]
    for i, (name, color) in enumerate(icons):
        x = 60 + i * 184
        y = 1040 + int(math.sin(local * 1.3 + i) * 7)
        layer = Image.new("RGBA", frame.size, (0, 0, 0, 0)); d = ImageDraw.Draw(layer)
        rr(d, (x, y, x + 145, y + 55), 17, (*color, 235))
        txt(d, (x + 72, y + 28), name, 15, (255, 255, 255, 255) if name != "MTN" else (50, 42, 0, 255), True, "mm")
        frame.alpha_composite(layer)


def bills_scene(frame, t):
    local = t - 26
    label(frame)
    headline(frame, ["BILLS,", "CLEARLY", "CONFIRMED."], 105, 49, 2, offset=int((1 - ease(local / .8)) * -60))
    state = "form" if local < 3.4 else "review" if local < 6.7 else "success"
    place_phone(frame, base.cable_screen(state), 82, 318 + (1 - ease(local / .9)) * 160, 560, angle=-2.5 + math.sin(local * .4))
    if 1.8 < local < 6.4:
        pill(frame, (32, 1010, 320), "DStv Compact", "A. Adeyemi • verified", (255, 255, 255), 248)
    if local >= 6.4:
        pill(frame, (360, 1010, 325), "Payment successful", "₦10,500 • confirmed", (234, 247, 239), 248)


def scheduled_scene(frame, t):
    local = t - 36
    label(frame)
    headline(frame, ["SET IT.", "SCHEDULE IT.", "STAY AHEAD."], 95, 46, 1, offset=int((1 - ease(local / .8)) * 55))
    screen = base.subscriptions_screen(done=local >= 8.3)
    if 6.0 <= local < 8.3:
        screen = base.notify(screen, "Your scheduled DStv payment is being processed.")
    elif local >= 8.3:
        screen = base.notify(screen, "Your DStv subscription payment was successful.")
    place_phone(frame, screen, 83, 312, 555, angle=1.8 * math.sin(local * .35))
    # Restrained calendar chip, matching the in-app scheduling concept.
    d = ImageDraw.Draw(frame, "RGBA")
    rr(d, (45, 1021, 307, 1116), 21, (255, 246, 245, 245))
    txt(d, (69, 1042), "NEXT PAYMENT", 12, (*CORAL_DARK, 255), True)
    txt(d, (69, 1072), "NOVEMBER 8", 25, (*INK, 255), True)
    if local > 5.4:
        rr(d, (338, 1038, 670, 1104), 20, (234, 247, 239, 245))
        txt(d, (504, 1071), "Automatic payment active", 15, (35, 116, 76, 255), True, "mm")


def connected_scene(frame, t):
    local = t - 49
    label(frame)
    headline(frame, ["ONE APP.", "ONE CLEAR", "MONEY VIEW."], 110, 49, 0, offset=int((1 - ease(local / .8)) * -55))
    place_phone(frame, base.home_screen(updated=True), 85, 330 + (1 - ease(local / .9)) * 160, 555, angle=-1 + math.sin(local * .45) * .5)
    pill(frame, (42, 1028, 295), "MTN airtime", "Completed • ₦1,000", (255, 255, 255), 245)
    pill(frame, (362, 1028, 310), "DStv subscription", "Completed • ₦10,500", (255, 246, 245), 245)


def end_scene(frame, t):
    local = t - 55
    d = ImageDraw.Draw(frame, "RGBA")
    pulse = 1 + .03 * math.sin(local * 2.0)
    radius = 61 * pulse
    d.ellipse((W / 2 - radius, 430 - radius, W / 2 + radius, 430 + radius), fill=(*CORAL_DARK, 255))
    txt(d, (W / 2, 430), "P", 65, (*WHITE, 255), True, "mm")
    txt(d, (W / 2, 550), "PULSEPAY", 45, (*WHITE, 255), True, "mm")
    txt(d, (W / 2, 610), "Money, made simpler.", 24, (245, 219, 215, 255), False, "mm")
    d.line((250, 680, 470, 680), fill=(*CORAL, 140), width=2)


def frame_at(t: float, frame_no: int) -> Image.Image:
    frame = gradient_bg(t).convert("RGBA")
    glow_blob(frame, (-220, 500 + 80 * math.sin(t * .2), 460, 1170), CORAL, 38)
    glow_blob(frame, (410, 40 + 60 * math.cos(t * .16), 940, 640), (92, 54, 114), 40)
    if t < 6:
        opening(frame, t)
    elif t < 16:
        vault_scene(frame, t)
    elif t < 26:
        airtime_scene(frame, t)
    elif t < 36:
        bills_scene(frame, t)
    elif t < 49:
        scheduled_scene(frame, t)
    elif t < 55:
        connected_scene(frame, t)
    else:
        end_scene(frame, t)
    # Cinematic vignette.
    vignette = Image.new("RGBA", (W, H), (0, 0, 0, 0)); vd = ImageDraw.Draw(vignette)
    vd.rectangle((0, 0, W, H), outline=(0, 0, 0, 75), width=26)
    frame.alpha_composite(vignette.filter(ImageFilter.GaussianBlur(18)))
    return frame.convert("RGB")


VOICE = [
    (.7, "Your money should work around your life — not the other way around."),
    (6.8, "With Pulse Vault, set money aside, stay organized, and keep every goal within reach."),
    (16.8, "From everyday essentials like airtime, PulsePay keeps payments simple and fast."),
    (26.8, "Pay your bills directly from your phone, with everything clearly confirmed along the way."),
    (36.8, "Schedule recurring bills ahead of time. When the date arrives, PulsePay takes care of the payment automatically."),
    (49.6, "One app. Everyday payments, organized around you."),
]


async def voices(directory: Path):
    paths = []
    for i, (_, words) in enumerate(VOICE):
        p = directory / f"voice-{i}.mp3"
        await edge_tts.Communicate(words, "en-GB-SoniaNeural", rate="-2%", volume="+5%").save(str(p))
        paths.append(p)
        print(f"Voice {i + 1}/{len(VOICE)}", flush=True)
    return paths


def soundtrack(path: Path):
    rate = 48000
    n = rate * DURATION
    t = np.arange(n, dtype=np.float32) / rate
    # Original understated ambient bed: warm fifths, slow pulse, no sampled music.
    fade = np.minimum(np.clip(t / 2.2, 0, 1), np.clip((DURATION - t) / 3.0, 0, 1))
    bed = (np.sin(2 * np.pi * 82.41 * t) * .032 + np.sin(2 * np.pi * 123.47 * t) * .021 + np.sin(2 * np.pi * 164.81 * t) * .014)
    bed *= (.72 + .28 * np.sin(2 * np.pi * .105 * t)) * fade
    sound = bed
    for when in [6, 16, 26, 36, 49, 55]:
        idx = int(when * rate); length = int(.55 * rate)
        tt = np.arange(length) / rate
        whoosh = np.sin(2 * np.pi * (190 + 620 * tt) * tt) * np.exp(-tt * 7) * .055
        sound[idx:idx + length] += whoosh[: min(length, n - idx)]
    for when in [22.8, 32.7, 42.1, 44.5]:
        idx = int(when * rate); length = int(.38 * rate)
        tt = np.arange(length) / rate
        chime = (np.sin(2 * np.pi * 740 * tt) + .55 * np.sin(2 * np.pi * 1110 * tt)) * np.exp(-tt * 9) * .055
        sound[idx:idx + length] += chime[: min(length, n - idx)]
    stereo = np.stack((sound, sound * .96), axis=1)
    pcm = np.clip(stereo, -.95, .95)
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(2); wav.setsampwidth(2); wav.setframerate(rate)
        wav.writeframes((pcm * 32767).astype("<i2").tobytes())


def mux(video: Path, music: Path, clips: list[Path]):
    ff = imageio_ffmpeg.get_ffmpeg_exe()
    cmd = [ff, "-y", "-i", str(video), "-i", str(music)]
    for clip in clips:
        cmd += ["-i", str(clip)]
    chains = ["[1:a]volume=0.52[music]"]
    for i, (start, _) in enumerate(VOICE):
        chains.append(f"[{i + 2}:a]adelay={round(start * 1000)}:all=1,volume=1.15[v{i}]")
    mix = "[music]" + "".join(f"[v{i}]" for i in range(len(VOICE)))
    chains.append(f"{mix}amix=inputs={len(VOICE) + 1}:duration=first:normalize=0,alimiter=limit=0.94[out]")
    cmd += ["-filter_complex", ";".join(chains), "-map", "0:v", "-map", "[out]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-t", str(DURATION), "-movflags", "+faststart", str(OUTPUT)]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def render():
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="pulsepay-premium-") as name:
        tmp = Path(name)
        silent = tmp / "silent.mp4"
        writer = imageio.get_writer(str(silent), fps=FPS, codec="libx264", quality=7, pixelformat="yuv420p", macro_block_size=None)
        try:
            for no in range(FPS * DURATION):
                writer.append_data(np.asarray(frame_at(no / FPS, no)))
                if no % (FPS * 10) == 0:
                    print(f"Rendered {no // FPS:02d}s/{DURATION}s", flush=True)
        finally:
            writer.close()
        music = tmp / "soundtrack.wav"
        soundtrack(music)
        voice_clips = asyncio.run(voices(tmp))
        mux(silent, music, voice_clips)
    print(f"Wrote {OUTPUT}")


if __name__ == "__main__":
    render()
