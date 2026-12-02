#!/usr/bin/env python3
"""Regenerate the Muse Publish app icon.

Design: the same blue rounded square + white "M" the app itself shows in
its sidebar, so the desktop shortcut, the taskbar and the app finally show
one mark. A small green check badge sits in the bottom-right corner (a post
going out). No photo detail: at 16x16 the old church/paper-plane picture
turned into an unreadable blue blob.
"""
from PIL import Image, ImageDraw, ImageFont

SIZE = 1024
TOP = (47, 139, 232)      # #2f8be8, app blue
BOTTOM = (23, 102, 208)   # #1766d0, app blue-deep
GREEN = (34, 163, 92)
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"

img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))

# Vertical gradient, then a rounded-square mask.
gradient = Image.new("RGBA", (SIZE, SIZE))
g = ImageDraw.Draw(gradient)
for y in range(SIZE):
    t = y / (SIZE - 1)
    g.line([(0, y), (SIZE, y)], fill=(
        int(TOP[0] + (BOTTOM[0] - TOP[0]) * t),
        int(TOP[1] + (BOTTOM[1] - TOP[1]) * t),
        int(TOP[2] + (BOTTOM[2] - TOP[2]) * t),
        255))
mask = Image.new("L", (SIZE, SIZE), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, SIZE - 1, SIZE - 1], radius=int(SIZE * 0.22), fill=255)
img.paste(gradient, (0, 0), mask)

d = ImageDraw.Draw(img)

# Big white "M", centred, leaving room for the badge at bottom-right.
font = ImageFont.truetype(FONT, int(SIZE * 0.52))
bbox = d.textbbox((0, 0), "M", font=font)
w, h = bbox[2] - bbox[0], bbox[3] - bbox[1]
d.text(((SIZE - w) / 2 - bbox[0] - SIZE * 0.02, (SIZE - h) / 2 - bbox[1] - SIZE * 0.03),
       "M", font=font, fill=(255, 255, 255, 255))

# Green check badge, bottom-right, white ring so it reads on the blue.
cx, cy, r = int(SIZE * 0.80), int(SIZE * 0.80), int(SIZE * 0.155)
d.ellipse([cx - r - 10, cy - r - 10, cx + r + 10, cy + r + 10], fill=(255, 255, 255, 255))
d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=GREEN + (255,))
lw = int(SIZE * 0.045)
d.line([(cx - r * 0.45, cy), (cx - r * 0.08, cy + r * 0.38), (cx + r * 0.5, cy - r * 0.38)],
       fill=(255, 255, 255, 255), width=lw, joint="curve")

img.save("assets/app.png")
img.save("assets/app.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("wrote assets/app.png and assets/app.ico")
