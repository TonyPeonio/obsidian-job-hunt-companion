import { describe, expect, it } from "vitest";
import { parseFrontmatter, setFrontmatterValue } from "../src/core/frontmatter";
import { lastUpdate, parsePostingNote, parseTimeline, postingFileName, renderPostingNote } from "../src/core/note";
import * as sections from "../src/core/sections";
import { appendToSection, findSections, sectionBody, splitLines, upsertSection } from "../src/core/sections";
import { applyStatus, nextStatus } from "../src/core/status";
import { SAMPLE_POSTING } from "./fakes";

const TODAY = "2026-11-07";

function sampleNote(): string {
	return renderPostingNote({
		company: "Acme Analytics",
		role: "Software Engineer, Data Platform",
		location: "Denver, CO",
		remote: "hybrid",
		deadline: "2026-11-30",
		salary: "$85k–$100k per year",
		requirements: ["2+ years writing production Python", "Apache Airflow or similar"],
		niceToHave: ["Go or Rust"],
		keywords: ["python", "airflow", "sql: advanced"],
		emails: ["hiring@acme-analytics.example"],
		url: "https://jobs.example/123",
		postingText: SAMPLE_POSTING,
		today: TODAY,
	});
}

describe("posting note rendering", () => {
	it("builds a safe file name", () => {
		expect(postingFileName("Acme/Analytics: Inc", "Eng <Data>")).toBe("AcmeAnalytics Inc - Eng Data.md");
		expect(postingFileName("", "")).toBe("Unknown company - Untitled role.md");
	});
	it("writes the frontmatter and every section, with the posting verbatim in a fence", () => {
		const note = sampleNote();
		expect(note.startsWith('---\ncompany: Acme Analytics\nrole: "Software Engineer, Data Platform"\nstatus: wishlist\napplied_on: ""\n')).toBe(true);
		expect(note).toContain("deadline: 2026-11-30\n");
		expect(note).toContain("salary: $85k–$100k per year\n");
		expect(note).toContain('url: "https://jobs.example/123"\n');
		expect(note).toContain("source: posting\n");
		expect(note).toContain("keywords:\n  - python\n  - airflow\n  - \"sql: advanced\"\n");
		for (const h of ["## Posting", "## Requirements", "## Nice to have", "## Fit", "## Notes", "## Timeline"]) expect(note).toContain(`\n${h}\n`);
		expect(note).toContain("```text\n" + SAMPLE_POSTING.trimEnd() + "\n```");
		expect(note).toContain("## Fit\n\n- 2+ years writing production Python");
		expect(note).not.toMatch(/- \[[ x]\]/);
		expect(note).toContain("- 2026-11-07 — added");
		expect(note).toContain("Contact: hiring@acme-analytics.example");
	});
	it("uses a longer fence when the posting contains backticks", () => {
		const note = renderPostingNote({ company: "A", role: "B", location: "", remote: "", deadline: null, salary: "", requirements: [], niceToHave: [], keywords: [], emails: [], url: "", postingText: "x\n```\ncode\n```\ny", today: TODAY });
		expect(note).toContain("````text\nx\n```\ncode\n```\ny\n````");
	});
	it("keeps runs of blank lines inside the pasted posting", () => {
		const posting = "Engineer at Acme\n\n\n\nWhat you will do\n\n\n- build things";
		const note = renderPostingNote({ company: "A", role: "B", location: "", remote: "", deadline: null, salary: "", requirements: [], niceToHave: [], keywords: [], emails: [], url: "", postingText: posting, today: TODAY });
		// Before the fix "verbatim" lost blank lines: every run of them became a single one.
		expect(note).toContain("```text\n" + posting + "\n```\n\n## Requirements");
		expect(note).toContain("## Notes\n\n## Timeline");
	});
	it("round-trips through the parser", () => {
		const parsed = parsePostingNote(sampleNote());
		expect(parsed).not.toBeNull();
		expect(parsed!.company).toBe("Acme Analytics");
		expect(parsed!.status).toBe("wishlist");
		expect(parsed!.deadline).toBe("2026-11-30");
		expect(parsed!.salary).toBe("$85k–$100k per year");
		expect(parsed!.keywords).toEqual(["python", "airflow", "sql: advanced"]);
		expect(parsed!.requirements).toEqual(["2+ years writing production Python", "Apache Airflow or similar"]);
		expect(parsed!.niceToHave).toEqual(["Go or Rust"]);
		expect(parsed!.timeline).toEqual([{ date: TODAY, text: "added" }]);
		expect(lastUpdate(parsed!)).toBe(TODAY);
	});
	it("does not treat '## ' lines inside the pasted posting as sections", () => {
		const note = renderPostingNote({ company: "A", role: "B", location: "", remote: "", deadline: null, salary: "", requirements: ["r1"], niceToHave: [], keywords: [], emails: [], url: "", postingText: "## Requirements\n- fake requirement from the posting", today: TODAY });
		expect(parsePostingNote(note)!.requirements).toEqual(["r1"]);
		expect(findSections(splitLines(note)).map((s) => s.heading)).toEqual(["Posting", "Requirements", "Nice to have", "Fit", "Notes", "Timeline"]);
	});
	it("rejects notes that are not postings", () => {
		expect(parsePostingNote("# Hello\n\nnot a posting")).toBeNull();
		expect(parsePostingNote("---\ntitle: x\n---\n")).toBeNull();
	});
});

describe("frontmatter edits in place", () => {
	it("changes one key and keeps the rest, including user-added keys and lists", () => {
		const content = "---\ncompany: A\nstatus: wishlist\ntags:\n  - job\nmine: keep\n---\n# A\n";
		const out = setFrontmatterValue(content, "status", "applied");
		expect(out).toBe("---\ncompany: A\nstatus: applied\ntags:\n  - job\nmine: keep\n---\n# A\n");
		expect(parseFrontmatter(out).data.tags).toEqual(["job"]);
	});
	it("adds a missing key and creates frontmatter when there is none", () => {
		expect(setFrontmatterValue("---\na: 1\n---\nbody", "applied_on", "2026-11-08")).toBe("---\na: 1\napplied_on: 2026-11-08\n---\nbody");
		expect(setFrontmatterValue("body", "status", "applied")).toBe("---\nstatus: applied\n---\nbody");
	});
});

describe("sections", () => {
	it("appends to a section's list and creates the section when missing", () => {
		const content = "## Notes\n\n## Timeline\n\n- 2026-11-07 — added\n";
		expect(appendToSection(content, "Timeline", "- 2026-11-08 — applied")).toBe("## Notes\n\n## Timeline\n\n- 2026-11-07 — added\n- 2026-11-08 — applied\n");
		expect(appendToSection("# T\n", "Timeline", "- x")).toBe("# T\n\n## Timeline\n\n- x\n");
	});
	it("replaces an existing section body without touching neighbours", () => {
		const content = "## A\n\nold a\n\n## Tailoring\n\nold\nmore old\n\n## Timeline\n\n- 2026-11-07 — added\n";
		const out = upsertSection(content, "Tailoring", "new body");
		expect(out).toBe("## A\n\nold a\n\n## Tailoring\n\nnew body\n\n## Timeline\n\n- 2026-11-07 — added\n");
		expect(sectionBody(out, "Tailoring")).toBe("new body");
		expect(upsertSection("## A\n\na\n", "Tailoring", "t")).toBe("## A\n\na\n\n## Tailoring\n\nt\n");
	});
	it("replacing a section leaves blank lines elsewhere in the note as they are", () => {
		const content = "## Notes\n\n```\na\n\n\n\nb\n```\n\n## Tailoring\n\nold\n\n## Timeline\n\n\n\n- 2026-11-07 — added\n";
		// Before the fix the code block came back as "a\n\nb" and the Timeline lost its spacing too.
		expect(upsertSection(content, "Tailoring", "new")).toBe("## Notes\n\n```\na\n\n\n\nb\n```\n\n## Tailoring\n\nnew\n\n## Timeline\n\n\n\n- 2026-11-07 — added\n");
	});
	it("a level-1 heading ends the section above it, so replacing the section keeps what follows", () => {
		const content = "## Timeline\n\n- 2026-11-07 — added\n\n## Tailoring\n\nold\n\n# Offer details\n\nBase 92k, start in June.\n";
		// Before the fix "# Offer details" and the line under it were deleted with the old section.
		expect(upsertSection(content, "Tailoring", "new")).toBe("## Timeline\n\n- 2026-11-07 — added\n\n## Tailoring\n\nnew\n\n# Offer details\n\nBase 92k, start in June.\n");
		expect(sectionBody(content, "Tailoring")).toBe("old");
		expect(findSections(splitLines("## A\n\na\n\n# H\n\nx\n\n## B\n\nb\n")).map((s) => [s.heading, s.start, s.end])).toEqual([["A", 0, 4], ["B", 8, 12]]);
		// A "# " line inside a code block is not a heading.
		expect(sectionBody("## Notes\n\n```sh\n# install\nnpm ci\n```\nafter\n", "Notes")).toBe("```sh\n# install\nnpm ci\n```\nafter");
	});
	it("keeps an existing section under another heading when it holds the user's text", () => {
		const content = "## Notes\n\nn\n\n## Interview prep\n\ngenerated\nmine\n\n## Timeline\n\n- x\n";
		const hasMine = (lines: string[]) => lines.includes("mine");
		const out = sections.replaceGeneratedSection(content, "Interview prep", "new", hasMine, "Interview prep (earlier)");
		expect(out.kept).toBe("Interview prep (earlier)");
		expect(out.content).toBe("## Notes\n\nn\n\n## Interview prep\n\nnew\n\n## Interview prep (earlier)\n\ngenerated\nmine\n\n## Timeline\n\n- x\n");
		// A second run on the same day does not reuse the heading of the section kept before.
		const again = sections.replaceGeneratedSection(out.content.replace("new", "new\nmine"), "Interview prep", "newer", hasMine, "Interview prep (earlier)");
		expect(again.kept).toBe("Interview prep (earlier) (2)");
		expect(again.content).toContain("## Interview prep\n\nnewer\n\n## Interview prep (earlier) (2)\n\nnew\nmine\n\n## Interview prep (earlier)\n\ngenerated\nmine\n");
		// Nothing of the user's: plain replacement.
		expect(sections.replaceGeneratedSection(content, "Interview prep", "new", () => false, "kept")).toEqual({ content: upsertSection(content, "Interview prep", "new"), kept: null });
	});
});

describe("status workflow", () => {
	it("cycles through the workflow and wraps", () => {
		expect(nextStatus("wishlist")).toBe("applied");
		expect(nextStatus("offer")).toBe("rejected");
		expect(nextStatus("withdrawn")).toBe("wishlist");
	});
	it("sets status, applied_on and a timeline line", () => {
		const applied = applyStatus(sampleNote(), "wishlist", "applied", "2026-11-08");
		const parsed = parsePostingNote(applied)!;
		expect(parsed.status).toBe("applied");
		expect(parsed.appliedOn).toBe("2026-11-08");
		expect(parsed.timeline).toEqual([
			{ date: TODAY, text: "added" },
			{ date: "2026-11-08", text: "applied" },
		]);
		const interview = applyStatus(applied, "applied", "interview", "2026-11-20", parsed.appliedOn);
		const p2 = parsePostingNote(interview)!;
		expect(p2.appliedOn).toBe("2026-11-08");
		expect(p2.status).toBe("interview");
		expect(parseTimeline(interview).map((t) => t.text)).toEqual(["added", "applied", "interview"]);
		expect(lastUpdate(p2)).toBe("2026-11-20");
	});
	it("is a no-op for the same status", () => {
		const note = sampleNote();
		expect(applyStatus(note, "wishlist", "wishlist", "2026-11-08")).toBe(note);
	});
});
