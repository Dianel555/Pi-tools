"""Deterministic material/motion tests; run with python test/pi-hud/orb_ui_test.py."""
import math
import queue
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "pi-hud"))

from PIL import Image, ImageChops
import orb
from theme import THEMES


class OrbMaterialTests(unittest.TestCase):
    def render(self, size=133, **kwargs):
        return orb.render_orb("#1a1b26", 48, 76, THEMES["dark"], size, **kwargs)

    def test_complete_circular_silhouette_at_different_scales(self):
        self.assertEqual(orb.ORB_SIZE, 50)
        for size in (50, 67, 75, 100):
            image = self.render(size)
            self.assertEqual(image.mode, "RGBA")
            alpha = image.getchannel("A")
            self.assertTrue(any(0 < a < 255 for a in alpha.tobytes()))
            center = (size - 1) / 2
            radii = []
            for y in range(size):
                xs = [x for x in range(size) if alpha.getpixel((x, y)) >= 128]
                if not xs:
                    continue
                self.assertEqual(xs, list(range(xs[0], xs[-1] + 1)))
                self.assertLessEqual(abs(xs[0] + xs[-1] - (size - 1)), 1)
                radii.extend(math.hypot(x - center, y - center) for x in (xs[0], xs[-1]))
            self.assertLess(max(radii) - min(radii), 1.6)
            self.assertGreater(min(radii), size * .46)
            self.assertEqual(image.getpixel((0, 0))[3], 0)
            self.assertLess(image.getpixel((size // 2, 0))[3], 255)
            self.assertGreater(image.getpixel((size // 2, round(size * .04)))[3], 0)
            # Alpha coverage must not darken RGB into a matte at the rim.
            self.assertTrue(all(min(image.getpixel((x, y))[:3]) > 12
                                for y in range(size) for x in range(size)
                                if image.getpixel((x, y))[3] > 128))

    def test_energy_only_adds_light_inside_filled_bands_and_keeps_center_quiet(self):
        for size in (50, 67, 133):
            for palette in THEMES.values():
                args = (palette['bg'], 68, 82, palette, size)
                quiet = orb.render_orb(*args, state='running')
                allowed = ImageChops.lighter(orb._progress_mask(size, 0, 68),
                                             orb._progress_mask(size, 1, 82))
                outside = ImageChops.invert(allowed.point(lambda a: 255 if a else 0))
                for elapsed in (.8, 1.3):
                    active = orb.render_orb(*args, elapsed=elapsed, state='running')
                    self.assertNotEqual(quiet.tobytes(), active.tobytes())
                    self.assertEqual(quiet.getchannel('A').tobytes(), active.getchannel('A').tobytes())
                    self.assertIsNone(ImageChops.subtract(quiet.convert('RGB'), active.convert('RGB')).getbbox())
                    for channel in ImageChops.difference(quiet.convert('RGB'), active.convert('RGB')).split():
                        self.assertIsNone(ImageChops.multiply(channel, outside).getbbox())

    def test_missing_and_nonfinite_metrics_are_safe(self):
        for value in (None, "bad", float("nan"), float("inf"), -float("inf")):
            self.assertIsNone(orb.clamp_percent(value))
            image = orb.render_orb("#1a1b26", value, value, {}, 100)
            self.assertEqual(image.size, (100, 100))
        self.assertEqual(orb.clamp_percent(-3), 0)
        self.assertEqual(orb.clamp_percent(101), 100)

    def test_theme_and_metric_changes_invalidate_only_bounded_static_layers(self):
        dark = self.render()
        light = orb.render_orb("#f5f7fb", 48, 76, THEMES["white"], 133)
        self.assertIsNotNone(ImageChops.difference(dark.convert("RGB"), light.convert("RGB")).getbbox())
        for value in range(24):
            orb.render_orb("#1a1b26", value, value, THEMES["dark"], 100)
        self.assertLessEqual(orb._ring_layer.cache_info().currsize, 16)
        before = orb._ring_layer.cache_info().misses
        for elapsed in (0, .2, .4, .7, 1):
            orb.render_orb("#1a1b26", 23, 23, THEMES["dark"], 100, elapsed, state='running')
        self.assertEqual(orb._ring_layer.cache_info().misses, before)


    def test_no_extra_rim_or_status_name_and_thicker_close_rings(self):
        outer, inner = orb.RING_LAYOUT
        self.assertEqual(outer[2], "ctx")
        # Half-size dial but 1.5× the previous physical stroke, not a thinner result.
        self.assertGreaterEqual(outer[1] * .5, .032 * 1.5)
        self.assertGreaterEqual(inner[1] * .5, .028 * 1.5)
        self.assertLess(inner[0] - outer[0] - outer[1], .025)
        self.assertLess(outer[0], .04)
        mark = orb._mark_layer(67)
        self.assertFalse(any(mark.getpixel((x, y))[3] for y in range(49, 67) for x in range(67)))

    def test_translucent_summary_has_smooth_alpha_and_opaque_text(self):
        image = orb.render_summary({"provider": "demo", "model": "测试 Pi", "tokens": {}}, 18)
        self.assertEqual(image.mode, "RGBA")
        self.assertEqual(image.getpixel((0, 0))[3], 0)
        alphas = image.getchannel("A")
        self.assertGreater(len(set(alphas.tobytes())), 20)
        self.assertTrue(any(0 < value < 128 for value in alphas.tobytes()))
        self.assertTrue(any(value == 255 for value in alphas.tobytes()))
        self.assertEqual(image.getpixel((image.width // 2, image.height - 3))[3], 180)
        smaller = orb.render_summary({"provider": "demo", "model": "测试 Pi", "tokens": {}}, 16)
        self.assertLess(smaller.width, image.width)
        self.assertLess(smaller.height, image.height)


class OrbPreviewTests(unittest.TestCase):
    def test_shipped_gif_uses_one_alpha_composite_and_keeps_logo_static(self):
        path = Path(__file__).resolve().parents[2] / 'packages' / 'pi-hud' / 'assets' / 'orb-motion.gif'
        with Image.open(path) as gif:
            self.assertEqual(gif.n_frames, 375)
            initial = gif.convert('RGB')
            palette = THEMES['dark']
            for col, state in enumerate(('idle', 'thinking', 'running')):
                image = orb.render_orb(palette['bg'], 68, 82, palette, 67,
                                       elapsed=0, state=state)
                # Match the preview card, not the HUD material; compositing on
                # an already-drawn orb incorrectly doubles edge coverage.
                expected = Image.new('RGB', (67, 67), '#19212e')
                expected.paste(image, (0, 0), image)
                expected = expected.quantize(palette=gif, dither=Image.Dither.NONE).convert('RGB')
                x = 147 + col * 205
                actual = initial.crop((x, 160, x+67, 227))
                self.assertEqual(actual.tobytes(), expected.tobytes())
            duration = 0
            for index in range(gif.n_frames):
                gif.seek(index)
                duration += gif.info['duration']
                frame = gif.convert('RGB')
                for col in range(3):
                    x = 147 + col * 205
                    box = (x+20, 180, x+47, 207)
                    self.assertEqual(frame.crop(box).tobytes(), initial.crop(box).tobytes())
            self.assertEqual(duration, 15000)


class OrbMotionTests(unittest.TestCase):
    def test_hover_and_press_ease_then_settle_without_overshoot(self):
        motion = orb.OrbMotion()
        motion.sample(0, "idle")
        first = motion.sample(.033, "idle", hovered=True, pressed=True)
        self.assertTrue(0 < first.hover < 1 and 0 < first.press < 1)
        settled = motion.sample(2, "idle", hovered=True, pressed=True)
        self.assertEqual((settled.hover, settled.press, settled.animate), (1, 1, False))
        motion.sample(2.033, "idle")
        settled = motion.sample(4, "idle")
        self.assertEqual((settled.hover, settled.press, settled.animate), (0, 0, False))

    def test_interaction_after_long_idle_still_eases(self):
        motion = orb.OrbMotion()
        motion.sample(0, "idle")
        frame = motion.sample(600, "idle", hovered=True)
        self.assertTrue(0 < frame.hover < 1)
        self.assertTrue(frame.animate)

    def test_motion_is_time_based_and_reduced_mode_is_static(self):
        motion = orb.OrbMotion()
        a = motion.sample(0, "thinking")
        b = motion.sample(.9, "thinking")
        self.assertNotEqual(a.elapsed, b.elapsed)
        self.assertTrue(b.animate)
        # Transition between active states preserves the angular clock.
        self.assertEqual(motion.sample(1, "running").elapsed, 1)
        for now in (1, 2, 10):
            frame = motion.sample(now, "running", hovered=True, reduced=True)
            self.assertFalse(frame.animate)
            self.assertEqual((frame.elapsed, frame.hover), (None, 1))
        self.assertEqual(motion.sample(11, "running").elapsed, 0)


class EnergyFlowTests(unittest.TestCase):
    def test_gradient_is_continuous_across_whole_circle_and_not_fixed_thirds(self):
        for index, (_inset, _width, _key, colors) in enumerate(orb.RING_LAYOUT):
            self.assertNotEqual(orb._stage_color(colors, 35), orb._stage_color(colors, 65))
            for boundary in range(1, 360):
                a = orb._rgba(orb._stage_color(colors, boundary - .01))
                b = orb._rgba(orb._stage_color(colors, boundary + .01))
                self.assertLessEqual(max(abs(x-y) for x, y in zip(a,b)), 1)
            self.assertEqual(orb._stage_color(colors, 0), colors[0])
            self.assertEqual(orb._stage_color(colors, 360), colors[-1])
        self.assertEqual(orb.RING_LAYOUT[0][3][0], orb.RING_LAYOUT[0][3][-1])

    def test_geometry_matches_approved_mockup_without_enlarging_window(self):
        self.assertEqual(orb.ORB_SIZE, 50)
        for size in (67, 133):
            (outer, width0), (inner, width1) = orb._ring_geometry(size*6)
            self.assertAlmostEqual(outer-width0/2, inner+width1/2)
            self.assertAlmostEqual(outer+width0/2, size*6*.491)
            logo = orb._mark_layer(size).getchannel('A').point(lambda a: 255 if a>=128 else 0).getbbox()
            self.assertAlmostEqual(logo[2]-logo[0], size*25.7/67, delta=2)
            self.assertAlmostEqual(width0/6, size*.108, delta=.1)
            self.assertAlmostEqual(width1/6, size*.096, delta=.1)

    def test_near_equal_angular_speeds_do_not_depend_on_progress_length(self):
        for value in (1, 8, 36, 68, 82, 100):
            for index, speed in enumerate(orb.FLOW_SPEEDS):
                span=value*3.6
                a=orb._flow_head(.13,value,index)
                b=orb._flow_head(.14,value,index)
                delta=((b-a) if index==0 else (a-b)) % span
                self.assertAlmostEqual(delta/.01, speed, places=7)
        self.assertLess(abs(orb.FLOW_SPEEDS[1]/orb.FLOW_SPEEDS[0]-1), .04)

    def test_same_birth_brightness_narrow_shoulder_then_monotone_decay(self):
        values=[orb._flow_decay(i/1000) for i in range(1001)]
        self.assertEqual(values[0],1)
        self.assertEqual(values[-1],0)
        self.assertEqual(values, sorted(values, reverse=True))
        self.assertLess(orb._flow_decay(.16), .85)
        self.assertGreater(orb._flow_decay(.5),0)
        self.assertEqual(orb._flow_decay(-1),1)
        self.assertEqual(orb._flow_decay(2),0)
        for direction,speed in ((1,orb.FLOW_SPEEDS[0]),(-1,orb.FLOW_SPEEDS[1])):
            born=[]
            for dt in (0,.05,.1):
                distance=direction*((80+direction*8+direction*speed*dt)-80)
                born.append(.7+dt-distance/speed)
            textures=[orb._flow_texture(math.radians(80), .3, birth) for birth in born]
            self.assertAlmostEqual(min(textures), max(textures), places=12)

    def test_idle_reduced_zero_unknown_and_nonfinite_progress_have_no_runner(self):
        for values in ((0,0),(None,None),('bad',float('nan'))):
            a=orb.render_orb('#1a1b26',*values,{},67,elapsed=.4,state='running')
            b=orb.render_orb('#1a1b26',*values,{},67,elapsed=1.3,state='running')
            self.assertEqual(a.tobytes(),b.tobytes())
        args=('#1a1b26',68,82,{},67)
        self.assertEqual(orb.render_orb(*args,elapsed=.4,state='idle').tobytes(),
                         orb.render_orb(*args,elapsed=1.3,state='idle').tobytes())
        motion=orb.OrbMotion()
        for now in (0,1,2):
            frame=motion.sample(now,'running',has_progress=False)
            self.assertIsNone(frame.elapsed)
            self.assertFalse(frame.animate)

    def test_tiny_and_full_arcs_remain_clipped_and_full_circle_wraps_smoothly(self):
        for size in (50,67,133):
            for value in (1,8,100):
                for index in (0,1):
                    allowed=orb._progress_mask(size,index,value)
                    outside=ImageChops.invert(allowed.point(lambda a:255 if a else 0))
                    for t in (.01,.5,1.2):
                        mask=orb._flow_mask(size,index,value,t)
                        self.assertIsNone(ImageChops.multiply(mask,outside).getbbox())
            for index,speed in enumerate(orb.FLOW_SPEEDS):
                # Neither a full-circle wrap nor its optical tail should blink.
                offset=0 if index==0 else .37*360
                wrap=(360-offset)/speed
                a=orb._flow_mask(size,index,100,wrap-.001)
                b=orb._flow_mask(size,index,100,wrap+.001)
                self.assertIsNotNone(a.getbbox())
                self.assertIsNotNone(b.getbbox())
                # A 2ms step can move this deliberately narrow front by .16°;
                # permit that continuous change, but not a wrap-time blink.
                self.assertLess(max(ImageChops.difference(a,b).tobytes()),32)


class NativeAlphaTests(unittest.TestCase):
    def test_bgra_is_premultiplied_with_unchanged_alpha(self):
        from layered import premultiplied_bgra
        image = Image.new("RGBA", (3, 1))
        image.putdata([(200, 100, 50, 128), (255, 200, 100, 0), (40, 60, 80, 255)])
        self.assertEqual(premultiplied_bgra(image), bytes([25, 50, 100, 128, 0, 0, 0, 0, 80, 60, 40, 255]))

    @unittest.skipUnless(sys.platform == "win32", "Windows GDI ownership")
    def test_native_frames_and_failed_updates_release_all_gdi_resources(self):
        import ctypes
        from ctypes import wintypes
        import tkinter as tk
        import layered
        root = tk.Tk()
        root.overrideredirect(True)
        root.geometry("67x67+100+100")
        root.update_idletasks()
        presenter = layered.LayeredWindow(root)
        image = orb.render_orb("#1a1b26", 48, 76, THEMES["dark"], 67)
        try:
            presenter.present(image)
            kernel = ctypes.WinDLL("kernel32")
            kernel.GetCurrentProcess.restype = wintypes.HANDLE
            resources = layered._user.GetGuiResources
            resources.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            resources.restype = wintypes.DWORD
            process = kernel.GetCurrentProcess()
            before = resources(process, 0)
            for _ in range(80):
                presenter.present(image, .8)
            self.assertEqual(resources(process, 0), before)
            with patch.object(layered, "_update", return_value=False), \
                    patch.object(layered, "_delete_dc", wraps=layered._delete_dc) as delete_dc, \
                    patch.object(layered, "_delete_object", wraps=layered._delete_object) as delete_bitmap:
                with self.assertRaises(OSError):
                    presenter.present(image)
                delete_dc.assert_called_once()
                delete_bitmap.assert_called_once()
            self.assertEqual(resources(process, 0), before)
            with patch.object(layered, "_create_dib", return_value=None), \
                    patch.object(layered, "_delete_dc", wraps=layered._delete_dc) as delete_dc:
                with self.assertRaises(OSError):
                    presenter.present(image)
                delete_dc.assert_called_once()
            self.assertEqual(resources(process, 0), before)
            presenter.close()
            root.attributes("-alpha", .95)
            root.overrideredirect(False)
            root.update_idletasks()
            # Tk wrapper handles can be recreated: resolve the new native root.
            presenter.present(image)
            self.assertIsNotNone(presenter.hwnd)
        finally:
            presenter.close()
            root.destroy()


class OrbLifecycleTests(unittest.TestCase):
    def test_stop_cancels_animation_summary_delay_and_fade(self):
        import pi_hud
        hud = pi_hud.HUD.__new__(pi_hud.HUD)
        hud._orb_after = "frame"
        hud._summary_after = "delay"
        hud._summary_fade_after = "fade"
        hud._pointer_inside = hud._orb_hovered = True
        calls = []
        hud.after_cancel = lambda handle: calls.append(handle)
        hud._summary = SimpleNamespace(destroy=lambda: calls.append("destroy"))
        hud._stop_orb()
        self.assertEqual(calls, ["frame", "delay", "fade", "destroy"])
        self.assertFalse(hud._orb_hovered)
        self.assertIsNone(hud._summary)
        self.assertIsNone(hud._orb_after)

    def test_telemetry_does_not_cancel_pending_popup_hide(self):
        import pi_hud
        hud = pi_hud.HUD.__new__(pi_hud.HUD)
        hud._shape = "orb"
        hud._drag = None
        hud._pointer_inside = False
        hud._summary_after = "hide"
        hud._summary = object()
        hud._request_orb_frame = lambda: None
        cancelled = []
        hud.after_cancel = lambda handle: cancelled.append(handle)
        hud._render({"tokens": {}})
        self.assertEqual(cancelled, [])
        self.assertEqual(hud._summary_after, "hide")

    def test_frame_requests_are_single_flight(self):
        import pi_hud
        hud = pi_hud.HUD.__new__(pi_hud.HUD)
        hud._orb_canvas = object()
        hud._orb_after = None
        calls = []
        hud.after = lambda *args: calls.append(args) or "pending"
        for _ in range(10):
            hud._request_orb_frame()
        self.assertEqual(len(calls), 1)

    @unittest.skipUnless(sys.platform == "win32", "Windows per-pixel alpha integration")
    def test_real_tk_scaling_docking_hover_and_mode_cleanup(self):
        import tkinter as tk
        import pi_hud

        class Collector:
            def __init__(self, *args):
                self.q = queue.Queue()
                self._cache = SimpleNamespace(all_sessions=[])
            def start(self): pass
            def stop(self): pass

        with tempfile.TemporaryDirectory() as temp, patch.object(pi_hud, "Collector", Collector), \
                patch.object(pi_hud, "CFG_FILE", str(Path(temp) / "geometry.json")):
            hud = pi_hud.HUD()
            errors = []
            hud.report_callback_exception = lambda *args: errors.append(args)

            def pump(ms=80):
                done = tk.BooleanVar(master=hud)
                hud.after(ms, lambda: done.set(True))
                hud.wait_variable(done)

            try:
                pump()
                hud._render({"provider": "demo", "model": "Pi", "thinking": "high",
                             "agent_active": True, "tokens": {"ctx_pct": 48, "hit_rate": 76}})
                pump()
                original = hud.geometry()
                hud._toggle_shape()
                pump()
                self.assertIsNone(hud._bell_after)
                self.assertEqual(hud._orb_rendered.width, hud.winfo_width())
                self.assertEqual(hud.winfo_width(), hud.winfo_height())
                self.assertEqual(hud._orb_canvas.winfo_width(), hud._orb_rendered.width)
                self.assertIsNotNone(hud._orb_layer.hwnd)
                self.assertIsNotNone(hud._orb_after)
                # Empty telemetry stops the loop; new progress restarts it and
                # invalidates the static ring cache without resizing the orb.
                size = hud.winfo_width()
                hud._render({'agent_active': True, 'tokens': {'ctx_pct': None, 'hit_rate': 0}})
                pump()
                self.assertIsNone(hud._orb_after)
                unknown = hud._orb_rendered.tobytes()
                hud._render({'agent_active': True, 'tokens': {'ctx_pct': 68, 'hit_rate': 82}})
                pump()
                self.assertIsNotNone(hud._orb_after)
                self.assertNotEqual(unknown, hud._orb_rendered.tobytes())
                self.assertEqual(hud.winfo_width(), size)
                hud._toggle_alpha()
                pump()
                self.assertEqual(float(hud.attributes("-alpha")), 1.0)
                self.assertEqual(hud._alpha, pi_hud.ALPHA_LOW)
                hud._toggle_alpha()
                pump()
                # Reduced motion persists and removes the repeating frame loop.
                hud._toggle_orb_motion()
                pump()
                self.assertIsNone(hud._orb_after)
                hud._orb_canvas.event_generate("<Motion>", x=30, y=30)
                pump(220)
                self.assertIsNotNone(hud._summary)
                summary_widget = hud._summary_label
                hud._on_press(SimpleNamespace(widget=summary_widget))
                self.assertIsNone(hud._drag, "summary must not drag the orb")
                popup = hud._summary
                ox, oy, s = hud.winfo_x(), hud.winfo_y(), hud._orb_size
                px, py, pw, ph = popup.winfo_x(), popup.winfo_y(), popup.winfo_width(), popup.winfo_height()
                self.assertTrue(px >= ox+s or px+pw <= ox or py >= oy+s or py+ph <= oy)
                self.assertIsNone(hud._summary_fade_after)
                # Stop destroys a visible popup even if the pointer remains inside.
                hud._leave_orb()
                pump()
                self.assertIsNone(hud._summary)
                self.assertIsNone(hud._orb_after)
                self.assertEqual(hud.geometry(), original)
                self.assertEqual(hud.lbl_status.cget("text"), hud._t("thinking"))
                hud._toggle_shape()
                hud._toggle_orb_motion()
                pump()
                hud._toggle_hide()
                pump()
                self.assertEqual(hud.state(), "iconic")
                self.assertIsNone(hud._orb_after)
                hud.deiconify()
                pump(180)
                self.assertEqual(hud.state(), "normal")
                self.assertIsNotNone(hud._orb_after)
                hud._toggle_shape()
                pump()
                # Exercise real Tk pixel bounds rather than mocking DPI math.
                for scale in (1.0, 1.333333, 1.5, 2.0):
                    hud.tk.call("tk", "scaling", scale)
                    hud._toggle_shape()
                    pump()
                    size = hud._orb_size
                    self.assertEqual(hud._orb_rendered.width, size)
                    self.assertEqual((hud.winfo_width(), hud.winfo_height()), (size, size))
                    hud.geometry(f"{size}x{size}+0+200")
                    pump()
                    hud._park_orb()
                    pump()
                    self.assertEqual(hud.winfo_x(), -(size // 2))
                    hud._toggle_orb_reveal()
                    pump()
                    self.assertEqual(hud.winfo_x(), 0)
                    hud._toggle_shape()
                    pump()
                self.assertFalse(errors, errors)
            finally:
                hud._stop_orb()
                hud._set_bell(False, pi_hud.C["dim"])
                hud.destroy()


if __name__ == "__main__":
    unittest.main()
