"""Generate the branded Windows icon; requires Pillow only when regenerating."""

from PIL import Image, ImageDraw, ImageFilter
from math import hypot
from pathlib import Path

SIZE = 1024
SCALE = SIZE / 256
OUT = Path(__file__).parent


def box(*values):
    return tuple(round(value * SCALE) for value in values)


image = Image.new("RGBA", (SIZE, SIZE))
pixels = image.load()
for y in range(SIZE):
    for x in range(SIZE):
        distance = min(1, hypot(x - SIZE * 0.73, y - SIZE * 0.25) / (SIZE * 0.9))
        pixels[x, y] = (
            round(44 - 25 * distance),
            round(33 - 14 * distance),
            round(45 - 23 * distance),
            255,
        )

corners = Image.new("L", (SIZE, SIZE), 0)
ImageDraw.Draw(corners).rounded_rectangle(box(4, 4, 252, 252), radius=round(54 * SCALE), fill=255)
image.putalpha(corners)

glow = Image.new("RGBA", (SIZE, SIZE))
g = ImageDraw.Draw(glow)
g.ellipse(box(44, 38, 216, 210), fill=(249, 142, 164, 105))
image = Image.alpha_composite(image, glow.filter(ImageFilter.GaussianBlur(26 * SCALE)))

art = ImageDraw.Draw(image)
art.ellipse(box(40, 40, 216, 216), fill="#251c28", outline="#936570", width=round(2 * SCALE))
art.ellipse(box(49, 49, 207, 207), outline="#bb8790", width=round(2 * SCALE))
art.ellipse(box(61, 61, 195, 195), outline="#4f3947", width=round(2 * SCALE))
art.ellipse(box(70, 70, 186, 186), outline="#47333f", width=round(2 * SCALE))
art.ellipse(box(82, 82, 174, 174), fill="#3b2635", outline="#b67a87", width=round(2 * SCALE))

mark = Image.new("RGBA", (SIZE, SIZE))
draw = ImageDraw.Draw(mark)
for x, y, height in ((101, 119, 28), (119, 108, 53), (137, 114, 40), (155, 122, 22)):
    draw.rounded_rectangle(box(x, y, x + 9, y + height), radius=round(4 * SCALE), fill="#f6b2bc")
mark = mark.rotate(12, resample=Image.Resampling.BICUBIC)
image = Image.alpha_composite(image, mark)
ImageDraw.Draw(image).ellipse(box(88, 53, 99, 64), fill="#ffccd1")

image.resize((256, 256), Image.Resampling.LANCZOS).save(OUT / "icon.png")
image.save(
    OUT / "icon.ico",
    format="ICO",
    sizes=[(size, size) for size in (16, 24, 32, 48, 64, 128, 256)],
)
