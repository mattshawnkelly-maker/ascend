#!/usr/bin/env python3
"""Home-screen icon: one square source image → every icon file the app uses.
Usage: python3 tools/set_icon.py [brand/icon-source.png]   then ./deploy.sh
Writes src/public/icons/{apple-touch-icon.png (180), icon-192.png, icon-512.png, maskable-512.png (art at 80% on its own
corner colour, so Android's mask never clips it)}. To swap the icon: replace brand/icon-source.png and rerun."""
import os, sys
from PIL import Image

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
src = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'brand', 'icon-source.png')
out = os.path.join(ROOT, 'src', 'public', 'icons')
im = Image.open(src).convert('RGB')
w, h = im.size
s = min(w, h)
im = im.crop(((w - s) // 2, (h - s) // 2, (w - s) // 2 + s, (h - s) // 2 + s))
for size, name in ((180, 'apple-touch-icon.png'), (192, 'icon-192.png'), (512, 'icon-512.png')):
    im.resize((size, size), Image.LANCZOS).save(os.path.join(out, name), optimize=True)
bg = Image.new('RGB', (512, 512), im.getpixel((4, 4)))
inner = im.resize((410, 410), Image.LANCZOS)
bg.paste(inner, (51, 51))
bg.save(os.path.join(out, 'maskable-512.png'), optimize=True)
print('icons written from', src)
