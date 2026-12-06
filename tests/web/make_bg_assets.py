import os, sys
from PIL import Image, ImageDraw
out = sys.argv[1]
def grad(w, h):
    im = Image.new("RGB", (w, h))
    d = ImageDraw.Draw(im)
    for x in range(0, w, 8):
        c = int(20 + 60 * x / w)
        d.rectangle([x, 0, x + 8, h], fill=(c // 3, c // 2, c))
    d.ellipse([w * 0.6, h * 0.1, w * 0.95, h * 0.7], fill=(120, 40, 160))
    return im
grad(1920, 1080).save(os.path.join(out, "ok_1920x1080.png"))
grad(2560, 1440).save(os.path.join(out, "ok_2560x1440.jpg"), quality=85)
grad(1280, 720).save(os.path.join(out, "small_1280x720.png"))
grad(1920, 1440).save(os.path.join(out, "ratio_4x3.png"))
grad(1920, 1080).save(os.path.join(out, "anim.gif"))
Image.frombytes("RGB", (3840, 2160), os.urandom(3840 * 2160 * 3)).save(os.path.join(out, "heavy_noise.png"))
open(os.path.join(out, "fake.png"), "wb").write(b"this is not an image" * 100)
for f in sorted(os.listdir(out)):
    print(f, os.path.getsize(os.path.join(out, f)))
