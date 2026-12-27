"""Generate clean Save365 PNG icons using only Python stdlib (no Pillow needed)."""
import os
import struct
import zlib

ASSETS_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "assets")

# Minimal 5x7 pixel font for crisp geometric glyph rendering in PNG icons
GLYPHS = {
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
    "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
    "R": ["11111", "00010", "11111", "00110", "01000", "00100", "00011"],  # stylized ₹
}


def chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def write_png(path: str, width: int, height: int, rgba_bytes: bytes) -> None:
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type 0
        start = y * stride
        raw.extend(rgba_bytes[start : start + stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", ihdr)
    png += chunk(b"IDAT", zlib.compress(bytes(raw), level=9))
    png += chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def in_rounded_rect(x: float, y: float, x0: float, y0: float, x1: float, y1: float, r: float) -> bool:
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    dx = max(x0 + r - x, 0.0, x - (x1 - r))
    dy = max(y0 + r - y, 0.0, y - (y1 - r))
    return (dx * dx + dy * dy) <= r * r


def draw_icon(size: int, maskable: bool = False) -> bytes:
    buf = bytearray(size * size * 4)
    green = (21, 128, 61, 255)      # #15803d
    green_dark = (20, 83, 45, 255)  # #14532d
    green_soft = (34, 152, 78, 255)
    mint = (220, 252, 231, 255)     # #dcfce7
    white = (255, 255, 255, 255)
    transparent = (0, 0, 0, 0)

    corner = 0.0 if maskable else size * 0.21
    cx = size * 0.5
    cy = size * 0.42
    circle_r = size * (0.19 if maskable else 0.22)
    pill_w = size * (0.44 if maskable else 0.48)
    pill_h = size * (0.14 if maskable else 0.15)
    pill_x0 = cx - pill_w / 2
    pill_x1 = cx + pill_w / 2
    pill_y0 = size * (0.65 if maskable else 0.67)
    pill_y1 = pill_y0 + pill_h

    def set_px(px: int, py: int, color):
        if 0 <= px < size and 0 <= py < size:
            idx = (py * size + px) * 4
            buf[idx : idx + 4] = bytes(color)

    for y in range(size):
        for x in range(size):
            if not maskable and not in_rounded_rect(x + 0.5, y + 0.5, 0, 0, size, size, corner):
                set_px(x, y, transparent)
                continue
            dx = (x + 0.5) - cx
            dy = (y + 0.5) - cy
            if dx * dx + dy * dy <= circle_r * circle_r:
                set_px(x, y, green_soft)
            elif in_rounded_rect(x + 0.5, y + 0.5, pill_x0, pill_y0, pill_x1, pill_y1, pill_h / 2):
                set_px(x, y, mint)
            else:
                set_px(x, y, green)

    # Draw stylized crisp ₹ glyph inside circle
    rs = max(2, int(size * (0.032 if maskable else 0.036)))
    gw = 5 * rs
    gh = 7 * rs
    gx0 = int(cx - gw / 2)
    gy0 = int(cy - gh / 2)
    glyph_r = GLYPHS["R"]
    for row_i, row in enumerate(glyph_r):
        for col_i, ch in enumerate(row):
            if ch == "1":
                for dy in range(rs):
                    for dx in range(rs):
                        set_px(gx0 + col_i * rs + dx, gy0 + row_i * rs + dy, white)

    # Draw "365" inside mint pill
    ps = max(2, int(size * (0.012 if maskable else 0.0135)))
    gap = max(2, ps)
    total_w = 3 * 5 * ps + 2 * gap
    tx0 = int(cx - total_w / 2)
    ty0 = int((pill_y0 + pill_y1) / 2 - (7 * ps) / 2)
    for d_idx, digit in enumerate("365"):
        ox = tx0 + d_idx * (5 * ps + gap)
        for row_i, row in enumerate(GLYPHS[digit]):
            for col_i, ch in enumerate(row):
                if ch == "1":
                    for dy in range(ps):
                        for dx in range(ps):
                            set_px(ox + col_i * ps + dx, ty0 + row_i * ps + dy, green_dark)

    return bytes(buf)


def main():
    os.makedirs(ASSETS_DIR, exist_ok=True)
    for fname, size, maskable in [
        ("icon-192.png", 192, False),
        ("icon-512.png", 512, False),
        ("icon-maskable-512.png", 512, True),
    ]:
        data = draw_icon(size, maskable=maskable)
        out = os.path.join(ASSETS_DIR, fname)
        write_png(out, size, size, data)
        print(f"Generated {out} ({os.path.getsize(out)} bytes)")


if __name__ == "__main__":
    main()
