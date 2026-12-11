#!/usr/bin/env python3
"""Genera le icone PWA (nessuna dipendenza oltre Pillow)."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / "icons"
ICONS.mkdir(exist_ok=True)

def font(size):
    for path in ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"):
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()

def make(size, filename, maskable=False):
    img = Image.new("RGB", (size, size), "#0b5d3b")
    d = ImageDraw.Draw(img)
    pad = int(size * (0.20 if maskable else 0.10))
    # Campo stilizzato
    d.rounded_rectangle([pad, pad, size-pad, size-pad], radius=int(size*.12), outline="white", width=max(4, size//42))
    d.line([size//2, pad, size//2, size-pad], fill=(255,255,255), width=max(3, size//64))
    r = int(size*.16)
    d.ellipse([size//2-r, size//2-r, size//2+r, size//2+r], outline="white", width=max(3, size//64))
    # Pallone / lettera F
    f = font(int(size*.34))
    d.text((size//2, size//2), "F", font=f, fill="#ffd94d", anchor="mm", stroke_width=max(1,size//128), stroke_fill="#063d27")
    img.save(ICONS / filename, optimize=True)
    print(filename, size)

make(192, "icon-192.png")
make(512, "icon-512.png")
make(512, "maskable-512.png", maskable=True)
make(180, "apple-touch-icon.png")
