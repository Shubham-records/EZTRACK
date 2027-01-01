"""Create a simple sample bill PNG in memory using Pillow."""

import io

from PIL import Image, ImageDraw


def create_sample_bill_png() -> bytes:
    """Return PNG bytes for a simple sample bill image."""
    img = Image.new("RGB", (600, 360), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)

    draw.rectangle([0, 0, 600, 64], fill=(24, 24, 27))
    draw.text((24, 24), "EZTRACK Sample Bill", fill=(255, 255, 255))

    lines = [
        "Gym: Iron Core Gym",
        "Member: Rahul Sharma",
        "Bill: EZT-1042",
        "Total: Rs 3000",
        "Paid: Rs 2000",
        "Balance: Rs 1000",
    ]
    y = 92
    for line in lines:
        draw.text((24, y), line, fill=(24, 24, 27))
        y += 34

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()
