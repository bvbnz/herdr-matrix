// Sample agents for looking at the recap view without real ones. Only a block
// or window opened with props { view: "recap", demo: true } uses it.

const T0 = Date.now();
const ago = (ms) => T0 - ms;

const program = (key, name) => ({ key, name, icon: null, tint: false, tile: null, color: null, shell: false, agent: true });
const CLAUDE = program("claude", "Claude Code");

const AGENTS = [
  { address: "demo-1", space: "s1", space_name: "Website", tab: "b1", tab_name: "1", status: "blocked", seq: 90, title: "✳ Booking flow" },
  { address: "demo-2", space: "s2", space_name: "Design system", tab: "b2", tab_name: "Tokens", status: "blocked", seq: 88, title: "✳ Colour tokens" },
  { address: "demo-3", space: "s3", space_name: "Docs", tab: "b3", tab_name: "1", status: "done", seq: 80, title: "✳ Install guide" },
  { address: "demo-4", space: "s4", space_name: "API", tab: "b4", tab_name: "1", status: "working", seq: 86, title: "✳ Token refresh" },
  { address: "demo-5", space: "s4", space_name: "API", tab: "b5", tab_name: "2", status: "working", seq: 84, title: "✳ Research" },
  { address: "demo-6", space: "s5", space_name: "Marketing", tab: "b6", tab_name: "1", status: "idle", seq: 40, title: "✳ Launch email" },
  { address: "demo-7", space: "s6", space_name: "Mobile app", tab: "b7", tab_name: "Review", status: "idle", seq: 30, title: "Codex", app: "codex", program: program("codex", "Codex") },
].map((a, i) => ({
  pane: `p${i}`, tab_index: 1, app: "claude-code", program: CLAUDE, pinned: a.address === "demo-6", focused: a.address === "demo-4", ...a,
}));

const TERMINALS = [
  { address: "demo-k1", parent: "demo-4", name: "lint-runner", state: "live", status: "working", program: program("shell", "zsh") },
  { address: "demo-k2", parent: "demo-4", name: "api-tests", state: "live", status: "blocked", program: CLAUDE },
];

const ctx = (tokens, window = 1_000_000) => ({ tokens, window, percent: (100 * tokens) / window, compactAt: window - 33_000, exact: true });
const sub = (id, description, status, phase, tool, context, endedAt) => ({
  id, description, type: "general-purpose", model: "claude-sonnet-5-5", status, startedAt: ago(300_000), lastAt: ago(5000),
  endedAt, phase, tool, context, tokens: context, calls: 12, lastWords: "", background: false,
});

const SESSIONS = {
  "demo-1": { name: "Fix the booking calendar", lastAt: ago(95_000), asking: false, context: ctx(412_000), lastWords: "I need to run the migration.",
    turn: { count: 9, startedAt: ago(240_000), phase: "calling", tool: "Bash", toolDetail: "npm run migrate" }, subagents: [] },
  "demo-2": { name: "Rename the colour tokens", lastAt: ago(420_000), asking: true, context: ctx(96_000, 200_000), lastWords: "Which names do you want for the colour tokens?",
    turn: { count: 4, startedAt: ago(500_000), phase: "calling", tool: "AskUserQuestion", toolDetail: "" }, subagents: [] },
  "demo-3": { name: "Write the install guide", lastAt: ago(1_900_000), asking: false, context: ctx(850_000), lastWords: "The guide is done. I checked every step on a clean machine and fixed three screenshots.",
    turn: { count: 12, startedAt: ago(900_000), phase: "writing", tool: null }, subagents: [] },
  "demo-4": { name: "Add token refresh to the API", lastAt: ago(250_000), asking: false, context: ctx(310_000),
    turn: { count: 3, startedAt: ago(250_000), phase: "calling", tool: "Bash", toolDetail: "npm run test:auth" },
    subagents: [
      sub("a1", "Read the auth middleware", "running", "calling", "Read", 41_000),
      sub("a2", "Check the token expiry rules", "failed", "idle", null, 12_000, Date.now() - 2000),
      sub("a3", "Old task", "done", "idle", null, 9_000, ago(600_000)),
    ] },
  "demo-5": { name: "Compare rate limit libraries", lastAt: ago(70_000), asking: false, context: ctx(64_000),
    turn: { count: 2, startedAt: ago(70_000), phase: "thinking", tool: null },
    subagents: [sub("b1", "Search the rate limiter docs", "running", "calling", "WebSearch", 22_000)] },
  "demo-6": { name: "Launch email", lastAt: ago(9_000_000), asking: false, context: ctx(820_000), lastWords: "The draft is ready in docs/launch-email.md.",
    turn: { count: 6, startedAt: ago(4_000_000), phase: "writing", tool: null }, subagents: [] },
};

const SCREENS = {
  "demo-1": [
    "⏺ Bash(npm run migrate)",
    "",
    " Bash command",
    "",
    "   npm run migrate",
    "   Run the database migration",
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. Yes, and don't ask again for npm run commands in /home/sam/projects/web",
    "   3. No, and tell Claude what to do differently (esc)",
  ].join("\n"),
  "demo-2": [
    "Which names do you want for the colour tokens?",
    "",
    "❯ 1. Primary, Secondary, Accent",
    "     The names the theme uses",
    "  2. Brand, Surface, Signal",
    "     The names from the design review",
    "  3. Type something.",
    "────────────────────",
    "  4. Chat about this",
    "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n"),
};

export const demo = {
  agents: () => AGENTS,
  terminals: () => TERMINALS,
  session: (address) => SESSIONS[address] ?? null,
  screen: (address) => SCREENS[address] ?? "",
};
