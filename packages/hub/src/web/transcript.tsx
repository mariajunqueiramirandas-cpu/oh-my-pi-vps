/**
 * The conversation as a readable log. Assistant text reads like a document;
 * each tool call is one line that expands to its arguments and result.
 * Everything is rendered as text nodes: agent output never becomes markup.
 */
import type { Token, Tokens } from "@oh-my-pi/pi-utils/marked";
import { Lexer } from "@oh-my-pi/pi-utils/marked";
import { Fragment, type ReactNode, useMemo } from "react";
import type { WireMessage } from "../contract";

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function blocksOf(content: unknown): Rec[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? content.filter(isRec) : [];
}

function textOf(content: unknown): string {
	return blocksOf(content)
		.map(block => (block.type === "text" ? str(block.text) : block.type === "image" ? "[image]" : ""))
		.filter(Boolean)
		.join("\n");
}

const MAX_RESULT_CHARS = 20_000;

function clip(text: string): string {
	return text.length > MAX_RESULT_CHARS
		? `${text.slice(0, MAX_RESULT_CHARS)}\n… (${text.length - MAX_RESULT_CHARS} more characters)`
		: text;
}

/** The one argument that says what a tool call is about. */
function gist(args: unknown): string {
	if (!isRec(args)) return "";
	for (const key of [
		"command",
		"cmd",
		"path",
		"file_path",
		"filePath",
		"pattern",
		"query",
		"url",
		"description",
		"prompt",
		"task",
	]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return value.replace(/\s+/g, " ").trim();
	}
	const json = JSON.stringify(args);
	return json && json !== "{}" ? json : "";
}

const MARKDOWN_OPTIONS = { gfm: true, breaks: true } as const;

function safeHref(href: string): string | null {
	const trimmed = href.trim();
	try {
		const url = new URL(trimmed);
		if (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:") {
			return trimmed;
		}
	} catch {}
	return null;
}

function cleanHtmlText(raw: string): string {
	return raw.replace(/<\/?(?:advisory|span|text)\b(?:\s[^>]*)?\s*\/?>/gi, "");
}

function renderInline(tokens: readonly Token[]): ReactNode[] {
	const out: ReactNode[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (!token) continue;
		switch (token.type) {
			case "escape":
				out.push(token.text);
				break;
			case "text":
				if ("tokens" in token && Array.isArray(token.tokens) && token.tokens.length > 0) {
					out.push(<Fragment key={index}>{renderInline(token.tokens)}</Fragment>);
				} else {
					out.push(token.text);
				}
				break;
			case "codespan":
				out.push(<code key={index}>{token.text}</code>);
				break;
			case "strong":
				out.push(<strong key={index}>{renderInline(token.tokens)}</strong>);
				break;
			case "em":
				out.push(<em key={index}>{renderInline(token.tokens)}</em>);
				break;
			case "del":
				out.push(<del key={index}>{renderInline(token.tokens)}</del>);
				break;
			case "br":
				out.push(<br key={index} />);
				break;
			case "link": {
				const url = safeHref(token.href);
				const children = renderInline(token.tokens);
				if (url) {
					out.push(
						<a key={index} href={url} title={token.title ?? undefined} target="_blank" rel="noopener noreferrer">
							{children}
						</a>,
					);
				} else {
					out.push(<Fragment key={index}>{children}</Fragment>);
				}
				break;
			}
			case "image": {
				const url = safeHref(token.href);
				const label = token.text || url || "[image]";
				if (url) {
					out.push(
						<a key={index} href={url} title={token.title ?? undefined} target="_blank" rel="noopener noreferrer">
							{label}
						</a>,
					);
				} else {
					out.push(label);
				}
				break;
			}
			case "checkbox":
				out.push(<input key={index} type="checkbox" checked={token.checked} disabled />);
				out.push(" ");
				break;
			case "html": {
				const cleaned = cleanHtmlText(token.text);
				if (cleaned) out.push(cleaned);
				break;
			}
			default:
				if ("tokens" in token && Array.isArray(token.tokens)) {
					out.push(<Fragment key={index}>{renderInline(token.tokens)}</Fragment>);
				} else if ("text" in token && typeof token.text === "string") {
					out.push(token.text);
				}
				break;
		}
	}
	return out;
}

function renderHeading(token: Tokens.Heading, key: number): ReactNode {
	const children = renderInline(token.tokens);
	switch (token.depth) {
		case 1:
			return <h1 key={key}>{children}</h1>;
		case 2:
			return <h2 key={key}>{children}</h2>;
		case 3:
			return <h3 key={key}>{children}</h3>;
		case 4:
			return <h4 key={key}>{children}</h4>;
		case 5:
			return <h5 key={key}>{children}</h5>;
		default:
			return <h6 key={key}>{children}</h6>;
	}
}

function renderListItem(item: Tokens.ListItem, key: number): ReactNode {
	const first = item.tokens[0];
	const second = item.tokens[1];
	if (first?.type === "checkbox" && second?.type === "paragraph") {
		return (
			<li key={key} className="task-item">
				<p>
					<input type="checkbox" checked={first.checked} disabled /> {renderInline(second.tokens)}
				</p>
				{renderBlocks(item.tokens.slice(2))}
			</li>
		);
	}
	return (
		<li key={key} className={item.task ? "task-item" : undefined}>
			{renderBlocks(item.tokens)}
		</li>
	);
}

function renderBlocks(tokens: readonly Token[]): ReactNode[] {
	const out: ReactNode[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (!token) continue;
		switch (token.type) {
			case "space":
			case "def":
				break;
			case "hr":
				out.push(<hr key={index} />);
				break;
			case "heading":
				out.push(renderHeading(token as Tokens.Heading, index));
				break;
			case "code": {
				const lang = (token.lang ?? "").match(/^\S*/)?.[0] ?? "";
				out.push(
					<pre key={index}>
						<code className={lang ? `language-${lang}` : undefined}>{token.text.replace(/\n$/, "")}</code>
					</pre>,
				);
				break;
			}
			case "blockquote":
				out.push(<blockquote key={index}>{renderBlocks(token.tokens)}</blockquote>);
				break;
			case "list": {
				const list = token as Tokens.List;
				const items = list.items.map((item, itemIndex) => renderListItem(item, itemIndex));
				if (list.ordered) {
					const start = typeof list.start === "number" && list.start !== 1 ? list.start : undefined;
					out.push(
						<ol key={index} start={start}>
							{items}
						</ol>,
					);
				} else {
					out.push(<ul key={index}>{items}</ul>);
				}
				break;
			}
			case "paragraph":
				out.push(<p key={index}>{renderInline(token.tokens)}</p>);
				break;
			case "table": {
				const table = token as Tokens.Table;
				out.push(
					<div key={index} className="table-wrap">
						<table>
							<thead>
								<tr>
									{table.header.map((cell, col) => (
										<th key={col} style={cell.align ? { textAlign: cell.align } : undefined}>
											{renderInline(cell.tokens)}
										</th>
									))}
								</tr>
							</thead>
							{table.rows.length > 0 && (
								<tbody>
									{table.rows.map((row, rowIndex) => (
										<tr key={rowIndex}>
											{row.map((cell, col) => (
												<td key={col} style={cell.align ? { textAlign: cell.align } : undefined}>
													{renderInline(cell.tokens)}
												</td>
											))}
										</tr>
									))}
								</tbody>
							)}
						</table>
					</div>,
				);
				break;
			}
			case "checkbox":
				out.push(<input key={index} type="checkbox" checked={token.checked} disabled />);
				out.push(" ");
				break;
			case "html": {
				const cleaned = cleanHtmlText(token.text).trim();
				if (cleaned) {
					out.push(token.pre ? <pre key={index}>{cleaned}</pre> : <p key={index}>{cleaned}</p>);
				}
				break;
			}
			case "text":
				if ("tokens" in token && Array.isArray(token.tokens) && token.tokens.length > 0) {
					out.push(<Fragment key={index}>{renderInline(token.tokens)}</Fragment>);
				} else {
					out.push(token.text);
				}
				break;
			default:
				out.push(<Fragment key={index}>{renderInline([token])}</Fragment>);
				break;
		}
	}
	return out;
}

export function Prose(props: { text: string }) {
	const nodes = useMemo(() => renderBlocks(Lexer.lex(props.text, MARKDOWN_OPTIONS)), [props.text]);
	return <div className="prose">{nodes}</div>;
}

interface Outcome {
	text: string;
	isError: boolean;
}

function ToolLine(props: { name: string; args: unknown; outcome?: Outcome; running: boolean }) {
	const state = props.running ? " running" : props.outcome?.isError ? " error" : "";
	const mark = props.running ? "running" : props.outcome ? (props.outcome.isError ? "failed" : "") : "";
	// A call whose only argument is its command or path shows that value as is.
	const entries = isRec(props.args) ? Object.entries(props.args) : [];
	const args =
		entries.length === 1 && typeof entries[0][1] === "string"
			? entries[0][1]
			: entries.length > 0
				? JSON.stringify(props.args, null, 2)
				: "";
	return (
		<details className={`tool${state}`}>
			<summary>
				<span className="name">{props.name}</span>
				<span className="what">{gist(props.args)}</span>
				{mark && <span className="result-mark">{mark}</span>}
			</summary>
			<div className="tool-body">
				{args && <pre>{args}</pre>}
				{props.outcome?.text && <pre>{clip(props.outcome.text)}</pre>}
			</div>
		</details>
	);
}

function AssistantMessage(props: { message: Rec; outcomes: Map<string, Outcome>; running: Set<string> }) {
	const nodes: ReactNode[] = [];
	blocksOf(props.message.content).forEach((block, index) => {
		if (block.type === "text" && str(block.text).trim()) {
			nodes.push(<Prose key={index} text={str(block.text)} />);
		} else if (block.type === "thinking" && str(block.thinking).trim()) {
			nodes.push(
				<details key={index} className="thinking">
					<summary>Thinking</summary>
					<div className="thinking-body">
						<Prose text={str(block.thinking)} />
					</div>
				</details>,
			);
		} else if (block.type === "toolCall") {
			const id = str(block.id);
			nodes.push(
				<ToolLine
					key={id || index}
					name={str(block.name) || "tool"}
					args={block.arguments}
					outcome={props.outcomes.get(id)}
					running={props.running.has(id)}
				/>,
			);
		}
	});
	const error = str(props.message.errorMessage);
	if (error)
		nodes.push(
			<div key="error" className="notice error">
				{error}
			</div>,
		);
	return nodes.length > 0 ? <div className="msg assistant">{nodes}</div> : null;
}

function MessageView(props: { message: Rec; outcomes: Map<string, Outcome>; running: Set<string> }) {
	const { message } = props;
	switch (message.role) {
		case "user": {
			const text = textOf(message.content);
			return text ? <div className="msg user">{text}</div> : null;
		}
		case "assistant":
			return <AssistantMessage {...props} />;
		case "bashExecution": {
			const output = str(message.output);
			const code = message.exitCode;
			return (
				<div className="msg">
					<ToolLine
						name="shell"
						args={{ command: str(message.command) }}
						outcome={{ text: output, isError: typeof code === "number" && code !== 0 }}
						running={false}
					/>
				</div>
			);
		}
		case "compactionSummary":
		case "branchSummary":
			return <p className="note">Earlier conversation was summarized to save context.</p>;
		default:
			return null;
	}
}

export function Transcript(props: { messages: WireMessage[]; streaming: WireMessage | null; running: Set<string> }) {
	const outcomes = new Map<string, Outcome>();
	for (const message of props.messages as unknown[]) {
		if (isRec(message) && message.role === "toolResult") {
			outcomes.set(str(message.toolCallId), { text: textOf(message.content), isError: message.isError === true });
		}
	}
	const all = props.streaming ? [...props.messages, props.streaming] : props.messages;
	return (
		<>
			{(all as unknown[]).map((message, index) =>
				isRec(message) ? (
					// Messages carry no stable id; their position in the transcript is stable.
					<MessageView key={index} message={message} outcomes={outcomes} running={props.running} />
				) : null,
			)}
		</>
	);
}
