#!/usr/bin/env python3
"""Generate the extension's PNG icons (blue rounded square, white download arrow).

Pure standard library, so it runs anywhere: python3 tools/make-icons.py
"""
import os
import struct
import zlib

BLUE = (0, 112, 224)
WHITE = (255, 255, 255)
SS = 4  # supersampling factor for anti-aliasing


def inside_rounded_square(x, y, r=0.2):
    # Coordinates in 0..1. Rounded square with corner radius r.
    cx = min(max(x, r), 1 - r)
    cy = min(max(y, r), 1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def inside_arrow(x, y):
    # Shaft
    if 0.42 <= x <= 0.58 and 0.18 <= y <= 0.52:
        return True
    # Head: triangle pointing down, tip at (0.5, 0.70)
    if 0.44 <= y <= 0.70:
        half = (0.70 - y) / (0.70 - 0.44) * 0.22
        if abs(x - 0.5) <= half:
            return True
    # Tray at the bottom
    if 0.76 <= y <= 0.84 and 0.22 <= x <= 0.78:
        return True
    return False


def render(size):
    rows = []
    n = size * SS
    for py in range(size):
        row = bytearray([0])  # filter type 0
        for px in range(size):
            bg = fg = 0
            for sy in range(SS):
                for sx in range(SS):
                    x = (px * SS + sx + 0.5) / n
                    y = (py * SS + sy + 0.5) / n
                    if inside_rounded_square(x, y):
                        if inside_arrow(x, y):
                            fg += 1
                        else:
                            bg += 1
            total = SS * SS
            a = (bg + fg) / total
            if a == 0:
                row += bytes((0, 0, 0, 0))
                continue
            t = fg / (bg + fg)
            rgb = [round(BLUE[i] * (1 - t) + WHITE[i] * t) for i in range(3)]
            row += bytes((*rgb, round(a * 255)))
        rows.append(bytes(row))
    return b"".join(rows)


def png(size, raw):
    def chunk(kind, data):
        c = kind + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


if __name__ == "__main__":
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
    os.makedirs(out, exist_ok=True)
    for s in (16, 32, 48, 128):
        with open(os.path.join(out, f"icon{s}.png"), "wb") as f:
            f.write(png(s, render(s)))
        print(f"icons/icon{s}.png")
