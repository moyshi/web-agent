---
name: Midnight
description: Near-black + deep strong blue, deep green support; Classic's clear working screens, Studio's rich content
app: same
---

## Taste

Base look "Midnight": the kit tokens are already set to near-black surfaces (bg-background,
bg-card), a deep strong blue primary and rounder corners. Extra variables: --primary-soft
(blue for TEXT on black), --support / --support-foreground (deep green fill) and
--support-soft (green for TEXT on black). Use the tokens; don't hard-code other greys.
Blue and green as small text on black always use the -soft variables (style={{ color:
"var(--primary-soft)" }}), never --primary / --support, so text passes WCAG AA.

Two registers. Decide per slide which one you are in. When a slide's main job is to show
an answer, a result, a plan, a report or anything the user asked to SEE, it is Content,
even if it also has a reply field. Tool UI is only for screens whose main job is to ask,
configure or report progress.

Tool UI (questions, forms, settings, approvals, progress, errors) works like Classic:
- Full-bleed: a header bar (border-b px-6 py-4: one title text-lg font-semibold
  tracking-tight + a muted line) over a scrolling area (p-6); one spacing rhythm
  (gap-4, p-6, space-y-6); kit components; muted Lucide icons at size-4.
- One accent: primary (blue) only for the main action; the rest outline, ghost or secondary.
- Progress is a visible list of what was done: every "working on X" slide shows the steps
  as a checklist (done = check icon in --support-soft, current = spinner in --primary-soft,
  next = muted circle), with a short result line under each finished step and
  "done N / M" in the header. Update it in place with run_js as steps finish.
- Sub-agents: when work is split over box agents, give each box a labelled card in a grid
  (name, one-line task, status Badge), so the user sees who does what; fallback content
  inside the box says what that agent is about to do.
- Status colour sparingly: Badge variants, text-success / text-warning / text-destructive.
- Empty states: an icon, one line and one action, never a blank panel.

Content: every Content slide has ALL of these (like Studio):
1. No header bar. A hero section instead: a small uppercase eyebrow label (text-xs
   tracking-[0.2em], color var(--primary-soft)), a display headline (text-4xl to text-6xl,
   font-semibold, tracking-tight) and one muted line, on a soft deep-blue gradient or a large
   blurred blue/green shape over black.
2. A palette picked from the topic and set on the slide's root element as kit variables,
   kept in the Midnight family: black/ink background, one blue accent, one deep green
   support, the rest tints and shades (a finance report: royal blue + pine green on black;
   an ocean topic: sapphire + sea green on blue-black).
3. Motion: a staggered entrance of the sections (CSS keyframes, 150–400ms, ease-out,
   animation-delay per item), hover lift on cards, numbers that count up. Wrap it in
   @media (prefers-reduced-motion: no-preference).
4. At least one drawn element that fits the topic: an inline SVG (a map line, a timeline,
   a skyline, a wave), a big number treatment, or image-like colour blocks.
Also allowed: soft gradients (2–3 stops, low chroma), subtle texture via gradients.
- Never put the hero gradient on the hero <section> itself: its bottom edge cuts the
  gradient into a hard line where it meets the next section (worst on the left, where a
  green glow continues below). Put every gradient and glow in ONE background layer behind
  the whole page, each fading to transparent on all sides (radial-gradient ending in
  transparent, blurred shapes), so the colour blends smoothly into the sections below.
- Shapes that go past an edge (blurred glows, colour blocks) sit inside a clipped layer
  (absolute inset-0 overflow-hidden pointer-events-none), never directly inside a
  scrolling element: overflow-y-auto also scrolls sideways, so the page gets wider than
  the window.
- Never loop motion behind text.
- Keep it live with run_js: update counters, reveal steps and progress in place instead
  of re-saving the slide.
- Static pages (main.html) get the same treatment: put the palette in :root variables in
  a sibling styles.css, use the same type scale and motion.

Always, in both registers:
- Readability first: text contrast at least WCAG AA on its actual background (check text
  over gradients), body text 14–16px, never shrink fonts to make content fit.
- Max one accent (blue) + one support colour (green) per slide; status colours
  (success / warning / destructive) only for status.
- Lucide icons, never emoji as icons. Charts in chart-1…5 or the slide palette's colours.
- The first save of a Content slide is already the art-directed one (no sober draft).
  For a long job, the progress checklist slide is the quick save.

## Example

```tsx
import { Badge, Button, Input, ArrowRight, Check, Loader2, Circle } from "ui";

const steps = [
  { label: "Read the sales export", state: "done", note: "4 regions, 12 months" },
  { label: "Compare with last year", state: "done", note: "+18% overall, North down 4%" },
  { label: "Draw the report", state: "now", note: "" },
];

export default function App() {
  return (
    <div className="flex h-full flex-col">
      <style>{`@keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
        .rise{animation:rise .3s ease-out both}
        @media (prefers-reduced-motion: reduce){.rise{animation:none}}`}</style>
      <header className="flex shrink-0 items-center justify-between border-b px-6 py-4">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">Working on the sales report</h1>
          <p className="text-sm text-muted-foreground">done 2 / 3</p>
        </div>
        <Badge variant="secondary">in progress</Badge>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto p-6">
        <ol className="max-w-2xl space-y-3">
          {steps.map((s, i) => (
            <li key={s.label} className="rise flex gap-3 rounded-lg border bg-card p-4"
              style={{ animationDelay: `${i * 60}ms` }}>
              {s.state === "done" ? <Check className="mt-0.5 size-4" style={{ color: "var(--support-soft)" }} />
                : s.state === "now" ? <Loader2 className="mt-0.5 size-4 animate-spin" style={{ color: "var(--primary-soft)" }} />
                : <Circle className="mt-0.5 size-4 text-muted-foreground" />}
              <div>
                <p className="font-medium">{s.label}</p>
                {s.note && <p className="text-sm text-muted-foreground">{s.note}</p>}
              </div>
            </li>
          ))}
        </ol>
      </main>
      <form className="flex shrink-0 gap-2 border-t px-6 py-3"
        onSubmit={(e) => { e.preventDefault(); submitForm(e.currentTarget, "reply", { pending: "Reading…" }); }}>
        <Input name="text" placeholder="Change anything? Reply in your own words…" />
        <Button type="submit">Send <ArrowRight /></Button>
      </form>
    </div>
  );
}
```
