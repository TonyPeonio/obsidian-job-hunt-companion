import { Notice, Plugin, TFile, normalizePath, requestUrl } from "obsidian";
import { BOARD_FILE, isBoardNote, loadJobs, renderBoard } from "./core/board";
import { today } from "./core/dates";
import { extractPosting } from "./core/extract";
import { isOwnCalendar, renderIcs } from "./core/ics";
import { interviewPrepHasUserText, interviewSystemPrompt, interviewUserMessage, parseInterviewQuestions, renderInterviewPrep } from "./core/interview";
import { parsePostingNote, postingFileName, renderPostingNote, type PostingNote } from "./core/note";
import { OllamaClient, explainOllamaError } from "./core/ollama";
import { emptyModelPosting, extractionSystemPrompt, extractionUserMessage, mergePosting, parseJsonReply, validateModelPosting, type ModelPosting } from "./core/posting";
import { appendToSection, replaceGeneratedSection, sectionPrint, splitLines } from "./core/sections";
import { applyStatus, timelineLine } from "./core/status";
import { parseTailoring, renderTailoring, resumeBullets, tailorSystemPrompt, tailorUserMessage, tailoringHasUserText, tailoringIsEmpty } from "./core/tailor";
import { writeNote } from "./core/vault";
import { ObsidianVault } from "./obsidian-vault";
import { PostingModal } from "./posting-modal";
import { DEFAULT_SETTINGS, type JobHuntSettings } from "./settings";
import { JobHuntSettingTab } from "./settings-tab";
import { StatusModal } from "./status-modal";

/** The sentence a Notice adds when an earlier section was kept rather than replaced. */
function keptNote(kept: string | null): string {
	return kept ? ` The earlier section was not as the plugin wrote it (you added to it or changed it), so it was not replaced: it is now under "${kept}", right below the new one.` : "";
}

/** Note path → heading (lower case) → `sectionPrint` of the body the plugin last wrote there. */
type WrittenSections = Record<string, Record<string, string>>;

/** The fingerprints as read from data.json; anything that is not a map of maps of strings is dropped. */
function readWritten(raw: unknown): WrittenSections {
	const out: WrittenSections = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	for (const [path, prints] of Object.entries(raw as Record<string, unknown>)) {
		if (!prints || typeof prints !== "object" || Array.isArray(prints)) continue;
		const known: Record<string, string> = {};
		for (const [heading, print] of Object.entries(prints as Record<string, unknown>)) if (typeof print === "string") known[heading] = print;
		if (Object.keys(known).length > 0) out[path] = known;
	}
	return out;
}

export default class JobHuntCompanionPlugin extends Plugin {
	settings: JobHuntSettings = { ...DEFAULT_SETTINGS };
	/**
	 * What the plugin last wrote under `## Tailoring` and `## Interview prep`, per note, as
	 * fingerprints. Saved in data.json beside the settings (key `written`), never in a note.
	 */
	written: WrittenSections = {};
	client!: OllamaClient;
	vault!: ObsidianVault;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.vault = new ObsidianVault(this.app);
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.pathRenamed(oldPath, file.path)));
		this.client = new OllamaClient(
			() => this.settings.ollamaUrl,
			(...args) => fetch(...args),
			async (url, body, method) => {
				const res = await requestUrl(method === "GET" ? { url, method, throw: false } : { url, method, contentType: "application/json", body, throw: false });
				return { status: res.status, text: res.text };
			},
		);
		this.addSettingTab(new JobHuntSettingTab(this.app, this));

		this.addRibbonIcon("briefcase", "Add a posting", () => void this.addPosting());
		this.addCommand({ id: "add-posting", name: "Add a posting", callback: () => void this.addPosting() });
		this.addCommand({ id: "open-board", name: "Open the board", callback: () => void this.openBoard() });
		this.addCommand({
			id: "change-status",
			name: "Change status",
			checkCallback: (checking) => {
				const file = this.activePostingFile();
				if (!file) return false;
				if (!checking) void this.changeStatus(file);
				return true;
			},
		});
		this.addCommand({
			id: "tailor",
			name: "Tailor resume to this posting",
			checkCallback: (checking) => {
				const file = this.activePostingFile();
				if (!file) return false;
				if (!checking) void this.tailor(file);
				return true;
			},
		});
		this.addCommand({
			id: "interview-prep",
			name: "Draft interview prep",
			checkCallback: (checking) => {
				const file = this.activePostingFile();
				if (!file) return false;
				if (!checking) void this.interviewPrep(file);
				return true;
			},
		});
	}

	// ---------------------------------------------------------------- commands

	async addPosting(): Promise<void> {
		const modelAvailable = await this.modelReachable();
		const modal = new PostingModal(this.app, modelAvailable);
		modal.open();
		const input = await modal.result;
		if (!input) return;
		const date = today();
		const regex = extractPosting(input.text, date);
		let model: ModelPosting = emptyModelPosting();
		let modelNote = "";
		if (modelAvailable) {
			const notice = new Notice(`Reading the posting with ${this.settings.model}…`, 0);
			try {
				const reply = await this.client.chat({
					model: this.settings.model,
					messages: [
						{ role: "system", content: extractionSystemPrompt() },
						{ role: "user", content: extractionUserMessage(input.text) },
					],
					options: { num_ctx: this.settings.numCtx, temperature: 0.1, top_p: 0.9, top_k: 20 },
					keep_alive: "10m",
					think: false,
					format: "json",
				});
				const json = parseJsonReply(reply);
				if (!json) modelNote = " The model's reply was not JSON, so only the deterministic pass was used.";
				model = validateModelPosting(json, date);
			} catch (err) {
				modelNote = ` ${explainOllamaError(err, this.settings.model, this.settings.ollamaUrl)} Only the deterministic pass was used.`;
			} finally {
				notice.hide();
			}
		} else {
			modelNote = " Ollama was not reachable, so only the deterministic pass was used.";
		}
		const fields = mergePosting(regex, model);
		const content = renderPostingNote({ ...fields, url: input.url, postingText: input.text, today: date });
		const path = this.freePath(normalizePath(`${this.settings.jobsFolder}/${postingFileName(fields.company, fields.role)}`));
		try {
			await writeNote(this.vault, path, content);
			await this.app.workspace.openLinkText(path, "", false);
		} catch (err) {
			new Notice(`Could not write the posting note ${path}: ${(err as Error).message}`, 10000);
			return;
		}
		const found = [fields.deadline ? `deadline ${fields.deadline}` : "no deadline found", fields.salary ? `salary ${fields.salary}` : null, `${fields.requirements.length} requirements`].filter(Boolean).join(", ");
		new Notice(`Added ${fields.company} — ${fields.role} (${found}).${modelNote}`, modelNote ? 10000 : 6000);
	}

	async changeStatus(file: TFile): Promise<void> {
		const note = await this.readPosting(file);
		if (!note) return;
		const modal = new StatusModal(this.app, note.status);
		modal.open();
		const status = await modal.result;
		if (!status || status === note.status) return;
		const date = today();
		try {
			await this.app.vault.process(file, (content) => applyStatus(content, note.status, status, date, note.appliedOn));
			new Notice(`${note.company} — ${note.role}: ${note.status} → ${status}.`);
		} catch (err) {
			new Notice(`Could not update ${file.path}: ${(err as Error).message}`, 10000);
		}
	}

	async openBoard(): Promise<void> {
		const date = today();
		const path = normalizePath(`${this.settings.jobsFolder}/${BOARD_FILE}`);
		try {
			// The board is rewritten whole, so a note of the user's that happens to sit at its path
			// (a kanban "Board.md", say) must not be taken for it.
			if (this.vault.exists(path) && !isBoardNote(await this.vault.read(path))) {
				new Notice(`${path} already exists and is not a board this plugin wrote (its properties do not say "source: board"), so it was left as it is. Rename or move that note, or pick another jobs folder in settings, then run the command again.`, 15000);
				return;
			}
			const jobs = await loadJobs(this.vault, this.settings.jobsFolder);
			await writeNote(this.vault, path, renderBoard(jobs, date));
			let extra = "";
			if (this.settings.exportIcs) {
				const icsPath = normalizePath(this.settings.icsPath);
				if (this.vault.exists(icsPath) && !isOwnCalendar(await this.vault.read(icsPath))) {
					extra = ` Deadlines were not exported: ${icsPath} already exists and is not a calendar this plugin wrote, so it was left as it is. Pick another calendar file path in settings.`;
				} else {
					await writeNote(this.vault, icsPath, renderIcs(jobs, date, new Date()));
					extra = ` Deadlines exported to ${icsPath}.`;
				}
			}
			await this.app.workspace.openLinkText(path, "", false);
			new Notice(`Board refreshed from ${jobs.length} posting${jobs.length === 1 ? "" : "s"}.${extra}`, extra.includes("not exported") ? 15000 : undefined);
		} catch (err) {
			new Notice(`Could not refresh the board: ${(err as Error).message}`, 10000);
		}
	}

	async tailor(file: TFile): Promise<void> {
		const note = await this.readPosting(file);
		if (!note) return;
		const resumePath = normalizePath(this.settings.resumePath);
		if (!this.vault.exists(resumePath)) {
			new Notice(`Resume note not found at ${resumePath}. Set its path in settings.`, 8000);
			return;
		}
		let resumeText: string;
		try {
			resumeText = await this.vault.read(resumePath);
		} catch (err) {
			new Notice(`Could not read ${resumePath}: ${(err as Error).message}`, 8000);
			return;
		}
		if (resumeBullets(resumeText).length === 0) {
			new Notice(`${resumePath} has no bullet lines. Tailor quotes "- " bullets from the resume, so write your experience as bullets.`, 8000);
			return;
		}
		if (note.requirements.length === 0) {
			new Notice("This posting has no requirements listed. Add some under ## Requirements first.", 8000);
			return;
		}
		const input = { company: note.company, role: note.role, requirements: note.requirements, keywords: note.keywords, resumeText };
		const notice = new Notice(`Comparing the resume with the posting using ${this.settings.model}…`, 0);
		let reply: string;
		try {
			reply = await this.client.chat({
				model: this.settings.model,
				messages: [
					{ role: "system", content: tailorSystemPrompt() },
					{ role: "user", content: tailorUserMessage(input) },
				],
				options: { num_ctx: this.settings.numCtx, temperature: 0.3, top_p: 0.9, top_k: 20 },
				keep_alive: "10m",
				think: false,
				format: "json",
			});
		} catch (err) {
			new Notice(explainOllamaError(err, this.settings.model, this.settings.ollamaUrl), 10000);
			return;
		} finally {
			notice.hide();
		}
		const tailoring = parseTailoring(reply, input);
		if (!tailoring) {
			new Notice(`${this.settings.model} did not reply with JSON, so the note was left as it is. Try again or pick a larger model.`, 10000);
			return;
		}
		if (tailoringIsEmpty(tailoring)) {
			// Writing this would replace an earlier, useful Tailoring section with three empty lists.
			const dropped = tailoring.dropped ? ` (${tailoring.dropped} quoted bullet${tailoring.dropped === 1 ? " was" : "s were"} not in the resume and dropped)` : "";
			new Notice(`${this.settings.model} named no matches, gaps or rewordings${dropped}, so the note was left as it is. Try again or pick a larger model.`, 10000);
			return;
		}
		const date = today();
		const section = renderTailoring(tailoring, { today: date, model: this.settings.model, resumePath });
		const kept = await this.writeGeneratedSection(file, "Tailoring", section, tailoringHasUserText, timelineLine(date, "tailoring written"), date);
		if (kept === undefined) return;
		new Notice(`Tailoring written: ${tailoring.matches.length} matches, ${tailoring.gaps.length} gaps, ${tailoring.rewordings.length} rewordings${tailoring.dropped ? `; ${tailoring.dropped} ungrounded quotes dropped` : ""}.${keptNote(kept)}`, kept ? 15000 : 8000);
	}

	async interviewPrep(file: TFile): Promise<void> {
		const note = await this.readPosting(file);
		if (!note) return;
		if (note.requirements.length === 0 && note.keywords.length === 0) {
			new Notice("This posting has no requirements or keywords to draw questions from. Add some under ## Requirements first.", 8000);
			return;
		}
		const notice = new Notice(`Drafting interview questions with ${this.settings.model}…`, 0);
		let reply: string;
		try {
			reply = await this.client.chat({
				model: this.settings.model,
				messages: [
					{ role: "system", content: interviewSystemPrompt() },
					{ role: "user", content: interviewUserMessage(note) },
				],
				options: { num_ctx: this.settings.numCtx, temperature: 0.3, top_p: 0.9, top_k: 20 },
				keep_alive: "10m",
				think: false,
				format: "json",
			});
		} catch (err) {
			new Notice(explainOllamaError(err, this.settings.model, this.settings.ollamaUrl), 10000);
			return;
		} finally {
			notice.hide();
		}
		const questions = parseInterviewQuestions(reply);
		if (!questions || questions.length === 0) {
			new Notice(`${this.settings.model} ${questions ? "returned no questions" : "did not reply with JSON"}, so the note was left as it is. Try again or pick a larger model.`, 10000);
			return;
		}
		const date = today();
		const section = renderInterviewPrep(questions, { today: date, model: this.settings.model });
		const kept = await this.writeGeneratedSection(file, "Interview prep", section, interviewPrepHasUserText, timelineLine(date, "interview prep drafted"), date);
		if (kept === undefined) return;
		new Notice(`${questions.length} interview questions written under "Interview prep".${keptNote(kept)}`, kept ? 15000 : undefined);
	}

	// ---------------------------------------------------------------- helpers

	/**
	 * Writes a regenerated section and its Timeline line into the note as it is now (not as it
	 * was when the model was asked). An earlier section the user has added to or changed is kept
	 * under a dated heading instead of being replaced; resolves with that heading, with null
	 * when nothing had to be kept, and with undefined (after a Notice) when the note could not
	 * be written.
	 *
	 * Changed or not: when the plugin has a fingerprint of what it last wrote in this note under
	 * this heading, the section is unchanged only if it still has that fingerprint. Without one
	 * (a section written by 0.1.0, a note renamed while the plugin was off, a vault synced
	 * without the plugin's data) `hasUserText` reads the section, which cannot see a change that
	 * still looks like a generated line.
	 */
	private async writeGeneratedSection(file: TFile, heading: string, body: string, hasUserText: (bodyLines: string[]) => boolean, timeline: string, date: string): Promise<string | null | undefined> {
		const outcome: { kept: string | null } = { kept: null };
		const known = this.written[file.path]?.[heading.toLowerCase()];
		try {
			await this.app.vault.process(file, (content) => {
				const replaced = replaceGeneratedSection(content, heading, body, (lines) => (known !== undefined ? sectionPrint(lines) !== known : hasUserText(lines)), `${heading} (earlier, kept ${date})`);
				outcome.kept = replaced.kept;
				return appendToSection(replaced.content, "Timeline", timeline);
			});
		} catch (err) {
			// A vault failure, not a model one: say which note, and do not call it an Ollama error.
			new Notice(`Could not update ${file.path}: ${(err as Error).message}`, 10000);
			return undefined;
		}
		this.written[file.path] = { ...this.written[file.path], [heading.toLowerCase()]: sectionPrint(splitLines(body)) };
		try {
			await this.saveSettings();
		} catch {
			// The note is written and the fingerprint is in memory. If it never reaches data.json,
			// the next start falls back to reading the section, as for a note from 0.1.0.
		}
		return outcome.kept;
	}

	/**
	 * Moves the fingerprints along when a note, or a folder with notes in it, is renamed or
	 * moved, so that the note's sections are still known under its new path.
	 */
	pathRenamed(oldPath: string, newPath: string): void {
		const inFolder = `${oldPath}/`;
		const stay: WrittenSections = {};
		const moved: WrittenSections = {};
		for (const [path, prints] of Object.entries(this.written)) {
			if (path === oldPath) moved[newPath] = prints;
			else if (path.startsWith(inFolder)) moved[`${newPath}/${path.slice(inFolder.length)}`] = prints;
			else stay[path] = prints;
		}
		if (Object.keys(moved).length === 0) return;
		// A fingerprint already stored under the new path belonged to a note that is no longer there.
		this.written = { ...stay, ...moved };
		void this.saveSettings().catch(() => {
			// Kept in memory; see writeGeneratedSection for what a failed save means.
		});
	}

	private async readPosting(file: TFile): Promise<PostingNote | null> {
		let content: string;
		try {
			content = await this.app.vault.read(file);
		} catch (err) {
			new Notice(`Could not read ${file.path}: ${(err as Error).message}`, 8000);
			return null;
		}
		const note = parsePostingNote(content);
		if (!note) new Notice("This note is not a posting note (it needs company, role and status in its properties).");
		return note;
	}

	/** The open note when it is a posting note. */
	private activePostingFile(): TFile | null {
		const file = this.app.workspace.getActiveFile();
		if (!file || file.extension !== "md") return null;
		const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
		return fm && typeof fm.company === "string" && typeof fm.role === "string" && typeof fm.status === "string" ? file : null;
	}

	/** `path`, or `path (2)`, `path (3)`… when a note is already there. */
	private freePath(path: string): string {
		if (!this.vault.exists(path)) return path;
		const base = path.replace(/\.md$/, "");
		for (let i = 2; ; i++) {
			const candidate = `${base} (${i}).md`;
			if (!this.vault.exists(candidate)) return candidate;
		}
	}

	private async modelReachable(): Promise<boolean> {
		try {
			await Promise.race([this.client.version(), new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error("timeout")), 2500))]);
			return true;
		} catch {
			return false;
		}
	}

	async loadSettings(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<JobHuntSettings> & { written?: unknown };
		const { written, ...settings } = data;
		this.settings = { ...DEFAULT_SETTINGS, ...settings };
		this.written = readWritten(written);
	}

	/** Saves the settings and, beside them, the fingerprints of the sections the plugin wrote. */
	async saveSettings(): Promise<void> {
		await this.saveData({ ...this.settings, written: this.written });
	}
}
