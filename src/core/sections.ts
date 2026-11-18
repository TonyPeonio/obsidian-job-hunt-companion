/**
 * `## Heading` sections of a note body, read and rewritten without touching anything else.
 * Fenced code blocks are opaque: a `## ` line inside one (the pasted posting lives in a fence)
 * is not a heading.
 */

export interface Section {
	heading: string;
	/** Index of the heading line in the split lines. */
	start: number;
	/** Index one past the last line of the section. */
	end: number;
}

export function splitLines(content: string): string[] {
	return content.split(/\r?\n/);
}

/** Top-level (`## `) sections of `lines`, fence-aware. */
export function findSections(lines: string[]): Section[] {
	const out: Section[] = [];
	let fence: string | null = null;
	// True while the last section in `out` has not been closed by a later heading.
	let open = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const f = /^(\s*)(`{3,}|~{3,})/.exec(line);
		if (f) {
			if (!fence) fence = f[2];
			else if (f[2][0] === fence[0] && f[2].length >= fence.length) fence = null;
			continue;
		}
		if (fence) continue;
		if (/^# /.test(line)) {
			// A level-1 heading starts a new part of the note: what follows it is not part of the
			// `## ` section above, so replacing that section must not take it along.
			if (open) out[out.length - 1].end = i;
			open = false;
			continue;
		}
		const h = /^## (.+?)\s*$/.exec(line);
		if (!h) continue;
		if (open) out[out.length - 1].end = i;
		out.push({ heading: h[1], start: i, end: lines.length });
		open = true;
	}
	return out;
}

/** The body text of `## heading` (without the heading line), or null when absent. */
export function sectionBody(content: string, heading: string): string | null {
	const lines = splitLines(content);
	const s = findSections(lines).find((x) => x.heading.toLowerCase() === heading.toLowerCase());
	return s ? lines.slice(s.start + 1, s.end).join("\n").trim() : null;
}

/** Replaces the body of `## heading`, or appends the section when the note has none. */
export function upsertSection(content: string, heading: string, body: string): string {
	const lines = splitLines(content);
	const sections = findSections(lines);
	const idx = sections.findIndex((x) => x.heading.toLowerCase() === heading.toLowerCase());
	const block = [`## ${heading}`, "", body.trim(), ""];
	if (idx < 0) {
		const trimmed = content.replace(/\s+$/, "");
		return `${trimmed}\n\n${block.join("\n")}`;
	}
	// Only the section's own lines are replaced; every line before and after it is passed
	// through as it is (blank lines included, which matter inside the user's code blocks).
	const s = sections[idx];
	return [...lines.slice(0, s.start), ...block, ...lines.slice(s.end)].join("\n");
}

/**
 * `upsertSection` for a section the plugin regenerates on every run. When the existing body
 * holds text the plugin did not write (`hasUserText` says so), nothing is replaced: the old
 * section stays, complete, under `keptHeading` directly below the new one, and `kept` is the
 * heading it now has. Otherwise the body is replaced and `kept` is null.
 */
export function replaceGeneratedSection(content: string, heading: string, body: string, hasUserText: (bodyLines: string[]) => boolean, keptHeading: string): { content: string; kept: string | null } {
	const lines = splitLines(content);
	const sections = findSections(lines);
	const s = sections.find((x) => x.heading.toLowerCase() === heading.toLowerCase());
	if (!s || !hasUserText(lines.slice(s.start + 1, s.end))) return { content: upsertSection(content, heading, body), kept: null };
	const taken = new Set(sections.map((x) => x.heading.toLowerCase()));
	let kept = keptHeading;
	for (let i = 2; taken.has(kept.toLowerCase()); i++) kept = `${keptHeading} (${i})`;
	const block = [`## ${heading}`, "", body.trim(), "", `## ${kept}`];
	return { content: [...lines.slice(0, s.start), ...block, ...lines.slice(s.start + 1)].join("\n"), kept };
}

/** Appends `line` to the end of `## heading`'s list (creating the section at the end when missing). */
export function appendToSection(content: string, heading: string, line: string): string {
	const lines = splitLines(content);
	const s = findSections(lines).find((x) => x.heading.toLowerCase() === heading.toLowerCase());
	if (!s) return upsertSection(content, heading, line);
	let insertAt = s.end;
	while (insertAt > s.start + 1 && lines[insertAt - 1].trim() === "") insertAt--;
	const needsBlank = insertAt === s.start + 1;
	lines.splice(insertAt, 0, ...(needsBlank ? ["", line] : [line]));
	return lines.join("\n");
}

/** `- item` / `* item` / `1. item` lines of a section body, with the marker removed. */
export function listItems(body: string | null): string[] {
	if (!body) return [];
	const out: string[] = [];
	for (const raw of body.split(/\r?\n/)) {
		const m = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/.exec(raw);
		if (m) out.push(m[1]);
	}
	return out;
}
