"""Builds Cyclic.icon, Cyclic's Liquid Glass app icon, for Apple's Icon Composer.

The design is one glass loop split into three swoops by three spiral cuts. Each cut
leaves the inner hole along its edge, spirals outwards, and joins the outer rim along
its edge, so the cuts become the edges and every swoop tapers to a point at both ends.
Inside the loop, eight hairline spokes are laced at a tangent, like a bike wheel.
The background is one solid pine colour. Icon Composer adds all the glass effects.

    pip install shapely
    python3 make_icon.py            # writes Cyclic.icon next to this file

Open Cyclic.icon in Icon Composer to see it, or export PNGs with its ictool (see README.md).
"""
import json
import math
import shutil
from pathlib import Path

from shapely.geometry import LineString, Point
from shapely.ops import unary_union

OUT = Path(__file__).parent / "Cyclic.icon"
CX = CY = 512                      # Icon Composer's canvas is 1024 x 1024

# The loop
R_IN, R_OUT = 176, 392             # inner hole and outer rim
GAP = 30                           # width of each cut
SWEEP = 190                        # degrees each cut travels around the loop
ROT = -90                          # where the first cut starts (straight up)

# The spokes
SPOKES = 8
SPOKE_IN, SPOKE_OUT = 18, 148      # each spoke leaves a circle this big at a tangent and ends here
SPOKE_W = 2.2
SPOKE_OPACITY = 0.5
SPOKE_ROT = 15

BACKGROUND = "extended-srgb:0.09000,0.29000,0.27000,1.00000"            # solid pine
SWOOP_COLOURS = ["#c4f3e1", "#a3e4cb", "#e6fdf3"]                       # three mints
SWOOP_DARK = [                     # dark mode turns glass murky, so keep the swoops light there
    "extended-srgb:0.80000,0.97000,0.90000,1.00000",
    "extended-srgb:0.68000,0.93000,0.83000,1.00000",
    "extended-srgb:0.93000,1.00000,0.97000,1.00000",
]


def cut_line(k):
    """Centre line of cut k, extended a little past both edges so its ends fall outside the loop."""
    a = R_IN - GAP / 2             # here the cut's outer side lies on the hole's edge
    b = R_OUT + GAP / 2            # here the cut's inner side lies on the rim
    pts = []
    for i in range(-40, 241):
        s = i / 200
        if s < 0:
            r = a + 80 * s                                   # dip into the hole
        elif s > 1:
            r = b + 80 * (s - 1)                             # run out past the rim
        else:
            r = a + (b - a) * (3 * s * s - 2 * s ** 3)       # smoothstep: level at both edges
        th = math.radians(ROT + 120 * k + SWEEP * s)
        pts.append((CX + r * math.cos(th), CY + r * math.sin(th)))
    return LineString(pts)


def swoops():
    """The loop minus the three cuts: three swoops, in order around the loop."""
    centre = Point(CX, CY)
    loop = centre.buffer(R_OUT, quad_segs=256).difference(centre.buffer(R_IN, quad_segs=256))
    cuts = unary_union([cut_line(k).buffer(GAP / 2, cap_style="flat", quad_segs=32) for k in range(3)])
    parts = [g for g in loop.difference(cuts).geoms if g.area > 6000]     # drop specks
    assert len(parts) == 3, f"expected 3 swoops, got {len(parts)}"
    return sorted(parts, key=lambda g: (math.degrees(math.atan2(g.centroid.y - CY, g.centroid.x - CX)) - ROT) % 360)


def spoke(k):
    a = math.radians(360 * k / SPOKES + SPOKE_ROT)
    c, s = math.cos(a), math.sin(a)
    x0, y0 = CX + SPOKE_IN * c, CY + SPOKE_IN * s
    t = math.sqrt(SPOKE_OUT ** 2 - SPOKE_IN ** 2)          # along the tangent, clockwise like the swoops
    return f"M {x0:.1f} {y0:.1f} L {x0 - t * s:.1f} {y0 + t * c:.1f}"


def svg(body):
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">\n{body}\n</svg>\n'


def main():
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "Assets").mkdir(parents=True)

    layers = []
    for k, part in enumerate(swoops()):
        name = f"swoop-{k + 1}"
        d = "M " + " L ".join(f"{x:.1f} {y:.1f}" for x, y in part.exterior.coords) + " Z"
        (OUT / "Assets" / f"{name}.svg").write_text(svg(f'  <path d="{d}" fill="{SWOOP_COLOURS[k]}"/>'))
        layers.append({"name": name, "image-name": f"{name}.svg", "glass": True,
                       "fill-specializations": [{"appearance": "dark", "value": {"solid": SWOOP_DARK[k]}}]})

    lines = [f'  <path d="{spoke(k)}" fill="none" stroke="#ffffff" stroke-width="{SPOKE_W}" stroke-linecap="round"/>'
             for k in range(SPOKES)]
    (OUT / "Assets" / "spokes.svg").write_text(svg("\n".join(lines)))

    icon = {
        "fill": {"solid": BACKGROUND},
        "groups": [
            {"name": "Loop", "layers": layers,
             "shadow": {"kind": "neutral", "opacity": 0.5}, "translucency": {"enabled": True, "value": 0.6}, "specular": True},
            {"name": "Spokes", "layers": [{"name": "spokes", "image-name": "spokes.svg", "glass": True, "opacity": SPOKE_OPACITY}],
             "shadow": {"kind": "neutral", "opacity": 0.3}, "translucency": {"enabled": True, "value": 0.55}, "specular": True},
        ],
        "supported-platforms": {"circles": ["watchOS"], "squares": "shared"},
    }
    # The same layout Icon Composer saves, so opening and saving it there doesn't churn the diff
    (OUT / "icon.json").write_text(json.dumps(icon, indent=2, sort_keys=True, separators=(",", " : ")))
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
