// What the map and plan panels share about agents: the name a person knows an
// agent by, the chip that shows one and takes you to it, and hc's refusals
// in plain words.

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run } from "herdr";
import { C, FONT, statusColour } from "../kit/theme.js";
import { dot, programIcon } from "../kit/ui.js";
import { cut } from "../kit/format.js";

// Drops what an agent puts before its title: a status glyph or a spinner.
const clean = (s) => String(s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").trim();

/** An agent as the sidebar names it: its space, then its own title or a named tab. */
export function agentName(a) {
  if (!a) return "";
  const t = clean(a.title);
  const telling = t && t !== a.program?.name && t.toLowerCase() !== a.program?.key && !/^[~/]/.test(t) && t !== a.address;
  const tab = a.tab_name && !/^\d+$/.test(a.tab_name) ? a.tab_name : "";
  const detail = telling ? t : tab;
  return detail ? `${a.space_name} · ${detail}` : a.space_name;
}

export const STATUS_WORDS = { working: "working", blocked: "waiting for you", done: "done", idle: "idle" };

/** A chip for an agent: its status, its program and its name. A click goes to it. */
export function agentChip(id, a, { max = 150 } = {}) {
  const colour = statusColour(a.status);
  const word = STATUS_WORDS[a.status] ?? a.status;
  return h_flex().id(id).flex_none().gap(5).h(20).px(7).items_center().rounded(10)
    .border_1().border_color(colour).bg(C.black).cursor_pointer()
    .hover((s) => s.bg(C.hover))
    .tooltip(`${agentName(a)} is ${word}. Click to go to it.`)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => {
      cx.stop_propagation();
      run("agent.focus", { terminal: a.address });
    })
    .child(dot(colour, a.status === "working" || a.status === "blocked", 6))
    .child(programIcon(a.program, 11, colour))
    .child(div().max_w(max).truncate().font_family(FONT.mono).text_size(9.5).text_color(C.white).child(agentName(a)));
}

/** Why `hc send` didn't deliver, in words: `what` is "the task" or "your reply". */
export function sendError(r, name, what) {
  const who = cut(name, 40);
  if (r.code === 9) return `${who} is waiting for you, so it can't take ${what} now. Answer it in its terminal first.`;
  let why = (r.stderr || "").trim();
  try {
    why = JSON.parse(why).error?.message ?? why;
  } catch (_e) { /* plain text */ }
  return `${who} didn't get ${what}: ${cut(why || "hc stopped without saying why", 90)}`;
}
