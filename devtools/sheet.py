# Lays every shot of a look run side by side with its step label: sheet.py list.json out.png
import json, sys
from PIL import Image, ImageDraw, ImageFont

items = json.load(open(sys.argv[1]))
H = 760
thumbs = []
for it in items:
    im = Image.open(it["file"]).convert("RGB")
    im = im.resize((max(1, round(im.width * H / im.height)), H))
    thumbs.append((im, it["label"]))
cols = min(len(thumbs), 5 if thumbs[0][0].width < thumbs[0][0].height else 2)
rows = (len(thumbs) + cols - 1) // cols
cw = max(t.width for t, _ in thumbs) + 16
ch = H + 44
sheet = Image.new("RGB", (cols * cw + 16, rows * ch + 16), (238, 232, 226))
draw = ImageDraw.Draw(sheet)
try:
    font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 20)
except OSError:
    font = ImageFont.load_default()
for i, (im, label) in enumerate(thumbs):
    x, y = 16 + (i % cols) * cw, 16 + (i // cols) * ch
    draw.text((x, y), f"{i + 1}. {label}"[:48], fill=(40, 30, 30), font=font)
    sheet.paste(im, (x, y + 30))
sheet.save(sys.argv[2])
