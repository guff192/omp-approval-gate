import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const GATED: Record<string, true> = {
	bash: true, write: true, edit: true, ast_edit: true, eval: true, read: true, grep: true, glob: true,
};
const MAX_LINES = 20;
const MAX_CHARS = 2000;
const MAX_LABEL = 100;

const YES = "Yes";
const EXACT = "Yes, this exact call for this session";
const TOOL = "Yes, any call of this tool for this session";
const NO = "No";
const NO_REASON = "No, with a reason";

// Bash commands that run other commands or change the folder. The gate cannot
// see what they do, so it treats a call that uses them as unreadable.
const WRAPPERS: Record<string, true> = {
	cd: true, pushd: true, popd: true, source: true, ".": true, eval: true, exec: true, sudo: true,
	env: true, xargs: true, sh: true, bash: true, zsh: true, nohup: true, time: true, command: true,
	builtin: true, watch: true,
};

const USER_RULES_FILE = join(homedir(), ".omp", "agent", "approval-gate.json");

// Module level: shared by the main agent and all subagents.
const allowedCalls = new Set<string>();
const allowedTools = new Set<string>();
const warned = new Set<string>();

// The sound uses afplay and the banner uses osascript, so both are macOS only.
const IS_MAC = process.platform === "darwin";
// Prompt sound. In memory only: /gate-sound turns it on or off for this process.
let soundEnabled = IS_MAC;
// Desktop notification. In memory only: /gate-notify turns it on or off for this process.
let notifyEnabled = IS_MAC;
const ALERT_SOUND = "/System/Library/Sounds/Glass.aiff";
const ALERT_DELAY_MS = 20_000;
const ALERT_REPEAT_MS = 15_000;

type Effect = "allow" | "deny";
interface Rule {
	tool: string;
	effect: Effect;
	paths?: string[];
	file: string;
}
interface Unit {
	tool: string; // the gated tool name
	key: string; // the bash command word, or the tool name
	paths: string[] | null; // null when the gate cannot read the paths
	reach?: Array<{ folder: string; depth: number }>; // folders whose contents a listing or search exposes, to `depth` levels
}

type UiContext = { hasUI: boolean; ui: { notify(message: string, type?: "info" | "warning" | "error"): void } };

interface RuleFile {
	rules: Array<{ tool: string; effect: Effect; paths?: string[] }>;
}
interface RuleSchema {
	parse(data: unknown): RuleFile;
}

function warnOnce(ctx: UiContext, message: string): void {
	if (warned.has(message)) return;
	warned.add(message);
	if (ctx.hasUI) ctx.ui.notify(message, "warning");
}

// ---------- paths ----------

function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

function tilde(p: string): string {
	const home = homedir();
	if (p === home) return "~";
	return p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p;
}

// Resolve `..` and symlinks. A path that does not exist yet resolves through
// its nearest existing ancestor.
function realPath(p: string): string {
	let current = resolve(p);
	const rest: string[] = [];
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) return resolve(p);
		rest.unshift(basename(current));
		current = parent;
	}
	return join(realpathSync(current), ...rest);
}

function inside(p: string, folder: string): boolean {
	return p === folder || p.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

function folderOf(p: string): string {
	try {
		if (statSync(p).isDirectory()) return p;
	} catch {
		// does not exist: use the parent folder
	}
	return dirname(p);
}

// ---------- rule files ----------

function parseRuleFile(file: string, baseDir: string | undefined, schema: RuleSchema): Rule[] {
	if (!existsSync(file)) return [];
	let parsed: RuleFile;
	try {
		parsed = schema.parse(JSON.parse(readFileSync(file, "utf8")));
	} catch (error) {
		throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parsed.rules.map((raw, index): Rule => {
		const { tool, effect, paths } = raw;
		if (paths === undefined) return { tool, effect, file };
		const resolved = paths.map(p => {
			const expanded = expandHome(p);
			if (isAbsolute(expanded)) return realPath(expanded);
			if (baseDir === undefined) {
				throw new Error(`${file}: rule ${index + 1} path "${p}" must be absolute or start with ~`);
			}
			return realPath(resolve(baseDir, expanded));
		});
		return { tool, effect, paths: resolved, file };
	});
}

// Read on every gated call. A bad file is ignored, with a warning.
function loadRules(ctx: UiContext & { cwd: string }, schema: RuleSchema): Rule[] {
	const sources: Array<[string, string | undefined]> = [
		[USER_RULES_FILE, undefined],
		[join(ctx.cwd, ".omp", "approval-gate.json"), ctx.cwd],
	];
	const rules: Rule[] = [];
	for (const [file, baseDir] of sources) {
		try {
			rules.push(...parseRuleFile(file, baseDir, schema));
		} catch (error) {
			warnOnce(ctx, `approval-gate: ignoring rule file. ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return rules;
}

// ---------- reading a call ----------

const GLOB_CHARS = /[*?[{]/;

// Split a bash command into commands. Return null when any part is unreadable:
// pipes, redirects, subshells, variables, globs, wrappers or an open quote.
function parseBash(command: string, cwd: string): Unit[] | null {
	const commands: string[][] = [];
	let words: string[] = [];
	let word = "";
	let has = false;
	const endWord = () => {
		if (has) words.push(word);
		word = "";
		has = false;
	};
	const endCommand = () => {
		endWord();
		if (words.length > 0) commands.push(words);
		words = [];
	};

	let i = 0;
	while (i < command.length) {
		const c = command[i];
		if (c === "'") {
			const end = command.indexOf("'", i + 1);
			if (end < 0) return null;
			word += command.slice(i + 1, end);
			has = true;
			i = end + 1;
		} else if (c === '"') {
			has = true;
			i++;
			for (;;) {
				const d = command[i];
				if (d === undefined || d === "$" || d === "`") return null;
				if (d === '"') {
					i++;
					break;
				}
				if (d === "\\") {
					const next = command[i + 1];
					if (next === undefined) return null;
					if (next === '"' || next === "\\" || next === "$" || next === "`") {
						word += next;
						i += 2;
						continue;
					}
				}
				word += d;
				i++;
			}
		} else if (c === "\\") {
			const next = command[i + 1];
			if (next === undefined || next === "\n") return null;
			word += next;
			has = true;
			i += 2;
		} else if (c === " " || c === "\t") {
			endWord();
			i++;
		} else if (c === "\n" || c === ";") {
			endCommand();
			i++;
		} else if (c === "&" || c === "|") {
			if (command[i + 1] !== c) return null;
			endCommand();
			i += 2;
		} else if ("<>()`${}*?[".includes(c)) {
			return null;
		} else if (c === "#" && !has) {
			return null;
		} else if (c === "~" && !has) {
			const next = command[i + 1];
			if (next !== undefined && next !== "/" && next !== " " && next !== "\t" && next !== "\n" && next !== ";") {
				return null;
			}
			word += homedir();
			has = true;
			i++;
		} else {
			word += c;
			has = true;
			i++;
		}
	}
	endCommand();
	if (commands.length === 0) return null;

	const realCwd = realPath(cwd);
	const units: Unit[] = [];
	for (const [first, ...args] of commands) {
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return null;
		const key = basename(first);
		if (Object.hasOwn(WRAPPERS, key)) return null;
		const candidates = first.includes("/") ? [first] : [];
		for (const arg of args) {
			let candidate = arg;
			if (arg.startsWith("-")) {
				const eq = arg.indexOf("=");
				if (eq < 0) continue;
				candidate = arg.slice(eq + 1);
			}
			if (candidate === "") continue;
			if (
				candidate.includes("/") ||
				candidate === "." ||
				candidate === ".." ||
				existsSync(resolve(cwd, candidate))
			) {
				candidates.push(candidate);
			}
		}
		const paths = new Set<string>([realCwd]);
		for (const candidate of candidates) paths.add(realPath(resolve(cwd, candidate)));
		units.push({ tool: "bash", key, paths: [...paths] });
	}
	return units;
}

function editPaths(input: Record<string, unknown>): string[] {
	return [...String(input.input ?? "").matchAll(/^\[(.+?)#[0-9A-Za-z]+\]$/gm)].map(m => m[1]);
}

// Cut a glob down to its leading folder, so "src/**/*.ts" becomes "src".
function globBase(p: string): string {
	const parts = p.split("/");
	const kept: string[] = [];
	for (const part of parts) {
		if (GLOB_CHARS.test(part)) break;
		kept.push(part);
	}
	return kept.join("/") || ".";
}

function isDir(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

// Cut a trailing selector such as ":50-100" or ":raw" from a path. A path that
// exists as written is kept whole.
function stripSelector(p: string, cwd: string): string {
	let candidate = p;
	while (candidate.includes(":") && !existsSync(resolve(cwd, expandHome(candidate)))) {
		candidate = candidate.slice(0, candidate.lastIndexOf(":"));
	}
	return existsSync(resolve(cwd, expandHome(candidate))) ? candidate : p;
}

// read, grep and glob take a ";" separated list of paths. URLs are not files, so
// they are skipped, except file:// URLs. A call with no file path is not gated.
function analyzeReadTool(toolName: string, input: Record<string, unknown>, cwd: string): Unit[] {
	const raw = typeof input.path === "string" && input.path.trim() !== "" ? input.path : ".";
	const paths: string[] = [];
	const reach: Array<{ folder: string; depth: number }> = [];
	for (const entry of raw.split(";").map(e => e.trim())) {
		if (entry === "" || entry.startsWith("!")) continue;
		let target = entry;
		if (URL_SCHEME.test(entry)) {
			if (!entry.startsWith("file://")) continue;
			target = fileURLToPath(entry);
		}
		if (!GLOB_CHARS.test(target)) target = stripSelector(target, cwd);
		const real = realPath(resolve(cwd, expandHome(globBase(target))));
		paths.push(real);
		// A folder read lists two levels of names. grep and glob walk the whole tree.
		if (isDir(real)) reach.push({ folder: real, depth: toolName === "read" ? 2 : Number.POSITIVE_INFINITY });
	}
	if (paths.length === 0) return [];
	return [{ tool: toolName, key: toolName, paths, reach }];
}

// The first protected folder that a folder listing or search would expose.
function reachedFolder(unit: Unit, protectedFolders: string[]): { folder: string; from: string } | undefined {
	for (const { folder: from, depth } of unit.reach ?? []) {
		for (const folder of protectedFolders) {
			if (folder === from || !inside(folder, from)) continue;
			if (folder.slice(from.length).split(sep).filter(Boolean).length <= depth) return { folder, from };
		}
	}
	return undefined;
}

function analyze(toolName: string, input: Record<string, unknown>, cwd: string): Unit[] {
	const unit = (paths: string[] | null): Unit[] => [{ tool: toolName, key: toolName, paths }];
	const toPaths = (raw: string[]) => raw.map(p => realPath(resolve(cwd, expandHome(p))));
	switch (toolName) {
		case "bash": {
			const command = typeof input.command === "string" ? input.command : "";
			return parseBash(command, cwd) ?? unit(null);
		}
		case "write": {
			const p = input.path ?? input.file_path;
			return unit(typeof p === "string" && p !== "" ? toPaths([p]) : null);
		}
		case "edit": {
			const paths = editPaths(input);
			return unit(paths.length > 0 ? toPaths(paths) : null);
		}
		case "ast_edit": {
			const raw = input.paths;
			if (!Array.isArray(raw) || raw.length === 0 || raw.some(p => typeof p !== "string")) return unit(null);
			return unit(toPaths(raw.map(p => globBase(String(p)))));
		}
		case "read":
		case "grep":
		case "glob":
			return analyzeReadTool(toolName, input, cwd);
		default:
			return unit(null);
	}
}

// ---------- rule decision ----------

interface Verdict {
	deny?: string;
	allowed: boolean;
}

function decide(units: Unit[], rules: Rule[]): Verdict {
	let allowed = true;
	for (const unit of units) {
		const matching = rules.filter(rule => rule.tool === "*" || rule.tool === unit.tool || rule.tool === unit.key);
		for (const rule of matching) {
			if (rule.effect !== "deny") continue;
			if (rule.paths === undefined) {
				return { deny: `Blocked by rule: ${rule.tool} is denied for all calls (${rule.file})`, allowed: false };
			}
			const hit = unit.paths?.find(p => rule.paths?.some(f => inside(p, f)));
			if (hit !== undefined) {
				return { deny: `Blocked by rule: ${rule.tool} is denied for ${tilde(hit)} (${rule.file})`, allowed: false };
			}
			const reached = reachedFolder(unit, rule.paths);
			if (reached !== undefined) {
				return {
					deny: `Blocked by rule: ${rule.tool} is denied for ${tilde(reached.folder)} (${rule.file}). This ${unit.tool} call would reach it through ${tilde(reached.from)}. Use a narrower path.`,
					allowed: false,
				};
			}
		}
		const allows = matching.filter(rule => rule.effect === "allow");
		const covered =
			allows.some(rule => rule.paths === undefined) ||
			(unit.paths !== null &&
				unit.paths.length > 0 &&
				unit.paths.every(p => allows.some(rule => rule.paths?.some(f => inside(p, f)))));
		if (!covered) allowed = false;
	}
	return { allowed };
}

// ---------- "always allow" choice ----------

interface Always {
	key: string;
	folders: string[];
	label: string;
}

function buildAlways(toolName: string, units: Unit[]): Always | undefined {
	const all: string[] = [];
	for (const unit of units) {
		if (unit.paths === null) return undefined;
		all.push(...unit.paths);
	}
	const folders = [...new Set(all.map(folderOf))];
	if (folders.length === 0) return undefined;
	const key = toolName === "bash" && units.length === 1 ? units[0].key : toolName;
	let shown = folders.map(tilde).join(", ");
	if (shown.length > MAX_LABEL) shown = `${folders.length} folders`;
	return { key, folders, label: `Yes, and always allow ${shown} for ${key}` };
}

function saveAlways(ctx: UiContext, always: Always, schema: RuleSchema): void {
	try {
		const existing: RuleFile = existsSync(USER_RULES_FILE)
			? schema.parse(JSON.parse(readFileSync(USER_RULES_FILE, "utf8")))
			: { rules: [] };
		const rules = [...existing.rules];
		for (const folder of always.folders) {
			const stored = tilde(folder);
			const duplicate = rules.some(
				rule =>
					rule.tool === always.key &&
					rule.effect === "allow" &&
					rule.paths?.length === 1 &&
					realPath(expandHome(rule.paths[0])) === folder,
			);
			if (!duplicate) rules.push({ tool: always.key, effect: "allow", paths: [stored] });
		}
		mkdirSync(dirname(USER_RULES_FILE), { recursive: true });
		writeFileSync(USER_RULES_FILE, `${JSON.stringify({ rules }, null, 2)}\n`);
	} catch (error) {
		warnOnce(
			ctx,
			`approval-gate: could not save the rule to ${USER_RULES_FILE}. ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// ---------- prompt text ----------

function truncate(text: string): string {
	const lines = text.split("\n");
	let out = lines.slice(0, MAX_LINES).join("\n");
	let hidden = Math.max(0, lines.length - MAX_LINES);
	if (out.length > MAX_CHARS) {
		out = out.slice(0, MAX_CHARS);
		hidden = Math.max(hidden, 1);
	}
	return hidden > 0 ? `${out}\n... ${hidden} more line(s)` : out;
}

function describeOp(op: unknown): string {
	if (op && typeof op === "object" && "pat" in op && "out" in op) {
		return `${String(op.pat)} -> ${String(op.out)}`;
	}
	return JSON.stringify(op);
}

function describe(toolName: string, input: Record<string, unknown>): string {
	switch (toolName) {
		case "bash":
			return String(input.command ?? "");
		case "eval":
			return String(input.code ?? "");
		case "write":
			return String(input.path ?? "");
		case "read":
		case "glob":
			return String(input.path ?? "");
		case "grep":
			return `${String(input.pattern ?? "")}\nin ${String(input.path ?? ".")}`;
		case "edit": {
			const paths = editPaths(input);
			return paths.length > 0 ? paths.join("\n") : "(unknown path)";
		}
		case "ast_edit": {
			const paths = Array.isArray(input.paths) ? input.paths.join(", ") : String(input.paths ?? "");
			const ops = Array.isArray(input.ops) ? input.ops.map(describeOp).join("\n") : "";
			return `${paths}\n${ops}`;
		}
		default:
			return JSON.stringify(input);
	}
}

// ---------- sound alert ----------

interface Timers {
	setTimeout(fn: () => void, ms: number): unknown;
	setInterval(fn: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
}

// While a prompt waits: stay quiet for ALERT_DELAY_MS, then play the sound
// every ALERT_REPEAT_MS. The returned function stops it. It uses the managed
// timers of the context, so a failure cannot crash the session.
function startAlert(ctx: Timers): () => void {
	if (!soundEnabled) return () => {};
	let player: ChildProcess | undefined;
	const ping = () => {
		if (!soundEnabled) return;
		player = spawn("afplay", [ALERT_SOUND], { stdio: "ignore" });
		player.on("error", () => {});
	};
	let repeat: unknown;
	const start = ctx.setTimeout(() => {
		ping();
		repeat = ctx.setInterval(ping, ALERT_REPEAT_MS);
	}, ALERT_DELAY_MS);
	return () => {
		ctx.clearTimer(start);
		if (repeat !== undefined) ctx.clearTimer(repeat);
		player?.kill();
	};
}

// ---------- desktop banner ----------

// Run osascript. The texts go in as arguments, so quotes in a command cannot
// break the script. Never rejects.
function osascript(lines: string[], args: string[]): Promise<{ code: number | null; stderr: string }> {
	const { promise, resolve } = Promise.withResolvers<{ code: number | null; stderr: string }>();
	const child = spawn("osascript", [...lines.flatMap(line => ["-e", line]), ...args], {
		stdio: ["ignore", "ignore", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", chunk => {
		stderr += String(chunk);
	});
	child.on("error", error => resolve({ code: null, stderr: error.message }));
	child.on("close", code => resolve({ code, stderr }));
	return promise;
}

async function notify(title: string, subtitle: string, body: string): Promise<void> {
	await osascript(
		[
			"on run argv",
			"display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)",
			"end run",
		],
		[title, subtitle, body],
	);
}

// Close every banner whose title text is `title`, through the Close action of
// the banner in Notification Center. This needs Automation access to System Events for the
// terminal app, and the Notification style of Script Editor set to Persistent.
// Otherwise the banner fades by itself and the script finds nothing to close.
const CLOSE_BANNER_SCRIPT = [
	"on run argv",
	"set wantTitle to item 1 of argv",
	"delay 0.5",
	'tell application "System Events"',
	'tell process "NotificationCenter"',
	"repeat with w in (every window)",
	"set els to entire contents of w",
	"set closeAct to missing value",
	"repeat with el in els",
	'set c to ""',
	"try",
	"set c to (class of el) as text",
	"end try",
	'if c is "group" then',
	"set closeAct to missing value",
	"try",
	"repeat with a in (every action of el)",
	'if ((name of a) as text) contains "Close" then set closeAct to a',
	"end repeat",
	"end try",
	'else if c is "static text" and closeAct is not missing value then',
	'set v to ""',
	"try",
	"set v to (value of el) as text",
	"end try",
	"if v is wantTitle then",
	"perform closeAct",
	"set closeAct to missing value",
	"end if",
	"end if",
	"end repeat",
	"end repeat",
	"end tell",
	"end tell",
	"end run",
];

async function closeBanner(ctx: UiContext, title: string, posted: Promise<void>): Promise<void> {
	await posted;
	const result = await osascript(CLOSE_BANNER_SCRIPT, [title]);
	if (result.code !== 0) {
		warnOnce(
			ctx,
			`approval-gate: could not close the banner. Allow your terminal app to control System Events under Privacy and Security, Automation. ${result.stderr.trim()}`,
		);
	}
}

// ---------- the gate ----------

export default function (pi: ExtensionAPI) {
	const z = pi.zod;
	const schema: RuleSchema = z.object({
		rules: z.array(
			z.object({
				tool: z.string().min(1),
				effect: z.enum(["allow", "deny"]),
				paths: z.array(z.string().min(1)).optional(),
			}),
		),
	});

	pi.registerCommand("gate-sound", {
		description: "Turn the approval prompt sound on or off: /gate-sound [on|off]",
		handler: async (args, ctx) => {
			if (!IS_MAC) return ctx.ui.notify("The prompt sound needs macOS", "warning");
			const arg = args.trim().toLowerCase();
			if (arg === "on") soundEnabled = true;
			else if (arg === "off") soundEnabled = false;
			else if (arg === "") soundEnabled = !soundEnabled;
			else return ctx.ui.notify("Usage: /gate-sound [on|off]", "warning");
			ctx.ui.notify(`Approval prompt sound is ${soundEnabled ? "on" : "off"}`, "info");
		},
	});

	pi.registerCommand("gate-notify", {
		description: "Turn the approval desktop notification on or off: /gate-notify [on|off]",
		handler: async (args, ctx) => {
			if (!IS_MAC) return ctx.ui.notify("Desktop notifications need macOS", "warning");
			const arg = args.trim().toLowerCase();
			if (arg === "on") notifyEnabled = true;
			else if (arg === "off") notifyEnabled = false;
			else if (arg === "") notifyEnabled = !notifyEnabled;
			else return ctx.ui.notify("Usage: /gate-notify [on|off]", "warning");
			ctx.ui.notify(`Approval desktop notification is ${notifyEnabled ? "on" : "off"}`, "info");
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!Object.hasOwn(GATED, event.toolName)) return undefined;

		const input = event.input as Record<string, unknown>;
		const units = analyze(event.toolName, input, ctx.cwd);
		const verdict = decide(units, loadRules(ctx, schema));
		if (verdict.deny !== undefined) return { block: true, reason: verdict.deny };

		if (allowedTools.has(event.toolName)) return undefined;
		const key = `${event.toolName}:${JSON.stringify(input)}`;
		if (allowedCalls.has(key)) return undefined;
		if (verdict.allowed) return undefined;

		if (!ctx.hasUI) {
			return { block: true, reason: "Blocked: approval required and no UI is available" };
		}

		const always = buildAlways(event.toolName, units);
		const choices = [YES, EXACT, TOOL, ...(always ? [always.label] : []), NO, NO_REASON];
		const detail = truncate(describe(event.toolName, input));
		let banner: { title: string; posted: Promise<void> } | undefined;
		if (notifyEnabled) {
			const name = (await pi.getSessionName()) || ctx.sessionManager.getSessionId().slice(0, 8);
			const agent = ctx.agent.kind === "sub" ? ` (${ctx.agent.name})` : "";
			const firstLine = detail.split("\n").find(line => line.trim() !== "") ?? "";
			const title = `omp: ${name}${agent}`;
			banner = { title, posted: notify(title, `Allow ${event.toolName}?`, firstLine.slice(0, 200)) };
		}
		const stopAlert = startAlert(ctx);
		let choice: string | undefined;
		try {
			choice = await ctx.ui.select(`Allow ${event.toolName}?\n\n${detail}`, choices);
		} finally {
			stopAlert();
			if (banner) void closeBanner(ctx, banner.title, banner.posted);
		}

		if (always && choice === always.label) {
			saveAlways(ctx, always, schema);
			return undefined;
		}
		switch (choice) {
			case YES:
				return undefined;
			case EXACT:
				allowedCalls.add(key);
				return undefined;
			case TOOL:
				allowedTools.add(event.toolName);
				return undefined;
			case NO_REASON: {
				const reason = (await ctx.ui.input("Reason for blocking (sent to the model)"))?.trim();
				return { block: true, reason: reason || "Blocked by user" };
			}
			default:
				return { block: true, reason: "Blocked by user" };
		}
	});
}
