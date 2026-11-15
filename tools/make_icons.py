"""Genere les icones PNG de Duo (ecran d'accueil du telephone).

Python pur, sans dependance. A relancer seulement si le logo change :
    python tools/make_icons.py
"""

import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "app"

CORAL = (255, 86, 72)
INK = (27, 21, 48)
CREAM = (255, 246, 238)
SAMPLES = 3  # sur-echantillonnage pour des bords lisses


def colour_at(x, y):
    """Couleur du logo au point (x, y), en coordonnees 0..96."""
    ring = ((x - 59) ** 2 + (y - 48) ** 2) ** 0.5
    if 14 <= ring <= 20:
        return CREAM
    if (x - 37) ** 2 + (y - 48) ** 2 <= 20**2:
        return INK
    return CORAL


def render(size):
    rows = []
    step = 96 / size
    for py in range(size):
        row = bytearray([0])  # filtre PNG "aucun"
        for px in range(size):
            r = g = b = 0
            for sy in range(SAMPLES):
                for sx in range(SAMPLES):
                    c = colour_at((px + (sx + 0.5) / SAMPLES) * step, (py + (sy + 0.5) / SAMPLES) * step)
                    r += c[0]
                    g += c[1]
                    b += c[2]
            n = SAMPLES * SAMPLES
            row += bytes((r // n, g // n, b // n))
        rows.append(bytes(row))
    return b"".join(rows)


def chunk(kind, data):
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


def write_png(path, size):
    header = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)  # RVB 8 bits
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(render(size), 9)) + chunk(b"IEND", b"")
    path.write_bytes(png)
    print(f"{path.name}: {len(png)} octets")


if __name__ == "__main__":
    for size in (180, 192, 512):
        write_png(OUT / f"icon-{size}.png", size)
