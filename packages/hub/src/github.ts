/**
 * GitHub authentication (OAuth device flow), git/sandbox credentials, and
 * opening pull requests for session branches.
 */
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { logger } from "@oh-my-pi/pi-utils";
import type { ResolvedHubConfig } from "./config";
import { HubError } from "./errors";
import { newId } from "./ids";
import type { HubStore } from "./store";

const GITHUB_SETTING_KEY = "githubAuth";
const OAUTH_SCOPE = "repo read:user user:email";
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const RETAIN_MS = 10 * 60_000;

export interface GithubAccount {
	login: string;
	name: string;
	email: string;
	connectedAt: number;
}

export interface GithubStatus {
	connected: boolean;
	source: "oauth" | "env" | null;
	account: GithubAccount | null;
}

export interface GithubLoginView {
	id: string;
	status: "starting" | "waiting" | "done" | "failed" | "cancelled";
	url: string | null;
	userCode: string | null;
	error: string | null;
	account: GithubAccount | null;
	startedAt: number;
}

interface StoredGithubAuth {
	token: string;
	account: GithubAccount;
}

interface Flow {
	view: GithubLoginView;
	abort: AbortController;
}

export interface GithubServiceOptions {
	/** Replaces `fetch` for GitHub OAuth and API calls (tests). */
	fetch?: FetchImpl;
	/** Minimum device-flow poll interval in ms (default 1000). */
	minPollMs?: number;
}

export interface PullRequestInput {
	apiUrl: string;
	token: string;
	owner: string;
	repo: string;
	head: string;
	base: string;
	title: string;
	body?: string;
	draft?: boolean;
	fetch?: FetchImpl;
}

interface GithubPull {
	html_url: string;
	number: number;
}

interface DeviceCodePayload {
	device_code?: unknown;
	user_code?: unknown;
	verification_uri?: unknown;
	interval?: unknown;
	expires_in?: unknown;
}

interface DeviceTokenPayload {
	access_token?: unknown;
	error?: unknown;
	error_description?: unknown;
	interval?: unknown;
}

interface GithubUserPayload {
	id?: unknown;
	login?: unknown;
	name?: unknown;
	email?: unknown;
}

interface GithubEmailPayload {
	email?: unknown;
	primary?: unknown;
	verified?: unknown;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) throw new Error(String((signal.reason as Error | undefined)?.message ?? "cancelled"));
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		reject(new Error(String((signal.reason as Error | undefined)?.message ?? "cancelled")));
	};
	const timer = setTimeout(() => {
		signal.removeEventListener("abort", onAbort);
		resolve();
	}, ms);
	signal.addEventListener("abort", onAbort, { once: true });
	await promise;
}

/** Open a pull request, or return the open one that already exists for `head`. */
export async function openPullRequest(
	input: PullRequestInput,
): Promise<{ url: string; number: number; created: boolean }> {
	const fetchImpl = input.fetch ?? fetch;
	const base = `${input.apiUrl.replace(/\/+$/, "")}/repos/${input.owner}/${input.repo}/pulls`;
	const headers = {
		Accept: "application/vnd.github+json",
		Authorization: `Bearer ${input.token}`,
		"X-GitHub-Api-Version": "2022-11-28",
		"Content-Type": "application/json",
	};
	const response = await fetchImpl(base, {
		method: "POST",
		headers,
		body: JSON.stringify({
			title: input.title,
			body: input.body ?? "",
			head: input.head,
			base: input.base,
			draft: input.draft ?? false,
		}),
		signal: AbortSignal.timeout(30_000),
	});
	if (response.ok) {
		const pull = (await response.json()) as GithubPull;
		return { url: pull.html_url, number: pull.number, created: true };
	}
	if (response.status === 422) {
		const existing = await fetchImpl(
			`${base}?state=open&head=${encodeURIComponent(`${input.owner}:${input.head}`)}`,
			{
				headers,
				signal: AbortSignal.timeout(30_000),
			},
		);
		if (existing.ok) {
			const pulls = (await existing.json()) as GithubPull[];
			if (pulls[0]) return { url: pulls[0].html_url, number: pulls[0].number, created: false };
		}
	}
	const detail = await response.text().catch(() => "");
	throw new HubError(502, `GitHub refused the pull request (${response.status}): ${detail.slice(0, 500)}`);
}

export class GithubService {
	readonly #store: HubStore;
	readonly #config: ResolvedHubConfig["github"];
	readonly #fetch: FetchImpl;
	readonly #minPollMs: number;
	readonly #flows = new Map<string, Flow>();

	constructor(store: HubStore, config: ResolvedHubConfig["github"], options: GithubServiceOptions = {}) {
		this.#store = store;
		this.#config = config;
		this.#fetch = options.fetch ?? fetch;
		this.#minPollMs = options.minPollMs ?? 1000;
	}

	get webUrl(): string {
		return this.#config.webUrl;
	}

	get apiUrl(): string {
		return this.#config.apiUrl;
	}

	status(): GithubStatus {
		const stored = this.#stored();
		if (stored) return { connected: true, source: "oauth", account: stored.account };
		if (process.env[this.#config.tokenEnv]?.trim()) {
			return { connected: true, source: "env", account: null };
		}
		return { connected: false, source: null, account: null };
	}

	token(): string | null {
		return this.#stored()?.token ?? process.env[this.#config.tokenEnv]?.trim() ?? null;
	}

	requireToken(): string {
		const token = this.token();
		if (!token) {
			throw new HubError(
				422,
				`sign in to GitHub in Settings (or set ${this.#config.tokenEnv} in the hub's environment) to open pull requests`,
			);
		}
		return token;
	}

	/** Commit author identity: the signed-in GitHub account when connected, else `fallback`. */
	author(fallback: { name: string; email: string }): { name: string; email: string } {
		const account = this.#stored()?.account;
		return account ? { name: account.name, email: account.email } : fallback;
	}

	/**
	 * Git configuration variables that authenticate HTTPS requests to GitHub and
	 * rewrite SSH GitHub URLs to HTTPS without writing tokens to `.git/config`.
	 */
	gitEnv(): Record<string, string> {
		const token = this.token();
		if (!token) return {};
		const webUrl = this.#config.webUrl.replace(/\/+$/, "");
		let host = "github.com";
		try {
			host = new URL(webUrl).host || "github.com";
		} catch {
			// Keep default host.
		}
		const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
		return {
			GIT_CONFIG_COUNT: "4",
			GIT_CONFIG_KEY_0: `http.${webUrl}/.extraheader`,
			GIT_CONFIG_VALUE_0: "",
			GIT_CONFIG_KEY_1: `http.${webUrl}/.extraheader`,
			GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${basic}`,
			GIT_CONFIG_KEY_2: `url.${webUrl}/.insteadOf`,
			GIT_CONFIG_VALUE_2: `git@${host}:`,
			GIT_CONFIG_KEY_3: `url.${webUrl}/.insteadOf`,
			GIT_CONFIG_VALUE_3: `ssh://git@${host}/`,
		};
	}

	/**
	 * Environment variables given to agent sandboxes so `git commit`, `git push`
	 * and `gh` work with the hub's GitHub login.
	 */
	sandboxEnv(fallbackAuthor: { name: string; email: string }): Record<string, string> {
		const author = this.author(fallbackAuthor);
		const token = this.token();
		return {
			GIT_AUTHOR_NAME: author.name,
			GIT_AUTHOR_EMAIL: author.email,
			GIT_COMMITTER_NAME: author.name,
			GIT_COMMITTER_EMAIL: author.email,
			...(token
				? {
						GITHUB_TOKEN: token,
						GH_TOKEN: token,
						...this.gitEnv(),
					}
				: {}),
		};
	}

	async openPullRequest(input: {
		owner: string;
		repo: string;
		head: string;
		base: string;
		title: string;
		body?: string;
		draft?: boolean;
	}): Promise<{ url: string; number: number; created: boolean }> {
		return openPullRequest({
			...input,
			apiUrl: this.#config.apiUrl,
			token: this.requireToken(),
			fetch: this.#fetch,
		});
	}

	/** Start a GitHub device-flow sign-in, or return the one already running. */
	startLogin(): GithubLoginView {
		for (const flow of this.#flows.values()) {
			if (flow.view.status === "starting" || flow.view.status === "waiting") {
				return { ...flow.view };
			}
		}
		const flow: Flow = {
			view: {
				id: newId("ghl"),
				status: "starting",
				url: null,
				userCode: null,
				error: null,
				account: null,
				startedAt: Date.now(),
			},
			abort: new AbortController(),
		};
		this.#flows.set(flow.view.id, flow);
		void this.#runLogin(flow);
		return { ...flow.view };
	}

	getLogin(id: string): GithubLoginView {
		return { ...this.#flow(id).view };
	}

	cancelLogin(id: string): GithubLoginView {
		const flow = this.#flow(id);
		flow.abort.abort(new Error("cancelled from the app"));
		return { ...flow.view };
	}

	signOut(): void {
		this.#store.deleteSetting(GITHUB_SETTING_KEY);
	}

	async shutdown(): Promise<void> {
		for (const flow of this.#flows.values()) flow.abort.abort(new Error("hub shutting down"));
	}

	#stored(): StoredGithubAuth | null {
		const row = this.#store.setting<StoredGithubAuth>(GITHUB_SETTING_KEY);
		if (!row?.value?.token || !row.value.account?.login) return null;
		return row.value;
	}

	#flow(id: string): Flow {
		const flow = this.#flows.get(id);
		if (!flow) throw new HubError(404, `GitHub sign-in ${id} not found`);
		return flow;
	}

	async #runLogin(flow: Flow): Promise<void> {
		const { view, abort } = flow;
		const timeout = setTimeout(() => abort.abort(new Error("sign-in took longer than 15 minutes")), LOGIN_TIMEOUT_MS);
		timeout.unref();
		const webBase = this.#config.webUrl.replace(/\/+$/, "");
		const oauthHeaders = {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
			"User-Agent": "omp-hub",
		};
		try {
			const codeResponse = await this.#fetch(`${webBase}/login/device/code`, {
				method: "POST",
				headers: oauthHeaders,
				body: new URLSearchParams({
					client_id: this.#config.clientId,
					scope: OAUTH_SCOPE,
				}),
				signal: abort.signal,
			});
			if (!codeResponse.ok) {
				const text = await codeResponse.text().catch(() => "");
				throw new Error(`GitHub device code request failed (${codeResponse.status}): ${text.slice(0, 300)}`);
			}
			const device = (await codeResponse.json()) as DeviceCodePayload;
			if (
				typeof device.device_code !== "string" ||
				typeof device.user_code !== "string" ||
				typeof device.verification_uri !== "string" ||
				typeof device.interval !== "number" ||
				typeof device.expires_in !== "number"
			) {
				throw new Error("GitHub returned an invalid device code response");
			}
			view.url = device.verification_uri;
			view.userCode = device.user_code;
			view.status = "waiting";

			const token = await this.#pollToken(
				`${webBase}/login/oauth/access_token`,
				oauthHeaders,
				device.device_code,
				device.interval,
				device.expires_in,
				abort.signal,
			);
			const account = await this.#fetchAccount(token, abort.signal);
			this.#store.putSetting(GITHUB_SETTING_KEY, { token, account }, account.connectedAt);
			view.account = account;
			view.status = "done";
		} catch (error) {
			view.status = abort.signal.aborted ? "cancelled" : "failed";
			view.error = abort.signal.aborted
				? String((abort.signal.reason as Error | undefined)?.message ?? "cancelled")
				: error instanceof Error
					? error.message
					: String(error);
			if (view.status === "failed") logger.warn("hub: GitHub sign-in failed", { error: view.error });
		} finally {
			clearTimeout(timeout);
			setTimeout(() => this.#flows.delete(view.id), RETAIN_MS).unref();
		}
	}

	async #pollToken(
		url: string,
		headers: Record<string, string>,
		deviceCode: string,
		intervalSeconds: number,
		expiresInSeconds: number,
		signal: AbortSignal,
	): Promise<string> {
		const deadline = Date.now() + expiresInSeconds * 1000;
		let intervalMs = Math.max(this.#minPollMs, Math.floor(intervalSeconds * 1000));
		while (Date.now() < deadline) {
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) break;
			await abortableSleep(Math.min(intervalMs, remainingMs), signal);
			const response = await this.#fetch(url, {
				method: "POST",
				headers,
				body: new URLSearchParams({
					client_id: this.#config.clientId,
					device_code: deviceCode,
					grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				}),
				signal,
			});
			if (!response.ok) {
				const text = await response.text().catch(() => "");
				throw new Error(`GitHub token poll failed (${response.status}): ${text.slice(0, 300)}`);
			}
			const payload = (await response.json()) as DeviceTokenPayload;
			if (typeof payload.access_token === "string" && payload.access_token.length > 0) {
				return payload.access_token;
			}
			if (payload.error === "authorization_pending") continue;
			if (payload.error === "slow_down") {
				intervalMs =
					typeof payload.interval === "number" && payload.interval > 0
						? Math.max(this.#minPollMs, Math.floor(payload.interval * 1000))
						: intervalMs + 5000;
				continue;
			}
			if (typeof payload.error === "string") {
				const detail = typeof payload.error_description === "string" ? `: ${payload.error_description}` : "";
				throw new Error(`GitHub device flow failed (${payload.error}${detail})`);
			}
		}
		throw new Error("GitHub device code expired before it was approved");
	}

	async #fetchAccount(token: string, signal: AbortSignal): Promise<GithubAccount> {
		const apiBase = this.#config.apiUrl.replace(/\/+$/, "");
		const headers = {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"X-GitHub-Api-Version": "2022-11-28",
			"User-Agent": "omp-hub",
		};
		const userResponse = await this.#fetch(`${apiBase}/user`, { headers, signal });
		if (!userResponse.ok) {
			const text = await userResponse.text().catch(() => "");
			throw new Error(`GitHub /user failed (${userResponse.status}): ${text.slice(0, 300)}`);
		}
		const user = (await userResponse.json()) as GithubUserPayload;
		if (typeof user.login !== "string" || !user.login.trim()) {
			throw new Error("GitHub did not return an account login");
		}
		const login = user.login.trim();
		const name = typeof user.name === "string" && user.name.trim() ? user.name.trim() : login;
		let email = typeof user.email === "string" && user.email.trim() ? user.email.trim() : null;
		if (!email) {
			const emailsResponse = await this.#fetch(`${apiBase}/user/emails`, { headers, signal }).catch(() => null);
			if (emailsResponse?.ok) {
				const list = (await emailsResponse.json().catch(() => [])) as GithubEmailPayload[];
				if (Array.isArray(list)) {
					const pick =
						list.find(item => item.primary === true && item.verified === true) ??
						list.find(item => item.verified === true) ??
						list[0];
					if (typeof pick?.email === "string" && pick.email.trim()) email = pick.email.trim();
				}
			}
		}
		if (!email) {
			email =
				typeof user.id === "number" && Number.isSafeInteger(user.id)
					? `${user.id}+${login}@users.noreply.github.com`
					: `${login}@users.noreply.github.com`;
		}
		return { login, name, email, connectedAt: Date.now() };
	}
}
