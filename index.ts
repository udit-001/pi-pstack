/**
 * pi-pstack — thin adapter between pi's extension API and the harness module.
 *
 * Two responsibilities, both delegating entirely to deeper modules:
 *
 * 1. pstack harness: reads the vendored pstack sources, harness-core.ts
 *    generates the pi harness tree, resources_discover exposes its skills,
 *    /pstack-doctor reports problems.
 * 2. questionnaire tool: the pi example built out. questions-core.ts owns
 *    pure logic, questions-tui.ts owns the TUI component; this file wires
 *    them to pi.registerTool.
 */

import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync, chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	adapt,
	check,
	FRONTMATTER,
	mergeExtraSkills,
	renameCollidingSkills,
	type SkillRename,
	type SourceTree,
	type FileEntry,
	type HarnessConfig,
} from "./harness-core.ts";
import {
	answerText,
	normalizeQuestions,
	resultView,
	type QuestionnaireResult,
	type QuizQuestion,
} from "./questions-core.ts";
import { buildQuestionnaire, type TuiTheme } from "./questions-tui.ts";

// ─── Paths ───────────────────────────────────────────────────────────────────

const PKG = dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = join(PKG, "pstack");
const EXTRA_SOURCE_ROOT = join(PKG, "cursor-team-kit");
const GENERATED = join(getAgentDir(), "pi-pstack-gen");
const ADAPTER_DOC_PATH = join(PKG, "harness-data", "pi.md");
const GENERATED_README_PATH = join(PKG, "harness-data", "generated-readme.md");
const GITHUB_BASE = "https://github.com/cursor/plugins";
const PREAMBLE_TEMPLATE =
	"In pi, read [the pi harness adapter](../../docs/harness/pi.md) once per session before you follow this skill. It maps the Cursor names in pstack skills to pi.";

const CFG: HarnessConfig = {
	adapterDocName: "pi",
	adapterDocText: readText(ADAPTER_DOC_PATH, ""),
	generatedReadmeText: readText(GENERATED_README_PATH, ""),
	preambleTemplate: PREAMBLE_TEMPLATE,
	githubBase: GITHUB_BASE,
};

function readText(path: string, fallback: string): string {
	try {
		return existsSync(path) ? readFileSync(path, "utf8") : fallback;
	} catch {
		return fallback;
	}
}

// ─── Source reading (the adapter's only fs) ──────────────────────────────────

function readSource(root: string): SourceTree {
	const tree: SourceTree = new Map();
	const walk = (dir: string, rel: string): void => {
		for (const name of readdirSync(dir).sort()) {
			if (name === ".DS_Store" || name === "node_modules" || name === ".git") continue;
			const abs = join(dir, name);
			const path = rel ? `${rel}/${name}` : name;
			if (statSync(abs).isDirectory()) walk(abs, path);
			else {
				const entry: FileEntry = {
					bytes: readFileSync(abs),
					executable: (statSync(abs).mode & 0o111) !== 0,
				};
				tree.set(path, entry);
			}
		}
	};
	walk(root, "");
	return tree;
}

function writeTree(files: SourceTree): void {
	rmSync(GENERATED, { recursive: true, force: true });
	for (const [path, entry] of files) {
		const abs = join(GENERATED, path);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, entry.bytes);
		chmodSync(abs, entry.executable ? 0o755 : 0o644);
	}
}

// ─── Discover cache ──────────────────────────────────────────────────────────
//
// resources_discover fires on every session start and currently re-reads the
// whole vendored tree (~200 files) and rewrites the generated tree even when
// nothing changed. The output depends only on three inputs: the vendored
// sources, the two adapter docs, and the taken skill names (cwd-dependent).
// Fingerprint those (stat-only) and reuse the written tree when all three are
// unchanged. mtime+size, not content hashes: a git checkout bumps mtimes, and
// hashing 4.3 MB per session would defeat the point.

const CACHE_PATH = join(getAgentDir(), "pi-pstack-gen.cache.json");

type DiscoverCache = {
	key: string;
	skillPaths: string[]; // GENERATED-relative, already rename-resolved
	renames: SkillRename[];
};

function fingerprintTree(root: string): Array<[string, number, number, boolean]> | null {
	const out: Array<[string, number, number, boolean]> = [];
	const walk = (dir: string, rel: string): void => {
		for (const name of readdirSync(dir).sort()) {
			if (name === ".DS_Store" || name === "node_modules" || name === ".git") continue;
			const abs = join(dir, name);
			const st = statSync(abs);
			const path = rel ? `${rel}/${name}` : name;
			if (st.isDirectory()) walk(abs, path);
			else out.push([path, st.mtimeMs, st.size, (st.mode & 0o111) !== 0]);
		}
	};
	try {
		walk(root, "");
	} catch {
		return null;
	}
	return out;
}

function fingerprintFile(path: string): [string, number, number] | null {
	try {
		const st = statSync(path);
		return [path, st.mtimeMs, st.size];
	} catch {
		return null;
	}
}

function loadDiscoverCache(key: string): DiscoverCache | null {
	try {
		const cache = JSON.parse(readFileSync(CACHE_PATH, "utf8")) as DiscoverCache;
		if (cache.key !== key) return null;
		if (!existsSync(GENERATED)) return null;
		// The manifest alone is not proof: someone may have pruned the tree.
		// Re-stat the skill files the handler reports; they are all it needs.
		for (const rel of cache.skillPaths) {
			if (!existsSync(join(GENERATED, rel))) return null;
		}
		return cache;
	} catch {
		return null;
	}
}

// ─── Collision handling ──────────────────────────────────────────────────────

/**
 * Skill names pi already has from the dirs it reads before package skill
 * paths: ~/.agents/skills, the agent skills dir, and project .agents/skills
 * and .pi/skills up the cwd's ancestors to the repo root. Those win over our
 * skillPaths, so a shared name there means our copy is skipped unless renamed.
 */
function collectTakenSkillNames(cwd: string): Set<string> {
	const dirs = [join(homedir(), ".agents", "skills"), join(getAgentDir(), "skills")];
	for (let dir = resolve(cwd);; dir = dirname(dir)) {
		dirs.push(join(dir, ".agents", "skills"), join(dir, ".pi", "skills"));
		if (existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
	}
	const names = new Set<string>();
	for (const dir of dirs) {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			try {
				const text = readFileSync(join(dir, entry.name, "SKILL.md"), "utf8");
				names.add(text.match(FRONTMATTER)?.[1].match(/^name:\s*(\S+)\s*$/m)?.[1] ?? entry.name);
			} catch {
				// No SKILL.md: not a skill.
			}
		}
	}
	return names;
}

// ─── Questionnaire tool ──────────────────────────────────────────────────────

const QuestionnaireParams = Type.Object({
	questions: Type.Array(
		Type.Object({
			id: Type.String({ description: "Identifier you branch on later; still present in the returned text" }),
			label: Type.Optional(
				Type.String({ description: "One-word display name shown in the tab bar when asking 2+ questions (default Q1, Q2)" }),
			),
			prompt: Type.String({ description: "The question text as the user will read it — the ask alone; the TUI explains its own controls" }),
			options: Type.Array(
				Type.Object({
					value: Type.Optional(
						Type.String({ description: "Short stable token you branch on when the answer comes back (defaults to label)" })
					),
					label: Type.Optional(
						Type.String({ description: "The option text as the user will read it (defaults to value)" })
					),
					description: Type.Optional(
						Type.String({ description: "One-line helper below the option" }),
					),
					recommended: Type.Optional(
						Type.Boolean({ description: "Renders a Recommended badge next to the label. Exactly one option; keep it first, and say why in its description" }),
					),
				}),
				{ description: "2..6 concrete choices — each must change what you do next; every option needs a label or a value (they fill in for each other). Exactly one option carries recommended: true, and it sits first" },
			),
			allowOther: Type.Optional(
				Type.Boolean({ description: "Permit a free-text answer alongside the listed options (default true). Omit only when the user must pick one of the options" }),
			),
			multiSelect: Type.Optional(
				Type.Boolean({ description: "Accept several picks; the answer is the full set (default false = exactly one)" }),
			),
		}),
		{ description: "All blocking questions in one call — the user answers them in one pass. Returned text is one line per question: 'Label: user selected: N. Option label' or 'Label: user wrote: …'" },
	),
});

function registerQuestionnaire(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "questionnaire",
		label: "Questionnaire",
		description:
			"When a decision blocks progress and its options can be enumerated (2..6 concrete choices), ask through this tool — one call, all blocking questions, recommended option first. Each question takes one pick by default; set multiSelect: true to let the user pick several. Triggers: clarifying requirements, getting preferences, confirming a choice. Wording rules live in the ask-questions skill; non-interactive runs (pi -p, subagent children) have no UI and error — ask in plain text there.",
		promptSnippet: "questionnaire: ask the user 1..n questions with options (recommended first)",
		parameters: QuestionnaireParams,
		executionMode: "sequential",

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (ctx.mode !== "tui") {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: "questionnaire needs an interactive UI (pi TUI). Non-interactive runs have no UI: ask in plain text instead, one question at a time.",
						},
					],
					details: { questions: [], answers: [], cancelled: true } as QuestionnaireResult,
				};
			}
			const { questions, error } = normalizeQuestions(params.questions as QuizQuestion[]);
			if (error || questions.length === 0) {
				return {
					isError: true,
					content: [{ type: "text", text: `Invalid questionnaire: ${error}` }],
					details: { questions: [], answers: [], cancelled: true } as QuestionnaireResult,
				};
			}

			const result = await ctx.ui.custom<QuestionnaireResult>(
				(tui, theme, _kb, done) =>
					buildQuestionnaire(tui, theme as unknown as TuiTheme, questions, done),
			);

			return { content: [{ type: "text", text: answerText(result) }], details: result };
		},

		renderCall(args, theme) {
			const qs = (args.questions as QuizQuestion[] | undefined) ?? [];
			const labels = qs.map((q) => q.label ?? q.id).join(", ");
			let text = theme.fg("toolTitle", theme.bold("questionnaire "));
			text += theme.fg("muted", `${qs.length} question${qs.length !== 1 ? "s" : ""}`);
			if (labels) text += theme.fg("dim", ` (${labels})`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as QuestionnaireResult | undefined;
			if (!details) {
				const first = result.content[0];
				return new Text(first?.type === "text" ? first.text : "", 0, 0);
			}
			if (details.cancelled) return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			const view = resultView(details);
			const lines: string[] = [];
			// Header: count first (success when complete), questions answered of asked.
			const answered = view.rows.length;
			const total = details.questions.length;
			const countLine = details.cancelled
				? "cancelled"
				: `${answered} of ${total} answered`;
			lines.push(
				`${theme.fg("toolTitle", theme.bold("# Questions "))}${theme.fg("success", countLine)}`,
			);
			for (const row of view.rows) {
				if (expanded) {
					lines.push("");
					lines.push(theme.fg("muted", row.prompt));
					lines.push(theme.fg("text", row.answer));
				} else {
					const mark = row.written ? theme.fg("muted", "wrote ") : "";
					lines.push(
						`${theme.fg("muted", "· ")}${theme.fg("text", mark + row.labelsJoined)}`,
					);
				}
			}
			if (!expanded && total > answered) {
				lines.push(theme.fg("dim", `· ${total - answered} unanswered`));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}

// ─── Extension ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	let problems: string[] = [];
	let renames: SkillRename[] = [];

	const generate = (): SourceTree => {
		problems = [];
		try {
			if (!existsSync(SOURCE_ROOT) || !existsSync(EXTRA_SOURCE_ROOT)) {
				problems = [
					`pi-pstack: the vendored pstack tree is missing at ${SOURCE_ROOT} or ${EXTRA_SOURCE_ROOT}; reinstall the package or run scripts/sync-pstack.mjs from a checkout.`,
				];
				return new Map();
			}
			const source = mergeExtraSkills(readSource(SOURCE_ROOT), readSource(EXTRA_SOURCE_ROOT));
			const found = check(source, CFG.adapterDocText);
			if (found.length > 0) {
				problems = found;
				return new Map();
			}
			return adapt(source, CFG);
		} catch (error) {
			problems = [`pi-pstack: ${error instanceof Error ? error.message : String(error)}`];
			return new Map();
		}
	};

	pi.on("resources_discover", (event) => {
		const taken = collectTakenSkillNames(event.cwd);
		const key = JSON.stringify([
			fingerprintTree(SOURCE_ROOT),
			fingerprintTree(EXTRA_SOURCE_ROOT),
			fingerprintFile(ADAPTER_DOC_PATH),
			fingerprintFile(GENERATED_README_PATH),
			[...taken].sort(),
		]);

		const cached = loadDiscoverCache(key);
		if (cached) {
			renames = cached.renames;
			problems = [];
			return { skillPaths: cached.skillPaths.map((rel) => join(GENERATED, rel)) };
		}

		const generated = generate();
		if (generated.size === 0) {
			// Sources are broken; a stale manifest would keep reporting the old
			// healthy state, so drop it and let the next discover retry.
			try {
				rmSync(CACHE_PATH, { force: true });
			} catch {}
			return {};
		}
		const result = renameCollidingSkills(generated, taken);
		renames = result.renames;
		writeTree(result.files);
		const skillPaths = [...result.files.keys()]
			.filter((path) => /^skills\/[^/]+\/SKILL\.md$/.test(path));
		const cache: DiscoverCache = { key, skillPaths, renames: result.renames };
		try {
			writeFileSync(CACHE_PATH, JSON.stringify(cache));
		} catch {}
		return skillPaths.length > 0
			? { skillPaths: skillPaths.map((path) => join(GENERATED, path)) }
			: {};
	});

	registerQuestionnaire(pi);

	pi.registerCommand("pstack-doctor", {
		description: "Report pi-pstack harness state and problems",
		handler: async (_args, ctx) => {
			generate();
			const renameNote =
				renames.length > 0
					? `\nRenamed for name collisions: ${renames.map((r) => `${r.from} -> ${r.to}`).join(", ")}`
					: "";
			const message =
				problems.length === 0
					? `pi-pstack: healthy.\nSources: ${SOURCE_ROOT}, ${EXTRA_SOURCE_ROOT}\nGenerated tree: ${GENERATED}${renameNote}`
					: `pi-pstack problems (${problems.length}):\n${problems.join("\n")}`;
			await ctx.ui.notify(message, problems.length === 0 ? "info" : "error");
		},
	});
}
