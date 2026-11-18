import { describe, expect, it } from "vitest";
import { OllamaClient, explainOllamaError, type FallbackPost } from "../src/core/ollama";

const URL = "http://localhost:11434";
const blockedFetch = (async () => {
	throw new TypeError("Failed to fetch");
}) as unknown as typeof fetch;
const request = { model: "qwen3.5:9b", messages: [{ role: "user" as const, content: "hi" }] };

async function failure(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
	} catch (err) {
		return explainOllamaError(err, "qwen3.5:9b", URL);
	}
	throw new Error("expected the call to fail");
}

describe("Ollama client, second transport", () => {
	it("says Ollama cannot be reached when neither transport connects", async () => {
		// The message a refused connection carries in Electron; the first transport's wording is not in it.
		const refused: FallbackPost = async () => {
			throw new Error("net::ERR_CONNECTION_REFUSED");
		};
		const client = new OllamaClient(() => URL, blockedFetch, refused);
		// Before the fix: "Ollama error: net::ERR_CONNECTION_REFUSED".
		expect(await failure(() => client.chat(request))).toBe(`Cannot reach Ollama at ${URL}. Start Ollama or fix the URL in settings.`);
		expect(await failure(() => client.version())).toBe(`Cannot reach Ollama at ${URL}. Start Ollama or fix the URL in settings.`);
	});
	it("says the URL is not Ollama's when the reply is a web page", async () => {
		const page: FallbackPost = async () => ({ status: 200, text: "<!DOCTYPE html><html><body>router login</body></html>" });
		const client = new OllamaClient(() => URL, blockedFetch, page);
		// Before the fix: "Ollama error: Unexpected token '<', "<!DOCTYPE "... is not valid JSON".
		expect(await failure(() => client.chat(request))).toBe(`Ollama error: ${URL} answered, but not the way Ollama does (the reply was not a JSON object). Check the Ollama URL in settings.`);
	});
	it("still returns the reply, and the server's own error, through the second transport", async () => {
		const ok: FallbackPost = async (_url, body) => {
			expect(JSON.parse(body ?? "{}").stream).toBe(false);
			return { status: 200, text: JSON.stringify({ message: { content: "<think>hm</think>{\"a\": 1}" } }) };
		};
		expect(await new OllamaClient(() => URL, blockedFetch, ok).chat(request)).toBe('{"a": 1}');
		const missing: FallbackPost = async () => ({ status: 404, text: JSON.stringify({ error: 'model "qwen3.5:9b" not found, try pulling it first' }) });
		expect(await failure(() => new OllamaClient(() => URL, blockedFetch, missing).chat(request))).toBe('Model "qwen3.5:9b" is not installed. Run `ollama pull qwen3.5:9b` or pick another model in settings.');
	});
});
