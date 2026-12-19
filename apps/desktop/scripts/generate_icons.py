#!/usr/bin/env python3
"""Generate Berth desktop icons (PNG, ICO, ICNS) with no third-party modules.

The artwork matches the Berth mark: a dark teal rounded tile with a coral sail,
a smaller teal sail and a white wave. Rendering uses supersampling so edges are
smooth without an image library.
"""
import math
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, "..", "src-tauri", "icons"))


def lerp(a, b, t):
    return a + (b - a) * t


def hex_rgb(value):
    value = value.lstrip("#")
    return (int(value[0:2], 16), int(value[2:4], 16), int(value[4:6], 16))


def blend(base, color, alpha):
    return (
        base[0] + (color[0] - base[0]) * alpha,
        base[1] + (color[1] - base[1]) * alpha,
        base[2] + (color[2] - base[2]) * alpha,
    )


BG_START = hex_rgb("#0f2d3a")
BG_END = hex_rgb("#06121a")
SHELL_DECK = hex_rgb("#143c4c")
CORAL_TOP = hex_rgb("#ff9d82")
CORAL_BOTTOM = hex_rgb("#ff6842")
TEAL_TOP = hex_rgb("#6fe4d8")
TEAL_BOTTOM = hex_rgb("#3fc3b7")
WHITE = hex_rgb("#e9f1f4")
WAVE2 = hex_rgb("#57d3c8")


def in_rounded_rect(x, y, size, radius):
    if x < 0 or y < 0 or x > size or y > size:
        return False
    inner = size - radius
    if x > radius and x < inner and y > radius and y < inner:
        return True
    cx = min(max(x, radius), inner)
    cy = min(max(y, radius), inner)
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius


def sample(u, v, bleed, content_scale):
    """Return (r, g, b, a) for one sample in 64x64 viewBox units."""
    # Tile background (rounded for normal icons, full bleed for maskable).
    if not bleed and not in_rounded_rect(u, v, 64.0, 15.0):
        return (0.0, 0.0, 0.0, 0.0)
    t = max(0.0, min(1.0, (u + v) / 128.0))
    color = (
        lerp(BG_START[0], BG_END[0], t),
        lerp(BG_START[1], BG_END[1], t),
        lerp(BG_START[2], BG_END[2], t),
    )
    if bleed:
        # Soft deck glow behind the mark keeps the maskable icon from looking flat.
        d = math.hypot(u - 32.0, v - 34.0) / 34.0
        if d < 1.0:
            color = blend(color, SHELL_DECK, (1.0 - d) * 0.55)

    # Content coordinates: maskable icons keep the mark inside the safe zone.
    cu = (u - 32.0) / content_scale + 32.0
    cv = (v - 32.0) / content_scale + 32.0

    # Main coral sail.
    if 12.0 <= cv <= 36.0:
        edge = 31.0 + 15.0 * (math.sin(min(1.0, (cv - 12.0) / 24.0) * math.pi / 2.0) ** 0.9)
        if 31.0 <= cu <= edge:
            st = (cv - 12.0) / 24.0
            color = (lerp(CORAL_TOP[0], CORAL_BOTTOM[0], st), lerp(CORAL_TOP[1], CORAL_BOTTOM[1], st), lerp(CORAL_TOP[2], CORAL_BOTTOM[2], st))

    # Smaller teal sail.
    if 19.0 <= cv <= 36.0:
        edge = 28.0 - 11.0 * (math.sin(min(1.0, (cv - 19.0) / 17.0) * math.pi / 2.0) ** 0.85)
        if edge <= cu <= 28.0:
            st = (cv - 19.0) / 17.0
            color = (lerp(TEAL_TOP[0], TEAL_BOTTOM[0], st), lerp(TEAL_TOP[1], TEAL_BOTTOM[1], st), lerp(TEAL_TOP[2], TEAL_BOTTOM[2], st))

    # Mast line between the sails and under the main sail.
    if 36.0 <= cv <= 41.0 and 29.6 <= cu <= 31.4:
        color = blend(color, WHITE, 0.85)

    # Main wave.
    if 11.5 <= cu <= 54.5:
        y = 43.0 + 1.8 * math.sin((cu - 11.5) / 24.0 * 2.0 * math.pi)
        d = abs(cv - y)
        half = 1.5
        if d <= half:
            color = blend(color, WHITE, min(1.0, (half - d) / 0.45))

    # Second, thinner wave.
    if 14.5 <= cu <= 49.5:
        y = 51.0 + 1.4 * math.sin((cu - 14.5) / 16.5 * 2.0 * math.pi)
        d = abs(cv - y)
        half = 1.15
        if d <= half:
            color = blend(color, WAVE2, min(1.0, (half - d) / 0.4) * 0.9)

    return (color[0], color[1], color[2], 255.0)


def render(size, bleed=False, content_scale=1.0):
    ss = 4 if size <= 64 else (3 if size <= 256 else 2)
    inv = 1.0 / (ss * ss)
    rows = []
    for py in range(size):
        row = bytearray()
        for px in range(size):
            r = g = b = a = 0.0
            for sy in range(ss):
                v = (py + (sy + 0.5) / ss) / size * 64.0
                for sx in range(ss):
                    u = (px + (sx + 0.5) / ss) / size * 64.0
                    cr, cg, cb, ca = sample(u, v, bleed, content_scale)
                    r += cr * ca
                    g += cg * ca
                    b += cb * ca
                    a += ca
            if a > 0:
                row += bytes((int(round(r / a)), int(round(g / a)), int(round(b / a)), int(round(a * inv))))
            else:
                row += b"\x00\x00\x00\x00"
        rows.append(bytes(row))
    return rows


def png_bytes(size, rows):
    raw = b"".join(b"\x00" + row for row in rows)

    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def write_png(name, size, rows):
    path = os.path.join(OUT, name)
    with open(path, "wb") as handle:
        handle.write(png_bytes(size, rows))
    return path


def write_ico(name, entries):
    # entries: list of (size, png_bytes)
    header = struct.pack("<HHH", 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    directory = b""
    data = b""
    for size, blob in entries:
        dim = 0 if size >= 256 else size
        directory += struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(blob), offset)
        offset += len(blob)
        data += blob
    with open(os.path.join(OUT, name), "wb") as handle:
        handle.write(header + directory + data)


def write_icns(name, chunks):
    body = b""
    for kind, blob in chunks:
        body += kind + struct.pack(">I", len(blob) + 8) + blob
    with open(os.path.join(OUT, name), "wb") as handle:
        handle.write(b"icns" + struct.pack(">I", len(body) + 8) + body)


def main():
    os.makedirs(OUT, exist_ok=True)
    cache = {}

    def icon(size, bleed=False, scale=1.0):
        key = (size, bleed, scale)
        if key not in cache:
            cache[key] = png_bytes(size, render(size, bleed, scale))
        return cache[key]

    write_png("32x32.png", 32, render(32))
    icon_128 = icon(128)
    with open(os.path.join(OUT, "128x128.png"), "wb") as handle:
        handle.write(icon_128)
    with open(os.path.join(OUT, "128x128@2x.png"), "wb") as handle:
        handle.write(icon(256))
    with open(os.path.join(OUT, "icon.png"), "wb") as handle:
        handle.write(icon(512))
    with open(os.path.join(OUT, "icon-maskable-512.png"), "wb") as handle:
        handle.write(icon(512, bleed=True, scale=0.76))
    write_ico(
        "icon.ico",
        [(16, icon(16)), (32, icon(32)), (48, icon(48)), (256, icon(256))],
    )
    write_icns(
        "icon.icns",
        [
            (b"ic11", icon(32)),
            (b"ic12", icon(64)),
            (b"ic07", icon(128)),
            (b"ic13", icon(256)),
            (b"ic08", icon(256)),
            (b"ic14", icon(512)),
            (b"ic09", icon(512)),
        ],
    )
    for entry in sorted(os.listdir(OUT)):
        path = os.path.join(OUT, entry)
        print(f"{entry:28s} {os.path.getsize(path):>8d} bytes")


if __name__ == "__main__":
    main()
