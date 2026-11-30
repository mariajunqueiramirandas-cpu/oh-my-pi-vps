import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { createHubClient } from "../src/client";
import type { GithubLoginView, GithubStatus } from "../src/github";
import { type RunningHub, startHub } from "../src/server";
import { createOrigin, FakeAgentRuntime, RecordingNotifier, testConfig, until } from "./helpers";

const GH_WEB = "https://github.com";
const GH_API = "https://api.github.com";
const GH_TOKEN = "gho_hub_device_token_1234567890";

interface FakeGithubOptions {
	userEmail?: string | null;
	emails?: Array<{ email: string; primary: boolean; verified: boolean }>;
}

/** GitHub's device flow, `/user`, `/user/emails`, and pull-request endpoints. */
function fakeGithub(options: FakeGithubOptions = {}) {
	let polls = 0;
	const calls: Array<{ method: string; url: string; auth: string | null; body: string }> = [];
	const respond = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
	const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const method = init?.method ?? "GET";
		const headers = new Headers(init?.headers);
		const body = init?.body ? String(init.body) : "";
		calls.push({ method, url, auth: headers.get("Authorization"), body });

		if (url === `${GH_WEB}/login/device/code` && method === "POST") {
			return respond({
				device_code: "dc_1",
				user_code: "ABCD-1234",
				verification_uri: `${GH_WEB}/login/device`,
				interval: 0.01,
				expires_in: 600,
			});
		}
		if (url === `${GH_WEB}/login/oauth/access_token` && method === "POST") {
			polls++;
			if (polls === 1) return respond({ error: "authorization_pending" });
			return respond({ access_token: GH_TOKEN, token_type: "bearer", scope: "repo,read:user,user:email" });
		}
		if (url === `${GH_API}/user` && method === "GET") {
			if (headers.get("Authorization") !== `Bearer ${GH_TOKEN}`) return respond({ message: "Bad credentials" }, 401);
			return respond({
				id: 4242,
				login: "octocat",
				name: "Mona Octocat",
				email: options.userEmail === undefined ? null : options.userEmail,
			});
		}
		if (url === `${GH_API}/user/emails` && method === "GET") {
			if (headers.get("Authorization") !== `Bearer ${GH_TOKEN}`) return respond({ message: "Bad credentials" }, 401);
			return respond(
				options.emails ?? [
					{ email: "secondary@example.com", primary: false, verified: true },
					{ email: "mona@example.com", primary: true, verified: true },
				],
			);
		}
		if (url.startsWith(`${GH_API}/repos/`) && url.endsWith("/pulls") && method === "POST") {
			if (headers.get("Authorization") !== `Bearer ${GH_TOKEN}`) return respond({ message: "Bad credentials" }, 401);
			return respond({ html_url: "https://github.com/octocat/demo/pull/7", number: 7 }, 201);
		}
		return respond({ message: "not found" }, 404);
	};
	return { fetch: fetchImpl as typeof fetch, calls };
}

let hub: RunningHub | undefined;
let temp: TempDir | undefined;

afterEach(async () => {
	await hub?.stop();
	await temp?.remove();
	hub = undefined;
	temp = undefined;
});

async function boot(loginFetch?: typeof fetch, overrides: Record<string, unknown> = {}) {
	temp = await TempDir.create("@omp-hub-github-");
	const config = testConfig(temp.join("data"), {
		listen: { host: "127.0.0.1", port: 1 },
		...overrides,
	});
	const runtime = new FakeAgentRuntime();
	hub = await startHub(config, {
		runtime,
		notifier: new RecordingNotifier(),
		port: 0,
		loginFetch,
		githubMinPollMs: 5,
	});
	const token = hub.bootstrapToken;
	if (!token) throw new Error("expected a bootstrap token");
	return { hub, runtime, temp, token, client: createHubClient(hub.url, token) };
}

async function signInGithub(running: RunningHub, client: ReturnType<typeof createHubClient>): Promise<GithubLoginView> {
	const res = await client.api.github.login.$post();
	expect(res.status).toBe(202);
	const started = (await res.json()) as GithubLoginView;
	await until(() => {
		const status = running.services.github.getLogin(started.id).status;
		return status === "done" || status === "failed" || status === "cancelled";
	});
	return (await (await client.api.github.login[":id"].$get({ param: { id: started.id } })).json()) as GithubLoginView;
}

describe("GitHub OAuth device flow and git/sandbox credentials", () => {
	test("device flow signs in, resolves commit identity, and enables direct sandbox commits/pushes and hub PRs", async () => {
		const gh = fakeGithub();
		const { hub: running, runtime, temp: root, client } = await boot(gh.fetch);

		const initialStatus = (await (await client.api.github.$get()).json()) as GithubStatus;
		expect(initialStatus).toEqual({ connected: false, source: null, account: null });
		expect((await (await client.api.info.$get()).json()).github).toBe(false);

		const finished = await signInGithub(running, client);
		expect(finished).toMatchObject({
			status: "done",
			url: "https://github.com/login/device",
			userCode: "ABCD-1234",
			error: null,
			account: {
				login: "octocat",
				name: "Mona Octocat",
				email: "mona@example.com",
			},
		});

		const status = (await (await client.api.github.$get()).json()) as GithubStatus;
		expect(status).toMatchObject({
			connected: true,
			source: "oauth",
			account: { login: "octocat", name: "Mona Octocat", email: "mona@example.com" },
		});
		expect(JSON.stringify(status)).not.toContain(GH_TOKEN);
		expect((await (await client.api.info.$get()).json()).github).toBe(true);

		// Create a session and verify the sandbox receives GitHub credentials and commit identity.
		const origin = await createOrigin(root.path());
		const repo = running.services.repos.add(origin, "octocat/demo");
		await running.services.repos.settled(repo.id);
		const session = running.services.sessions.create({ repoId: repo.id, title: "Direct push" });
		await running.services.sessions.settled(session.id);

		const spec = runtime.specs.at(-1);
		expect(spec?.env.GITHUB_TOKEN).toBe(GH_TOKEN);
		expect(spec?.env.GH_TOKEN).toBe(GH_TOKEN);
		expect(spec?.env.GIT_AUTHOR_NAME).toBe("Mona Octocat");
		expect(spec?.env.GIT_AUTHOR_EMAIL).toBe("mona@example.com");
		expect(spec?.env.GIT_COMMITTER_NAME).toBe("Mona Octocat");
		expect(spec?.env.GIT_COMMITTER_EMAIL).toBe("mona@example.com");
		const expectedBasic = Buffer.from(`x-access-token:${GH_TOKEN}`).toString("base64");
		expect(spec?.env.GIT_CONFIG_VALUE_1).toBe(`AUTHORIZATION: basic ${expectedBasic}`);

		// Inside the sandbox: commit and push directly to origin without going through hub publish first.
		const work = path.join(running.services.config.dataDir, "sessions", session.id, "work");
		await Bun.write(path.join(work, "from-sandbox.txt"), "pushed by agent\n");
		const pushRun = await runtime.run(
			spec!,
			["sh", "-c", "git add from-sandbox.txt && git commit -m 'agent commit' && git push"],
			{ timeoutMs: 30_000 },
		);
		expect(pushRun.exitCode).toBe(0);

		// Verify the commit landed on origin with the GitHub user's author name and email.
		const logLine = (
			await $`git -C ${origin} log -1 --format='%an <%ae>: %s' refs/heads/${session.branch}`.text()
		).trim();
		expect(logLine).toBe("Mona Octocat <mona@example.com>: agent commit");

		// Opening a pull request from the hub after the agent already pushed in the sandbox succeeds cleanly.
		const prRes = await client.api.sessions[":id"]["pull-request"].$post({
			param: { id: session.id },
			json: { title: "Ship agent work", body: "Ready for review" },
		});
		expect(prRes.status).toBe(200);
		expect(await prRes.json()).toEqual({
			url: "https://github.com/octocat/demo/pull/7",
			number: 7,
			created: true,
		});
		expect(gh.calls.some(call => call.url === `${GH_API}/repos/octocat/demo/pulls` && call.method === "POST")).toBe(
			true,
		);

		// Signing out clears the stored credential.
		expect((await client.api.github.$delete()).status).toBe(200);
		expect(await (await client.api.github.$get()).json()).toEqual({
			connected: false,
			source: null,
			account: null,
		});
	});

	test("falls back to GitHub's id+login noreply address when /user and /user/emails return no email", async () => {
		const gh = fakeGithub({ userEmail: null, emails: [] });
		const { hub: running, client } = await boot(gh.fetch);
		const finished = await signInGithub(running, client);
		expect(finished.account).toMatchObject({
			login: "octocat",
			name: "Mona Octocat",
			email: "4242+octocat@users.noreply.github.com",
		});
	});
});
