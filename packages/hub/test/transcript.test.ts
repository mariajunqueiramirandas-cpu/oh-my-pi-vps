import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WireMessage } from "../src/contract";
import { Prose, Transcript } from "../src/web/transcript";

function renderProse(text: string): string {
	return renderToStaticMarkup(createElement(Prose, { text }));
}

describe("transcript markdown formatting", () => {
	test("renders bold section titles followed immediately by bullet lists and inline code", () => {
		const summary = [
			"Implemented. Summary:",
			"",
			"**Sound settings — Perfil › Avisos** (`apps/admin/src/features/account/Profile.tsx`)",
			"- Style: `marimba` / `sino` / `bipe`, previewed on change (`apps/admin/src/lib/sound.ts`).",
			"- Persisted per user as `soundStyle`, `soundBeeps`, `soundRepeats`.",
			"",
			"**Backoff and acknowledgment**",
			"- In-panel chime now repeats at 20s → 40s → 80s (`live.ts`).",
		].join("\n");

		const html = renderProse(summary);
		expect(html).not.toContain("**Sound settings");
		expect(html).not.toContain("- Style:");
		expect(html).toContain(
			"<p><strong>Sound settings — Perfil › Avisos</strong> (<code>apps/admin/src/features/account/Profile.tsx</code>)</p>",
		);
		expect(html).toContain(
			"<ul><li>Style: <code>marimba</code> / <code>sino</code> / <code>bipe</code>, previewed on change (<code>apps/admin/src/lib/sound.ts</code>).</li><li>Persisted per user as <code>soundStyle</code>, <code>soundBeeps</code>, <code>soundRepeats</code>.</li></ul>",
		);
		expect(html).toContain("<p><strong>Backoff and acknowledgment</strong></p>");
	});

	test("renders headings, ordered lists, task lists, blockquotes, tables, and code fences", () => {
		const doc = [
			"## Changes",
			"",
			"3. First *italic* and ~~old~~",
			"4. Second",
			"",
			"- [x] Done task",
			"- [ ] Pending task",
			"",
			"> Quoted note",
			"",
			"| Package | Status |",
			"| :--- | :---: |",
			"| `core` | pass |",
			"",
			"```ts",
			"const x = 1 < 2;",
			"```",
		].join("\n");

		const html = renderProse(doc);
		expect(html).toContain("<h2>Changes</h2>");
		expect(html).toContain('<ol start="3"><li>First <em>italic</em> and <del>old</del></li><li>Second</li></ol>');
		expect(html).toContain('<li class="task-item"><input type="checkbox" disabled="" checked=""/> Done task</li>');
		expect(html).toContain('<li class="task-item"><input type="checkbox" disabled=""/> Pending task</li>');
		expect(html).toContain("<blockquote><p>Quoted note</p></blockquote>");
		expect(html).toContain('<th style="text-align:left">Package</th><th style="text-align:center">Status</th>');
		expect(html).toContain(
			'<td style="text-align:left"><code>core</code></td><td style="text-align:center">pass</td>',
		);
		expect(html).toContain('<pre><code class="language-ts">const x = 1 &lt; 2;</code></pre>');
	});

	test("renders raw HTML as literal text and blocks unsafe or router-hijacking link schemes", () => {
		const html = renderProse(
			[
				"Type `Array<string>` or bare <script>alert(1)</script> and <img src=x onerror=alert(1)>.",
				"",
				"[evil](javascript:alert(1)) [ctrl](\u0001javascript:alert(1)) [hash](#/repos) [rel](routes.ts) [docs](https://omp.sh) [mail](mailto:ops@omp.sh)",
			].join("\n"),
		);

		expect(html).not.toContain("<script>");
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain('href="#/repos"');
		expect(html).not.toContain('href="routes.ts"');
		expect(html).toContain('<a href="https://omp.sh" target="_blank" rel="noopener noreferrer">docs</a>');
		expect(html).toContain('<a href="mailto:ops@omp.sh" target="_blank" rel="noopener noreferrer">mail</a>');
	});

	test("formats thinking blocks with markdown inside the collapsible body", () => {
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "**Plan**\n- Check `routes.ts`" },
					{ type: "text", text: "Done." },
				],
			},
		] as unknown as WireMessage[];

		const html = renderToStaticMarkup(createElement(Transcript, { messages, streaming: null, running: new Set() }));
		expect(html).toContain(
			'<details class="thinking"><summary>Thinking</summary><div class="thinking-body"><div class="prose"><p><strong>Plan</strong></p><ul><li>Check <code>routes.ts</code></li></ul></div></div></details>',
		);
	});

	test("keeps task checkboxes inline inside loose list items", () => {
		const html = renderProse("- [x] First task\n\n- [ ] Second task");
		expect(html).toContain(
			'<li class="task-item"><p><input type="checkbox" disabled="" checked=""/> First task</p></li>',
		);
		expect(html).toContain('<li class="task-item"><p><input type="checkbox" disabled=""/> Second task</p></li>');
	});
});
