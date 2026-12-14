from PIL import Image, ImageDraw, ImageFont
from pathlib import Path

output = Path(__file__).resolve().parent.parent / "apps" / "desktop" / "src-tauri" / "icons"
output.mkdir(parents=True, exist_ok=True)
size = 512
canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
draw = ImageDraw.Draw(canvas)
draw.rounded_rectangle((12, 12, size - 12, size - 12), radius=118, fill="#C82432")
font = ImageFont.truetype("C:/Windows/Fonts/arialbd.ttf", 358)
bbox = draw.textbbox((0, 0), "K", font=font)
w = bbox[2] - bbox[0]
h = bbox[3] - bbox[1]
draw.text(((size - w) / 2 - bbox[0], (size - h) / 2 - bbox[1] - 3), "K", fill="white", font=font)
canvas.save(output / "icon.png")
canvas.save(output / "icon.ico", sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("kutter icons:", list(p.name for p in output.iterdir()))
