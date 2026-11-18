// The commands as src/main.ts runs them, against a stand-in for the Obsidian app: an in-memory
// vault, a model that replies with a fixed string, and Notices recorded instead of shown.
// Each test states what a user would have seen; it fails when the guard is taken out of main.ts.
import { beforeEach, describe, expect, it } from "vitest";
import { renderInterviewPrep } from "../src/core/interview";
import { renderPostingNote } from "../src/core/note";
import { upsertSection } from "../src/core/sections";
import { renderTailoring } from "../src/core/tailor";
import type { NoteInfo, VaultAccess } from "../src/core/vault";
import JobHuntCompanionPlugin from "../src/main";
import { DEFAULT_SETTINGS, type JobHuntSettings } from "../src/settings";
import { Notice, TFile } from "./obsidian-mock";

const NOTE = "Jobs/Acme - Engineer.md";
const RESUME = "# Me\n\n- Built an Airflow DAG that loads sensor data into BigQuery\n- Wrote Python ingestion services with pytest coverage above 90%\n";

function postingNote(): string {
	return renderPostingNote({ company: "Acme", role: "Engineer", location: "", remote: "", deadline: null, salary: "", requirements: ["2+ years writing production Python"], niceToHave: [], keywords: ["python"], emails: [], url: "", postingText: "A posting that is long enough to be one.", today: "2026-11-01" });
}

const QUESTIONS = JSON.stringify({ questions: [{ kind: "technical", question: "How do you test a Python service?", checking: "Testing habits." }] });
const TAILORING = JSON.stringify({ matches: [{ requirement: "2+ years writing production Python", bullet: "Wrote Python ingestion services with pytest coverage above 90%" }], gaps: ["dbt"], rewordings: [] });

const TAILORING_2 = JSON.stringify({ matches: [], gaps: ["kubernetes"], rewordings: [{ original: "Built an Airflow DAG that loads sensor data into BigQuery", suggestion: "Built and ran an Airflow DAG that loads sensor data into BigQuery" }] });
const QUESTIONS_2 = JSON.stringify({ questions: [{ kind: "behavioural", question: "Tell me about a deadline you missed.", checking: "Ownership." }] });

/** `data` is what the plugin's data.json holds when the plugin starts (null: first start). */
function harness(files: Record<string, string>, reply: string | Error, settings: Partial<JobHuntSettings> = {}, data: unknown = null) {
	const store = new Map(Object.entries(files));
	const model = { reply };
	const disk = { data };
	const vault: VaultAccess = {
		listNotes: (): NoteInfo[] =>
			Array.from(store.keys())
				.filter((p) => p.endsWith(".md"))
				.map((path) => ({ path, basename: (path.split("/").pop() ?? path).replace(/\.md$/, ""), folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", mtime: 0 })),
		listFolders: () => [],
		exists: (p) => store.has(p),
		read: async (p) => {
			const c = store.get(p);
			if (c === undefined) throw new Error(`Note not found: ${p}`);
			return c;
		},
		create: async (p, c) => void store.set(p, c),
		modify: async (p, c) => void store.set(p, c),
	};
	const app = {
		vault: {
			read: async (f: TFile) => vault.read(f.path),
			process: async (f: TFile, fn: (content: string) => string) => {
				const c = store.get(f.path);
				if (c === undefined) throw new Error(`ENOENT: no such file or directory, open '${f.path}'`);
				const out = fn(c);
				store.set(f.path, out);
				return out;
			},
		},
		workspace: { openLinkText: async () => {}, getActiveFile: () => null },
		metadataCache: { getFileCache: () => null },
	};
	const plugin = new (JobHuntCompanionPlugin as unknown as new () => JobHuntCompanionPlugin)();
	Object.assign(plugin, {
		app,
		vault,
		settings: { ...DEFAULT_SETTINGS, ...settings },
		client: {
			chat: async () => {
				if (model.reply instanceof Error) throw model.reply;
				return model.reply;
			},
		},
		loadData: async () => disk.data,
		saveData: async (d: unknown) => {
			disk.data = JSON.parse(JSON.stringify(d)) as unknown;
		},
	});
	const file = Object.assign(new TFile(), { path: NOTE, basename: "Acme - Engineer" }) as unknown as Parameters<JobHuntCompanionPlugin["tailor"]>[0];
	return { plugin, store, file, model, disk };
}

beforeEach(() => {
	Notice.shown = [];
});

describe("Draft interview prep, run a second time", () => {
	it("keeps the answers the user wrote under the first draft", async () => {
		const first = renderInterviewPrep([{ kind: "technical", question: "Describe an Airflow DAG you built.", checking: "Hands-on experience." }], { today: "2026-11-02", model: "m" });
		const answered = first.replace("    - My answer:", "    - My answer: The sensor pipeline at Widgets Co.\n        It loaded 40 GB a day.");
		const { plugin, store, file } = harness({ [NOTE]: upsertSection(postingNote(), "Interview prep", answered) }, QUESTIONS);
		await plugin.interviewPrep(file);
		const after = store.get(NOTE)!;
		// Before the fix the whole section was replaced and both lines of the answer were gone.
		expect(after).toContain("    - My answer: The sensor pipeline at Widgets Co.\n        It loaded 40 GB a day.");
		expect(after).toContain("**Describe an Airflow DAG you built.**");
		expect(after).toContain("**How do you test a Python service?**");
		expect(after).toMatch(/## Interview prep\n\n_Drafted[^\n]*\n\n1\. \*\*How do you test a Python service\?\*\*[\s\S]*\n## Interview prep \(earlier, kept \d{4}-\d{2}-\d{2}\)\n\n_Drafted 2026-11-02 by m/);
		expect(Notice.shown.join("\n")).toMatch(/was not replaced: it is now under "Interview prep \(earlier, kept \d{4}-\d{2}-\d{2}\)"/);
	});
	it("replaces a first draft that has no answers, and leaves blank lines in the user's code block alone", async () => {
		const first = renderInterviewPrep([{ kind: "technical", question: "Describe an Airflow DAG you built.", checking: "Hands-on experience." }], { today: "2026-11-02", model: "m" });
		const code = "```python\ndef a():\n    pass\n\n\n\ndef b():\n    pass\n```";
		const withNotes = postingNote().replace("## Notes\n\n", `## Notes\n\n${code}\n\n`);
		expect(withNotes).toContain(`## Notes\n\n${code}\n\n## Timeline`);
		const { plugin, store, file } = harness({ [NOTE]: upsertSection(withNotes, "Interview prep", first) }, QUESTIONS);
		await plugin.interviewPrep(file);
		const after = store.get(NOTE)!;
		expect(after).not.toContain("Describe an Airflow DAG you built.");
		expect(after).not.toContain("earlier, kept");
		expect(after).toContain("**How do you test a Python service?**");
		// Before the fix the three blank lines between the two functions became one.
		expect(after).toContain(code);
	});
	it("leaves the note alone and says so when the model returns no questions", async () => {
		const before = postingNote();
		const { plugin, store, file } = harness({ [NOTE]: before }, '{"questions": []}');
		await plugin.interviewPrep(file);
		expect(store.get(NOTE)).toBe(before);
		expect(Notice.shown.join("\n")).toContain("returned no questions, so the note was left as it is");
	});
});

describe("Tailor resume to this posting", () => {
	it("does not replace an earlier result with three empty lists when the model answers {}", async () => {
		const earlier = renderTailoring({ matches: [{ requirement: "2+ years writing production Python", bullet: "Wrote Python ingestion services with pytest coverage above 90%" }], gaps: ["dbt"], rewordings: [], dropped: 0 }, { today: "2026-11-02", model: "m", resumePath: "Resume.md" });
		const before = upsertSection(postingNote(), "Tailoring", earlier);
		const { plugin, store, file } = harness({ [NOTE]: before, "Resume.md": RESUME }, "{}");
		await plugin.tailor(file);
		// Before the fix the match and the gap were replaced by "No resume bullet was matched…".
		expect(store.get(NOTE)).toBe(before);
		expect(Notice.shown.join("\n")).toContain("named no matches, gaps or rewordings, so the note was left as it is");
	});
	it("keeps a paragraph the user wrote in the earlier Tailoring section", async () => {
		const earlier = renderTailoring({ matches: [], gaps: ["dbt"], rewordings: [], dropped: 0 }, { today: "2026-11-02", model: "m", resumePath: "Resume.md" });
		const mine = "Ask Sam whether the dbt course counts before the phone screen.";
		const { plugin, store, file } = harness({ [NOTE]: upsertSection(postingNote(), "Tailoring", `${earlier}\n\n${mine}`), "Resume.md": RESUME }, TAILORING);
		await plugin.tailor(file);
		const after = store.get(NOTE)!;
		expect(after).toContain(mine);
		expect(after).toMatch(/## Tailoring\n\n_Written[^\n]*\n\n### Matches\n\n- \*\*2\+ years writing production Python\*\*/);
		expect(after).toMatch(/\n## Tailoring \(earlier, kept \d{4}-\d{2}-\d{2}\)\n/);
	});
	it("replaces an untouched earlier result", async () => {
		const earlier = renderTailoring({ matches: [], gaps: ["kubernetes"], rewordings: [{ original: "o o o", suggestion: "s" }], dropped: 2 }, { today: "2026-11-02", model: "m", resumePath: "Resume.md" });
		const { plugin, store, file } = harness({ [NOTE]: upsertSection(postingNote(), "Tailoring", earlier), "Resume.md": RESUME }, TAILORING);
		await plugin.tailor(file);
		const after = store.get(NOTE)!;
		expect(after).not.toContain("kubernetes");
		expect(after).not.toContain("earlier, kept");
		expect(after).toContain("- dbt");
		expect(after).toContain("— tailoring written");
	});
	it("reports a note that could not be written as that, not as an Ollama problem", async () => {
		const { plugin, store, file } = harness({ [NOTE]: postingNote(), "Resume.md": RESUME }, TAILORING);
		// The note is deleted while the model is answering.
		(plugin.client as unknown as { chat: () => Promise<string> }).chat = async () => {
			store.delete(NOTE);
			return TAILORING;
		};
		await plugin.tailor(file);
		const shown = Notice.shown.join("\n");
		// Before the fix: "Ollama error: ENOENT: no such file or directory…".
		expect(shown).toContain(`Could not update ${NOTE}: ENOENT`);
		expect(shown).not.toContain("Ollama error");
	});
});

// A change the user makes to a line the plugin wrote (a remark added to a keyword gap, a
// reworded question) still looks like a generated line, so reading the section cannot tell it
// from an untouched one. The plugin remembers a fingerprint of each section it writes.
describe("A section the plugin wrote and the user then changed, run again", () => {
	const MINE = "- dbt (covered by the March course; say so in the cover letter)";
	const ALSO_MINE = "- airflow sensors: ask Priya what they use";

	/** Tailor once, then the user adds a remark to the gap line and a bullet of their own to the same list. */
	async function tailoredAndAnnotated(settings: Partial<JobHuntSettings> = {}) {
		const h = harness({ [NOTE]: postingNote(), "Resume.md": RESUME }, TAILORING, settings);
		await h.plugin.tailor(h.file);
		expect(h.store.get(NOTE)).toContain("### Keyword gaps\n\n- dbt\n");
		h.store.set(NOTE, h.store.get(NOTE)!.replace("### Keyword gaps\n\n- dbt\n", `### Keyword gaps\n\n${MINE}\n${ALSO_MINE}\n`));
		h.model.reply = TAILORING_2;
		Notice.shown = [];
		return h;
	}

	function expectKept(after: string): void {
		expect(after).toContain(MINE);
		expect(after).toContain(ALSO_MINE);
		expect(after).toMatch(/## Tailoring\n\n_Written[^\n]*\n\n### Matches\n\n_No resume bullet[^\n]*\n\n### Keyword gaps\n\n- kubernetes\n/);
		expect(after).toMatch(/\n## Tailoring \(earlier, kept \d{4}-\d{2}-\d{2}\)\n/);
		expect(Notice.shown.join("\n")).toMatch(/was not replaced: it is now under "Tailoring \(earlier, kept \d{4}-\d{2}-\d{2}\)"/);
	}

	it("keeps a remark added to a keyword-gap line and a bullet added to that list when Tailor runs again", async () => {
		const h = await tailoredAndAnnotated();
		await h.plugin.tailor(h.file);
		// Before the fix both lines were deleted with the old section: each looks like a generated bullet.
		expectKept(h.store.get(NOTE)!);
	});

	it("keeps a question the user reworded when Draft interview prep runs again", async () => {
		const h = harness({ [NOTE]: postingNote() }, QUESTIONS);
		await h.plugin.interviewPrep(h.file);
		const reworded = "1. **How do you test a Python service that talks to BigQuery? (Priya was asked this)** _(technical)_";
		expect(h.store.get(NOTE)).toContain("1. **How do you test a Python service?** _(technical)_");
		h.store.set(NOTE, h.store.get(NOTE)!.replace("1. **How do you test a Python service?** _(technical)_", reworded));
		h.model.reply = QUESTIONS_2;
		await h.plugin.interviewPrep(h.file);
		const after = h.store.get(NOTE)!;
		// Before the fix the reworded question was replaced by the new draft.
		expect(after).toContain(reworded);
		expect(after).toContain("1. **Tell me about a deadline you missed.** _(behavioural)_");
		expect(after).toMatch(/\n## Interview prep \(earlier, kept \d{4}-\d{2}-\d{2}\)\n/);
	});

	it("replaces a section it wrote that nobody changed, and its settings are saved as before", async () => {
		const h = harness({ [NOTE]: postingNote(), "Resume.md": RESUME }, TAILORING, { model: "m2" });
		await h.plugin.tailor(h.file);
		// Blank lines and spaces at line ends (an editor's doing) are not a change.
		h.store.set(NOTE, h.store.get(NOTE)!.replace("### Keyword gaps\n\n- dbt\n", "### Keyword gaps\n\n\n- dbt  \n"));
		h.model.reply = TAILORING_2;
		Notice.shown = [];
		await h.plugin.tailor(h.file);
		const after = h.store.get(NOTE)!;
		expect(after).not.toContain("earlier, kept");
		expect(after).not.toContain("- dbt");
		expect(after).toContain("- kubernetes");
		expect(after.match(/^## Tailoring/gm)).toHaveLength(1);
		expect(Notice.shown.join("\n")).not.toContain("was not replaced");
		expect(h.disk.data).toMatchObject({ ...DEFAULT_SETTINGS, model: "m2" });
	});

	it("still knows its section after the note is renamed", async () => {
		const h = await tailoredAndAnnotated();
		const moved = "Jobs/Acme - Senior Engineer.md";
		h.store.set(moved, h.store.get(NOTE)!);
		h.store.delete(NOTE);
		(h.file as unknown as { path: string }).path = moved;
		h.plugin.pathRenamed(NOTE, moved);
		await h.plugin.tailor(h.file);
		expectKept(h.store.get(moved)!);
	});

	it("still knows its section after the jobs folder is renamed", async () => {
		const h = await tailoredAndAnnotated();
		const moved = NOTE.replace("Jobs/", "Applications 2026/");
		h.store.set(moved, h.store.get(NOTE)!);
		h.store.delete(NOTE);
		(h.file as unknown as { path: string }).path = moved;
		// Obsidian reports the folder; whether it also reports each note inside was not observed.
		h.plugin.pathRenamed("Jobs", "Applications 2026");
		await h.plugin.tailor(h.file);
		expectKept(h.store.get(moved)!);
	});

	it("still knows its section after a restart, and the fingerprints do not end up among the settings", async () => {
		const first = await tailoredAndAnnotated({ model: "m2" });
		const h = harness({ [NOTE]: first.store.get(NOTE)!, "Resume.md": RESUME }, TAILORING_2, {}, first.disk.data);
		await h.plugin.loadSettings();
		expect(h.plugin.settings).toEqual({ ...DEFAULT_SETTINGS, model: "m2" });
		await h.plugin.tailor(h.file);
		expectKept(h.store.get(NOTE)!);
	});

	it("reads data.json from 0.1.0, or one that was damaged, without failing", async () => {
		const old = harness({}, "", {}, { ...DEFAULT_SETTINGS, jobsFolder: "Work" });
		await old.plugin.loadSettings();
		expect(old.plugin.settings.jobsFolder).toBe("Work");
		const odd = harness({ [NOTE]: postingNote(), "Resume.md": RESUME }, TAILORING, {}, { written: { [NOTE]: "not a map", other: { tailoring: 7 } } });
		await odd.plugin.loadSettings();
		await odd.plugin.tailor(odd.file);
		expect(odd.store.get(NOTE)).toContain("- dbt");
	});

	it("still writes the section, and says so, when the fingerprint cannot be saved", async () => {
		const h = harness({ [NOTE]: postingNote(), "Resume.md": RESUME }, TAILORING);
		(h.plugin as unknown as { saveData: () => Promise<void> }).saveData = async () => {
			throw new Error("EPERM: data.json is read-only");
		};
		await h.plugin.tailor(h.file);
		expect(h.store.get(NOTE)).toContain("### Keyword gaps\n\n- dbt\n");
		expect(Notice.shown.join("\n")).toContain("Tailoring written: 1 matches, 1 gaps, 0 rewordings.");
	});
});

describe("Open the board", () => {
	const MINE = "---\nkanban-plugin: board\n---\n\n## To do\n\n- [ ] Call the landlord\n";
	it("does not overwrite a note of the user's that sits at the board's path", async () => {
		const { plugin, store } = harness({ [NOTE]: postingNote(), "Jobs/Board.md": MINE }, "");
		await plugin.openBoard();
		// Before the fix the user's note was replaced by the generated board.
		expect(store.get("Jobs/Board.md")).toBe(MINE);
		expect(Notice.shown.join("\n")).toContain("Jobs/Board.md already exists and is not a board this plugin wrote");
	});
	it("rewrites a board it wrote earlier", async () => {
		const { plugin, store } = harness({ [NOTE]: postingNote(), "Jobs/Board.md": "---\nsource: board\n---\n# Board\n\nold\n" }, "");
		await plugin.openBoard();
		expect(store.get("Jobs/Board.md")).toContain("## Wishlist (1)");
		expect(Notice.shown.join("\n")).toContain("Board refreshed from 1 posting.");
	});
	it("does not write the calendar over a file that is not one of its calendars", async () => {
		const { plugin, store } = harness({ [NOTE]: postingNote(), "Resume.md": RESUME }, "", { exportIcs: true, icsPath: "Resume.md" });
		await plugin.openBoard();
		// Before the fix the resume note was replaced by BEGIN:VCALENDAR….
		expect(store.get("Resume.md")).toBe(RESUME);
		expect(store.get("Jobs/Board.md")).toContain("## Wishlist (1)");
		expect(Notice.shown.join("\n")).toContain("Deadlines were not exported: Resume.md already exists and is not a calendar this plugin wrote");
	});
	it("updates a calendar it wrote earlier", async () => {
		const { plugin, store } = harness({ [NOTE]: postingNote() }, "", { exportIcs: true });
		await plugin.openBoard();
		const first = store.get("Jobs/deadlines.ics")!;
		expect(first.startsWith("BEGIN:VCALENDAR")).toBe(true);
		Notice.shown = [];
		await plugin.openBoard();
		expect(Notice.shown.join("\n")).toContain("Deadlines exported to Jobs/deadlines.ics.");
	});
});
