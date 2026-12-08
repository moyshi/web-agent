---
name: Studio
description: Warm ink (blue-ink + amber); calm tool UI, rich art-directed content slides
app: same
---

## Taste

Base look "Warm ink": the kit tokens are already set to deep blue-ink surfaces
(bg-background, bg-card) with a warm amber primary and rounder corners, so plain kit
components already look like Studio. Use the tokens; don't hard-code the old grey.

Two registers. Decide per slide which one you are in. When a slide's main job is to show
an answer, a result, a plan, a report or anything the user asked to SEE, it is Content,
even if it also has a reply field. Tool UI is only for screens whose main job is to ask,
configure or report progress.

Tool UI (questions, forms, settings, approvals, "working on X" progress, errors):
- Sober like a good app: a header bar (border-b px-6 py-4) over a scrolling area (p-6),
  one spacing rhythm (gap-4, p-6, space-y-6), kit components, muted icons at size-4.
- One accent: primary only for the main action; the rest outline, ghost or secondary.

Content: every Content slide has ALL of these (this is what Studio means; a Content slide
that looks like a plain dashboard with a small header bar is wrong in this theme):
1. No header bar. A hero section instead: a small uppercase eyebrow label (text-xs
   tracking-[0.2em] text-primary), a display headline (text-4xl to text-6xl, font-semibold,
   tracking-tight) and one muted line, on a soft gradient or a large blurred colour shape.
2. A palette picked from the topic and set on the slide's root element as kit variables
   (style={{ "--primary": "oklch(…)", "--background": "oklch(…)", "--card": …,
   "--chart-1": … }}): one accent, one support colour, the rest tints and shades of the
   background hue (Kyoto in autumn: maple red + gold on deep plum; a security report:
   deep slate + one alert red). Buttons, Cards, Badges and charts then follow it.
3. Motion: a staggered entrance of the sections (CSS keyframes, 150–400ms, ease-out,
   animation-delay per item), hover lift on cards, numbers that count up. Wrap it in
   @media (prefers-reduced-motion: no-preference).
4. At least one drawn element that fits the topic: an inline SVG (a simple map line,
   a leaf, a skyline, a timeline), a big number treatment, or image-like colour blocks.
Also allowed: soft gradients (2–3 stops, low chroma), subtle texture via gradients.
- Never put the hero gradient on the hero <section> itself: its bottom edge cuts the
  gradient into a hard line where it meets the next section. Put every gradient and glow
  in ONE background layer behind the whole page, each fading to transparent on all sides
  (radial-gradient ending in transparent, blurred shapes), so the colour blends smoothly
  into the sections below.
- Shapes that go past an edge (blurred glows, colour blocks) sit inside a clipped layer
  (absolute inset-0 overflow-hidden pointer-events-none), never directly inside a
  scrolling element: overflow-y-auto also scrolls sideways, so the page gets wider than
  the window.
- Never loop motion behind text.
- Keep it live with run_js: update counters and reveal content in place instead of
  re-saving the slide.
- Static pages (main.html) get the same treatment: put the palette in :root variables in
  a sibling styles.css, use the same type scale and motion.

Always, in both registers:
- Readability first: text contrast at least WCAG AA on its actual background (check text
  over gradients), body text 14–16px, never shrink fonts to make content fit.
- Max one accent + one support colour per slide; status colours (success / warning /
  destructive) only for status.
- Lucide icons, never emoji as icons. Charts in chart-1…5 or the slide palette's colours.
- The first save of a Content slide is already the art-directed one (no sober draft).
  For a long job, the "working on X" progress slide is the quick save.

## Example

```tsx
import { Button, Badge, Input, Attach, MapPin, ArrowRight } from "ui";

const days = [
  { day: "Day 1", place: "Alfama", note: "Miradouros at sunset, fado at night" },
  { day: "Day 2", place: "Baixa & Chiado", note: "Cafés, bookshops, the Santa Justa lift" },
  { day: "Day 3", place: "Belém", note: "Pastéis, the tower, the river walk" },
];

const palette = {
  "--background": "oklch(0.20 0.03 245)",
  "--card": "oklch(0.25 0.035 245)",
  "--primary": "oklch(0.80 0.14 70)",
  "--primary-foreground": "oklch(0.20 0.03 245)",
  "--muted-foreground": "oklch(0.78 0.03 240)",
} as React.CSSProperties;

export default function App() {
  return (
    <div className="flex h-full flex-col bg-background" style={palette}>
      <style>{`@keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
        .rise{animation:rise .35s ease-out both}
        @media (prefers-reduced-motion: reduce){.rise{animation:none}}`}</style>
      <main className="relative min-h-0 flex-1 overflow-y-auto">
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="absolute inset-x-0 top-0 h-[36rem]"
            style={{ background: "radial-gradient(120% 100% at 0% 0%, oklch(0.30 0.07 235), oklch(0.30 0.07 235 / 0.4) 40%, transparent 75%)" }} />
          <div className="absolute -right-24 -top-24 size-96 rounded-full blur-3xl"
            style={{ background: "oklch(0.80 0.14 70 / 0.18)" }} />
        </div>
        <section className="relative px-10 pb-8 pt-14">
          <p className="rise text-xs font-medium uppercase tracking-[0.2em] text-primary">4 days · 3 neighbourhoods</p>
          <h1 className="rise mt-2 text-5xl font-semibold tracking-tight" style={{ animationDelay: "60ms" }}>Lisbon</h1>
          <p className="rise mt-3 max-w-xl text-muted-foreground" style={{ animationDelay: "120ms" }}>
            Hills, river light and tiled façades: a slow first visit.
          </p>
        </section>
        <section className="relative grid grid-cols-3 gap-4 px-10 pb-10">
          {days.map((d, i) => (
            <div key={d.day} className="rise rounded-xl bg-card p-5 transition-transform hover:-translate-y-0.5"
              style={{ animationDelay: `${180 + i * 70}ms` }}>
              <Badge variant="outline">{d.day}</Badge>
              <p className="mt-3 flex items-center gap-2 text-lg font-semibold"><MapPin className="size-4 text-primary" />{d.place}</p>
              <p className="mt-1 text-sm text-muted-foreground">{d.note}</p>
            </div>
          ))}
        </section>
      </main>
      <form className="flex shrink-0 gap-2 border-t px-6 py-3"
        onSubmit={(e) => { e.preventDefault(); submitForm(e.currentTarget, "reply", { pending: "Reading…" }); }}>
        <Input name="text" placeholder="Change anything? Reply in your own words…" />
        <Attach />
        <Button type="submit">Send <ArrowRight /></Button>
      </form>
    </div>
  );
}
```
