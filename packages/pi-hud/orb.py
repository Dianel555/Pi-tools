"""Circular HUD geometry, docking, and summary presentation."""

import colorsys
import math
import os
from dataclasses import dataclass
from functools import lru_cache
from typing import Optional

from i18n import translate
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

ORB_SIZE = 50
RENDER_SCALE = 6
ORB_MARGIN = 10
DOCK_THRESHOLD = 8
POPUP_GAP = 8
CHROME = "#010203"
RING_LAYOUT = (
    (0.009, 0.108, "ctx", ("#7ccbd9", "#b7afe7", "#eaa5ce", "#b9aae5", "#7ccbd9")),
    (0.117, 0.096, "cache", ("#56b977", "#e5bf42", "#de6664")),
)
FLOW_SPEEDS = (81.6, 78.72)  # Degrees/second, not laps/second of a varying arc.


def mix_color(start, end, amount):
    """Blend two #RRGGBB colors. Amount 0 returns start and 1 returns end."""
    amount = max(0.0, min(1.0, float(amount)))
    left = tuple(int(start[index:index + 2], 16) for index in (1, 3, 5))
    right = tuple(int(end[index:index + 2], 16) for index in (1, 3, 5))
    mixed = tuple(round(left[index] + (right[index] - left[index]) * amount) for index in range(3))
    return "#" + "".join(f"{channel:02x}" for channel in mixed)


LOGO_VIEWBOX = 800
LOGO_INK = (165.29, 165.29, 634.72, 634.72)
LOGO_PATHS = (
    ("#F09082", ((165.29, 165.29), (517.36, 165.29), (517.36, 400), (400, 400), (400, 282.65), (165.29, 282.65))),
    ("#4D9ABF", ((165.29, 282.65), (282.65, 282.65), (282.65, 400), (400, 400), (400, 517.36), (282.65, 517.36), (282.65, 634.72), (165.29, 634.72))),
    ("#F1BE58", ((517.36, 400), (634.72, 400), (634.72, 634.72), (517.36, 634.72))),
)


def clamp_percent(value):
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return max(0.0, min(100.0, value)) if math.isfinite(value) else None


def orb_state(data):
    data = data if isinstance(data, dict) else {}
    if data.get("agent_active") and data.get("command"):
        return "running"
    if data.get("agent_active"):
        return "thinking"
    return "idle"


def dock_edge(x, y, width, height, rectangles, threshold=DOCK_THRESHOLD):
    """Return the nearest screen edge within the docking threshold."""
    if not rectangles:
        return None
    candidates = []
    for left, top, right, bottom in rectangles:
        if y >= bottom or y + height <= top or x >= right or x + width <= left:
            continue
        distances = {
            "left": x - left,
            "right": right - (x + width),
            "top": y - top,
            "bottom": bottom - (y + height),
        }
        edge, distance = min(distances.items(), key=lambda item: item[1])
        if distance <= threshold:
            candidates.append((distance, edge, (left, top, right, bottom)))
    if not candidates:
        return None
    return min(candidates, key=lambda item: item[0])[1:]


def docked_geometry(edge, rectangle, size=ORB_SIZE, revealed=False, margin=ORB_MARGIN, anchor=None):
    """Place a circle halfway off the requested edge without recentering it."""
    left, top, right, bottom = rectangle
    anchor_x, anchor_y = anchor or (left, top)
    hidden = 0 if revealed else size // 2
    if edge == "left":
        x, y = left - hidden, anchor_y
    elif edge == "right":
        x, y = right - size + hidden, anchor_y
    elif edge == "top":
        x, y = anchor_x, top - hidden
    else:
        x, y = anchor_x, bottom - size + hidden
    if edge in ("top", "bottom"):
        x = min(max(x, left + margin), right - size - margin)
    else:
        y = min(max(y, top + margin), bottom - size - margin)
    return int(x), int(y), size, size


def popup_geometry(edge, orb, popup_width, popup_height, rectangle):
    """Place the summary beside the orb, never over its visible face."""
    x, y, size, _height = orb
    left, top, right, bottom = rectangle
    gap = POPUP_GAP
    candidates = []
    if edge != "right" and x + size + gap + popup_width <= right - ORB_MARGIN:
        candidates.append((x + size + gap, y + (size - popup_height) // 2))
    if edge != "left" and x - gap - popup_width >= left + ORB_MARGIN:
        candidates.append((x - popup_width - gap, y + (size - popup_height) // 2))
    if edge != "bottom" and y + size + gap + popup_height <= bottom - ORB_MARGIN:
        candidates.append((x + (size - popup_width) // 2, y + size + gap))
    if edge != "top" and y - gap - popup_height >= top + ORB_MARGIN:
        candidates.append((x + (size - popup_width) // 2, y - popup_height - gap))
    if not candidates:
        candidates.append((right - popup_width - ORB_MARGIN, bottom - popup_height - ORB_MARGIN))
    px, py = candidates[0]
    px = min(max(px, left + ORB_MARGIN), right - popup_width - ORB_MARGIN)
    py = min(max(py, top + ORB_MARGIN), bottom - popup_height - ORB_MARGIN)
    return int(px), int(py), int(popup_width), int(popup_height)


def logo_polygons(bounds):
    """Scale the official Pi mark to fill the target bounds exactly."""
    left, top, right, bottom = bounds
    ink_left, ink_top, ink_right, ink_bottom = LOGO_INK
    span = ink_right - ink_left
    width, height = right - left, bottom - top

    def point(x, y):
        return left + (x - ink_left) / span * width, top + (y - ink_top) / span * height

    return tuple(
        (color, tuple(coord for vertex in path for coord in point(*vertex)))
        for color, path in LOGO_PATHS
    )


def summary_segments(data, language="en"):
    """Return one summary line without the current command."""
    data = data if isinstance(data, dict) else {}
    tokens = data.get("tokens") if isinstance(data.get("tokens"), dict) else {}
    provider = data.get("provider") or "—"
    segments = [("🧠 ", "brain"), (provider, "prov")]
    if data.get("auth_ok"):
        segments.append((" 🔒", "lock"))
    segments.extend((
        ("  ·  ", "sep"), (data.get("model") or "—", "model"),
        ("  ·  ", "sep"), (data.get("thinking") or "—", "think"),
        ("  │  ", "sep"), (f"{translate(language, 'input')} {_compact(tokens.get('in'))}  {translate(language, 'output')} {_compact(tokens.get('out'))}", "tokens"),
        ("  │  ", "sep"), (f"{translate(language, 'cache')} {_percent(tokens.get('hit_rate'))}", "cache"),
        ("  │  ", "sep"), (f"{translate(language, 'context')} {_percent(tokens.get('ctx_pct'))}", "ctx"),
        ("  │  ", "sep"),
        (f"{_money(tokens.get('cost'))} {translate(language, 'pi')}  ·  {_money(tokens.get('subagents_cost'))} {translate(language, 'subagents')}", "cost"),
    ))
    return tuple(segments)


@dataclass(frozen=True)
class MotionFrame:
    elapsed: Optional[float]
    hover: float
    press: float
    animate: bool


class OrbMotion:
    """Time-based motion, independent of Tk callbacks and collection frequency."""

    def __init__(self):
        self.last = None
        self.started = None
        self.hover = self.press = 0.0
        self.targets = (False, False)

    def sample(self, now, state, hovered=False, pressed=False, reduced=False,
               has_progress=True):
        dt = max(0.0, now - self.last) if self.last is not None else 0.0
        targets = (hovered, pressed)
        if targets != self.targets:
            # Idle has no frame loop; its elapsed time is not interaction time.
            dt = min(dt, 1 / 30)
        self.targets = targets
        self.last = now
        amount = 1.0 if reduced else 1 - math.exp(-dt / 0.09)

        def approach(value, target):
            value += (target - value) * amount
            return float(target) if abs(target - value) < .005 else value

        self.hover = approach(self.hover, int(hovered))
        self.press = approach(self.press, int(pressed))
        active = state != "idle" and has_progress and not reduced
        if not active:
            self.started = None
        elif self.started is None:
            self.started = now
        elapsed = max(0.0, now - self.started) if active else None
        settling = self.hover != int(hovered) or self.press != int(pressed)
        return MotionFrame(elapsed, self.hover, self.press, not reduced and (active or settling))


def render_orb(face, ctx_pct, hit_pct, palette, output=None, elapsed=None,
               hover=0.0, pressed=0.0, state="idle"):
    """Straight-alpha artwork; only the filled progress bands carry activity light."""
    output = output or physical_size()
    bg = palette.get("bg", face)
    image = Image.new("RGB", (output, output), bg)
    sheen, core, silhouette = _masks(output)
    image.paste("#ffffff", mask=sheen.point(lambda value: round(value * .16 * hover)))
    image.paste("#172234", mask=core.point(lambda value: round(value * .12 * pressed)))
    values = (clamp_percent(ctx_pct), clamp_percent(hit_pct))
    rings = _ring_layer(output, bg, *values)
    image.paste(rings, mask=rings.getchannel("A"))
    if state != "idle" and elapsed is not None:
        for index, value in enumerate(values):
            if not value:
                continue
            mask = _flow_mask(output, index, value, elapsed)
            light = Image.composite(_light_field(output, index), Image.new("RGB", image.size), mask)
            image = ImageChops.screen(image, light)
    mark = _mark_layer(output)
    image.paste(mark, mask=mark.getchannel("A"))
    image = image.convert("RGBA")
    image.putalpha(silhouette)
    return image


@lru_cache(maxsize=8)
def _masks(output):
    size = output * RENDER_SCALE
    core = Image.new("L", (size, size))
    draw = ImageDraw.Draw(core)
    inset = size * .235
    draw.ellipse((inset, inset, size - 1 - inset, size - 1 - inset), fill=255)
    core = core.resize((output, output), Image.Resampling.LANCZOS)
    sheen = Image.new("L", (output, output))
    ImageDraw.Draw(sheen).ellipse((output * .19, output * .16, output * .61, output * .47), fill=255)
    sheen = ImageChops.multiply(sheen.filter(ImageFilter.GaussianBlur(output * .10)), core)
    silhouette = Image.new("L", (size, size))
    margin = size * .006
    ImageDraw.Draw(silhouette).ellipse((margin, margin, size - 1 - margin, size - 1 - margin), fill=255)
    silhouette = silhouette.resize((output, output), Image.Resampling.LANCZOS)
    return sheen, core, silhouette


@lru_cache(maxsize=16)
def _ring_layer(output, bg, ctx_pct, hit_pct):
    size = output * RENDER_SCALE
    image = Image.new("RGBA", (size, size))
    draw = ImageDraw.Draw(image)
    light = sum(_rgba(bg)) > 500
    values = {"ctx": ctx_pct, "cache": hit_pct}
    for (radius, width), (_inset, _width, key, stages) in zip(_ring_geometry(size), RING_LAYOUT):
        track = mix_color(bg, "#66758e" if light else "#b4c2dc", .18)
        _ring(draw, size, radius, width, 100, (track,) * 3, False)
        _ring(draw, size, radius, width, values[key], stages, True)
    return image.resize((output, output), Image.Resampling.LANCZOS)


@lru_cache(maxsize=8)
def _mark_layer(output):
    size = output * RENDER_SCALE
    image = Image.new("RGBA", (size, size))
    draw = ImageDraw.Draw(image)
    center = (size - 1) / 2
    half = size * (25.7 / 67) / 2
    for color, points in logo_polygons((center - half, center - half, center + half, center + half)):
        draw.polygon(points, fill=color)
    return image.resize((output, output), Image.Resampling.LANCZOS)


def physical_size(window=None):
    """50 design points -> Tk pixels; use this same size for window AND image."""
    import tkinter as tk
    try:
        root = window if window is not None else tk._default_root
        scaling = root.tk.call("tk", "scaling") if root is not None else 1.0
        return max(ORB_SIZE, int(round(ORB_SIZE * float(scaling))))
    except (AttributeError, tk.TclError, TypeError, ValueError):
        return ORB_SIZE


def _ring_geometry(size):
    widths = tuple(round(size * layout[1]) for layout in RING_LAYOUT)
    outer = size * .491 - widths[0] / 2
    inner = outer - sum(widths) / 2
    return (outer, widths[0]), (inner, widths[1])


def _point(size, radius, angle):
    theta = math.radians(angle - 90)
    center = (size - 1) / 2
    return center + radius * math.cos(theta), center + radius * math.sin(theta)


def _sector(draw, size, radius, width, low, high, color):
    half = width / 2
    draw.polygon((_point(size, radius-half, low), _point(size, radius+half, low),
                  _point(size, radius+half, high), _point(size, radius-half, high)), fill=color)


def _ring(draw, size, radius, width, percent, colors, caps):
    percent = clamp_percent(percent)
    if not percent:
        return
    total = 3.6 * percent
    for step in range(math.ceil(total * 2)):
        low, high = step / 2, min((step + 1) / 2 + .1, total)
        _sector(draw, size, radius, width, low, high, _stage_color(colors, low))
    if not caps or percent == 100:
        return
    cap = (width - 1) / 2
    for angle in (0.0, total):
        x, y = _point(size, radius, angle)
        draw.ellipse((x-cap, y-cap, x+cap, y+cap), fill=_stage_color(colors, angle))


def _stage_color(colors, angle):
    """Whole-band smooth gradients, fixed to capacity rather than current fill."""
    position = max(0.0, min(1.0, angle / 360)) * (len(colors) - 1)
    index = min(len(colors) - 2, int(position))
    amount = position - index
    return mix_color(colors[index], colors[index+1], amount * amount * (3 - 2 * amount))


@lru_cache(maxsize=16)
def _band_gate(output, index):
    radius, width = _ring_geometry(output * RENDER_SCALE)[index]
    radius, half = radius / RENDER_SCALE, width / RENDER_SCALE / 2
    center = (output - 1) / 2
    image = Image.new("L", (output, output))
    pixels = image.load()
    offsets = (-.375, -.125, .125, .375)
    for y in range(output):
        for x in range(output):
            if abs(math.hypot(x-center, y-center) - radius) > half + .8:
                continue
            count = sum(abs(math.hypot(x+dx-center, y+dy-center) - radius) <= half
                        for dx in offsets for dy in offsets)
            pixels[x, y] = round(255 * count / 16)
    return image


@lru_cache(maxsize=32)
def _progress_mask(output, index, value):
    size = output * RENDER_SCALE
    mask = Image.new("L", (size, size))
    radius, width = _ring_geometry(size)[index]
    _ring(ImageDraw.Draw(mask), size, radius, width, value, ("#ffffff",) * 3, True)
    mask = mask.resize((output, output), Image.Resampling.LANCZOS)
    return ImageChops.multiply(mask, _band_gate(output, index))


@lru_cache(maxsize=16)
def _light_field(output, index):
    size = output * RENDER_SCALE
    image = Image.new("RGB", (size, size))
    draw = ImageDraw.Draw(image)
    radius, width = _ring_geometry(size)[index]
    for step in range(720):
        angle = step / 2
        color = _rgba(_stage_color(RING_LAYOUT[index][3], angle))
        hue, _saturation, _value = colorsys.rgb_to_hsv(*(c / 255 for c in color))
        emission = tuple(round(c * 255) for c in colorsys.hsv_to_rgb(hue, .20, 1))
        _sector(draw, size, radius, width+12, angle, angle+.7, emission)
    return image.resize((output, output), Image.Resampling.LANCZOS)


@lru_cache(maxsize=8)
def _flow_samples(output, index):
    """Cache geometry in 1° buckets; a frame evaluates only its short lit arc."""
    size = output * 3
    radius, width = _ring_geometry(output * RENDER_SCALE)[index]
    radius, half = radius / 2, width / 4
    center = (size - 1) / 2
    buckets = [[] for _ in range(360)]
    for y in range(size):
        for x in range(size):
            v = (math.hypot(x-center, y-center) - radius) / half
            if abs(v) > 1.035:
                continue
            angle = (math.degrees(math.atan2(y-center, x-center)) + 90) % 360
            radial = .72 + .28 * math.sqrt(max(0, 1 - min(1, abs(v))))
            buckets[int(angle)].append((x, y, angle, math.radians(angle), v, radial))
    return tuple(tuple(bucket) for bucket in buckets)


def _flow_head(elapsed, value, index):
    span = value * 3.6
    position = (elapsed * FLOW_SPEEDS[index] + (.37 * span if index else 0)) % span
    return position if index == 0 else span - position


def _flow_decay(age):
    age = max(0.0, min(1.0, age))
    base = 1 - age ** 3 * (10 + age * (-15 + 6 * age))
    # Narrow the near-peak shoulder without cutting off the low-energy wake.
    return base * (.68 + .32 * math.exp(-(age / .16) ** 2))


def _flow_texture(angle, across, birth_seconds):
    tau = (birth_seconds % 15) / 15 * math.tau
    warp = math.sin(angle*7 + across*3.1 - tau*4) + .5 * math.sin(angle*13 - across*4.2 + tau*3)
    f1 = math.sin(angle*23 + across*5 + warp*1.4 - tau*6)
    f2 = math.sin(angle*17 - across*6.3 + warp*.8 + tau*5)
    return .84 + .16 * math.exp(-abs(f1 + f2*.62) / .15)


def _flow_mask(output, index, value, elapsed):
    value = clamp_percent(value)
    if not value:
        return Image.new("L", (output, output))
    span = value * 3.6
    head = _flow_head(elapsed, value, index)
    endpoint = 1 if value == 100 else min(1, head/14, (span-head)/14)
    endpoint = .5 - .5 * math.cos(math.pi * max(0, endpoint))
    tail = max(.001, min(94, span*.72)) * .25
    front = max(.5, min(6.2, span*.08)) * .25 * .60
    direction = 1 if index == 0 else -1
    low, high = (head-tail, head+front*3) if index == 0 else (head-front*3, head+tail)
    mask = Image.new("L", (output*3, output*3))
    pixels = mask.load()
    buckets = _flow_samples(output, index)
    for step in range(math.floor(low), math.ceil(high)):
        if value != 100 and not 0 <= step < 360:
            continue
        for x, y, angle, radians, across, radial in buckets[step % 360]:
            distance = direction * (head - angle)
            if value == 100:
                distance = (distance + 180) % 360 - 180
            if distance >= tail or distance < -front*3:
                continue
            fade = _flow_decay(distance/tail) if distance >= 0 else math.exp(-.5*(distance/front)**2)
            # Hold the texture at its emission time: birth brightness matches
            # the front, then only its shared envelope fades, with no flicker.
            birth = elapsed - distance / FLOW_SPEEDS[index]
            energy = .92 * fade * _flow_texture(radians, across, birth) * radial * endpoint
            pixels[x, y] = round(255 * energy)
    mask = mask.resize((output, output), Image.Resampling.LANCZOS)
    bloom = mask.filter(ImageFilter.GaussianBlur(output/67*.52))
    mask = ImageChops.add(mask, bloom.point(lambda a: round(a*.08)))
    return ImageChops.multiply(mask, _progress_mask(output, index, value))


SUMMARY_COLORS = {
    "brain": "#111827", "prov": "#173782", "lock": "#173782", "model": "#164654",
    "think": "#522481", "tokens": "#174626", "cache": "#783514", "ctx": "#173782",
    "cost": "#733c13", "sep": "#374151",
}


@lru_cache(maxsize=12)
def _summary_fonts(pixels):
    fonts_dir = os.path.join(os.environ.get("WINDIR", "C:/Windows"), "Fonts")

    def load(names):
        for name in names:
            try:
                return ImageFont.truetype(os.path.join(fonts_dir, name), pixels * RENDER_SCALE)
            except OSError:
                pass
        try:
            return ImageFont.truetype("DejaVuSans-Bold.ttf", pixels * RENDER_SCALE)
        except OSError:
            return ImageFont.load_default(size=pixels * RENDER_SCALE)

    return load(("msyhbd.ttc", "seguisb.ttf")), load(("seguiemj.ttf", "seguisb.ttf"))


def render_summary(data, font_pixels):
    """Supersample material AND glyphs, keeping text opaque over translucent frost."""
    font, symbols = _summary_fonts(font_pixels)
    pieces = [(text, SUMMARY_COLORS[tag], symbols if tag in ("brain", "lock") else font)
              for text, tag in summary_segments(data, data.get("language", "en") if isinstance(data, dict) else "en")]
    scale = RENDER_SCALE
    pad = math.ceil(symbols.getlength("🧠"))
    ascent, descent = font.getmetrics()
    height = ascent + descent + 12 * scale
    width = math.ceil(sum(f.getlength(text) for text, _color, f in pieces)) + pad * 2
    image = _summary_surface(width, height)
    text_layer = Image.new("RGBA", (width, height))
    draw = ImageDraw.Draw(text_layer)
    x = pad
    baseline = 6 * scale + ascent
    for text, color, piece_font in pieces:
        draw.text((x, baseline), text, font=piece_font, fill=color, anchor="ls", embedded_color=True)
        x += piece_font.getlength(text)
    image.alpha_composite(text_layer)
    return image.resize((math.ceil(width / scale), math.ceil(height / scale)), Image.Resampling.LANCZOS)


def _summary_surface(width, height):
    image = Image.new("RGBA", (width, height))
    draw = ImageDraw.Draw(image)
    for y in range(height):
        draw.line((0, y, width, y), fill=_rgba(mix_color("#ffffff", "#e1e8f2", y / max(1, height - 1))) + (180,))
    mask = Image.new("L", (width, height))
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, width - 1, height - 1), radius=height / 2, fill=180)
    image.putalpha(mask)
    return image


def _rgba(color):
    return tuple(int(color[index:index + 2], 16) for index in (1, 3, 5))


def _compact(value):
    try:
        value = int(value or 0)
    except (TypeError, ValueError):
        return "0"
    if value >= 1_000_000:
        return f"{value / 1_000_000:.1f}M"
    if value >= 1_000:
        return f"{value / 1_000:.1f}k"
    return str(value)


def _percent(value):
    value = clamp_percent(value)
    return "—" if value is None else f"{value:.1f}%"


def _money(value):
    try:
        return f"${float(value or 0):.4f}"
    except (TypeError, ValueError):
        return "$0.0000"
