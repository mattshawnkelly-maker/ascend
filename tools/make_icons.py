#!/usr/bin/env python3
"""Draw the app icons (a readiness ring) into src/public/icons/. Usage: python3 tools/make_icons.py"""
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'public', 'icons')
BG, TRACK, FG = (15, 21, 19, 255), (43, 56, 51, 255), (95, 208, 160, 255)


def icon(size, pad, name, round_corners):
    S = size * 4
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    if round_corners:
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=BG)
    else:
        d.rectangle([0, 0, S, S], fill=BG)
    m = int(S * pad)
    w = int(S * 0.085)
    box = [m, m, S - m, S - m]
    d.arc(box, 0, 360, fill=TRACK, width=w)
    d.arc(box, -90, 190, fill=FG, width=w)
    # round caps
    import math
    r = (S - 2 * m) / 2 - w / 2
    for ang in (-90, 190):
        x, y = S / 2 + r * math.cos(math.radians(ang)), S / 2 + r * math.sin(math.radians(ang))
        d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=FG)
    c = int(S * 0.07)
    d.ellipse([S / 2 - c, S / 2 - c, S / 2 + c, S / 2 + c], fill=FG)
    im.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, name))


os.makedirs(OUT, exist_ok=True)
icon(192, 0.20, 'icon-192.png', True)
icon(512, 0.20, 'icon-512.png', True)
icon(512, 0.27, 'maskable-512.png', False)
icon(180, 0.20, 'apple-touch-icon.png', False)
print('icons written')
