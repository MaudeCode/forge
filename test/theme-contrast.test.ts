import assert from "node:assert/strict";
import test from "node:test";
import Color from "colorjs.io";
import { THEMES } from "../web/lib/theme.js";

test("Forge and T3 semantic colors meet AA on plain, raised and tinted surfaces", () => {
  const ids = new Set(THEMES.map((theme) => theme.id));
  for (const id of ["factory", "t3-code", "t3-chat", "grove", "ocean", "ember", "iris"]) assert.ok(ids.has(id), id);
  for (const theme of THEMES) for (const mode of ["light", "dark"] as const) {
    const colors: Record<string, string> = theme[mode];
    const check = (role: string, background: string, minimum = 4.5, tint = 0) => {
      const foreground = new Color(colors[role]);
      const base = new Color(colors[background]);
      const surface = tint ? base.mix(foreground, tint, { space: "srgb" }) : base;
      const ratio = foreground.contrast(surface, "WCAG21");
      assert.ok(ratio >= minimum, `${theme.id} ${mode}: ${role} on ${background} (${tint * 100}% tint) ${ratio.toFixed(2)}:1 < ${minimum}:1`);
    };
    for (const surface of ["bg", "surface", "surface-2"]) {
      for (const role of ["ink", "muted", "accent-text", "ok", "attention", "danger"]) check(role, surface);
      for (const icon of ["claude", "accent"]) check(icon, surface, 3);
    }
    check("bg", "attention"); // Badge
    check("bg", "danger"); // Error toast
    check("accent-ink", "accent"); // Primary button
    for (const role of ["accent-text", "ok", "attention"]) check(role, "bg", 4.5, 0.15); // Tags and swiped link
    for (const tint of [0.12, 0.14, 0.2, 0.26]) check("danger", "bg", 4.5, tint); // Button, alert, hover, swipe
  }
});
