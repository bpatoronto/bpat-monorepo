"""Draws Cyclic's logo: a tapered swirl that sweeps from dark to light pine, on a BPAT pine tile.

SVG has no sweep (conic) gradient, so the swirl is a few hundred thin slices,
each a slightly lighter colour than the last.

    python3 make_logo.py         # writes logo.svg (rounded app tile) and logo-square.svg (full bleed)

To make the WhatsApp profile photo, render logo-square.svg to a 640x640 PNG,
e.g. with headless Chrome (see README.md).
"""
import math
from pathlib import Path

HERE = Path(__file__).parent
SIZE = 1024
CX = CY = SIZE / 2

# BPAT pine scale, from apps/web/src/index.css
PINE = {100: "#ddedee", 300: "#92c3c5", 400: "#5fa3a7", 500: "#3f8589",
        600: "#276266", 800: "#1e4347", 950: "#0b2123"}

# Swirl geometry. Angles are screen angles: 0 is to the right, clockwise is positive.
R_TAIL, R_HEAD = 348, 292   # the outer edge spirals inward from tail to head
W_MIN, W_MAX = 6, 150       # thickness at the tail and at the head
START = 34                  # the tail starts just below the C's opening on the right
SWEEP = 312                 # and the head ends just above it
SLICES = 360

# Colour along the swirl, tail to head
STOPS = [(0.00, PINE[800]), (0.32, PINE[500]), (0.66, PINE[300]), (0.88, PINE[100]), (1.00, "#ffffff")]


def mix(t):
    for (t0, c0), (t1, c1) in zip(STOPS, STOPS[1:]):
        if t <= t1:
            u = (t - t0) / (t1 - t0)
            a = [int(c0[i:i + 2], 16) for i in (1, 3, 5)]
            b = [int(c1[i:i + 2], 16) for i in (1, 3, 5)]
            return "#%02x%02x%02x" % tuple(round(x + (y - x) * u) for x, y in zip(a, b))
    return STOPS[-1][1]


def width(t):
    return W_MIN + (W_MAX - W_MIN) * (1 - (1 - t) ** 1.7)


def outer_radius(t):
    return R_TAIL + (R_HEAD - R_TAIL) * t ** 1.4


def point(angle, radius):
    a = math.radians(angle)
    return CX + radius * math.cos(a), CY + radius * math.sin(a)


def edges(t):
    angle = START + SWEEP * t
    r = outer_radius(t)
    return point(angle, r), point(angle, r - width(t))


def swirl():
    shapes = []
    for i in range(SLICES):
        t0 = i / SLICES
        t1 = min(1.0, (i + 1.6) / SLICES)   # overlap neighbours slightly so no hairline seams show
        (o0, n0), (o1, n1) = edges(t0), edges(t1)
        pts = " ".join("%.1f,%.1f" % p for p in (o0, o1, n1, n0))
        shapes.append(f'<polygon points="{pts}" fill="{mix((t0 + t1) / 2)}"/>')
    # round cap on the head
    hx, hy = point(START + SWEEP, outer_radius(1.0) - W_MAX / 2)
    shapes.append(f'<circle cx="{hx:.1f}" cy="{hy:.1f}" r="{W_MAX / 2:.1f}" fill="{STOPS[-1][1]}"/>')
    return "\n    ".join(shapes)


def logo(corner_radius):
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{SIZE}" height="{SIZE}" viewBox="0 0 {SIZE} {SIZE}" role="img" aria-label="Cyclic">
  <defs>
    <linearGradient id="tile" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="{PINE[600]}"/>
      <stop offset="1" stop-color="{PINE[950]}"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="{PINE[400]}" stop-opacity="0.35"/>
      <stop offset="1" stop-color="{PINE[400]}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="{SIZE}" height="{SIZE}" rx="{corner_radius}" fill="url(#tile)"/>
  <circle cx="{CX:g}" cy="{CY:g}" r="420" fill="url(#glow)"/>
  <g>
    {swirl()}
  </g>
</svg>
'''


if __name__ == "__main__":
    (HERE / "logo.svg").write_text(logo(corner_radius=232))
    (HERE / "logo-square.svg").write_text(logo(corner_radius=0))
    print("wrote logo.svg and logo-square.svg")
