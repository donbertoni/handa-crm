from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parents[1]
image = Image.new("RGB", (1024, 1024), "#195b40")
draw = ImageDraw.Draw(image)
for radius, width in [(308, 10), (276, 6)]:
    draw.ellipse((512-radius, 512-radius, 512+radius, 512+radius), outline="#72b693", width=width)

cream = "#ecfff2"
points = [(476, 622), (476, 360), (662, 310), (662, 566)]
draw.line(points, fill=cream, width=42, joint="curve")
for x, y in points:
    draw.ellipse((x-21, y-21, x+21, y+21), fill=cream)
for x, y in [(420, 626), (606, 570)]:
    note = Image.new("RGBA", (200, 200))
    ImageDraw.Draw(note).ellipse((24, 48, 176, 152), fill=cream)
    note = note.rotate(18, resample=Image.Resampling.BICUBIC)
    image.paste(note, (x-100, y-100), note)
for size in (192, 512):
    image.resize((size, size), Image.Resampling.LANCZOS).save(root / "public" / f"icon-{size}.png", optimize=True)
