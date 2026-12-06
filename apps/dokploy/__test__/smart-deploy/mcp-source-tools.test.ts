import type { McpApiPath } from "@dokploy/server/mcp/api-paths";
import {
	registerSourceTools,
	resolveGithubConnection,
} from "@dokploy/server/mcp/source-tools";
import type { McpPrincipal } from "@dokploy/server/mcp/token";
import type { McpActionDeps, RegisterTool } from "@dokploy/server/mcp/tool-kit";
import { describe, expect, it } from "vitest";

type Row = Record<string, unknown>;

const repo = (full: string) => {
	const [owner, name] = full.split("/");
	return {
		name,
		owner: { login: owner },
		private: true,
		default_branch: "main",
	};
};

/** A fake Dokploy API: answers per path, records every call. */
const fakeApi = (
	answers: Partial<Record<McpApiPath, (input: Row) => unknown>>,
) => {
	const calls: { path: McpApiPath; input: Row }[] = [];
	const api = async <T>(path: McpApiPath, input?: unknown) => {
		calls.push({ path, input: (input ?? {}) as Row });
		const answer = answers[path];
		if (!answer) throw new Error(`unexpected call ${path}`);
		return answer((input ?? {}) as Row) as T;
	};
	return { api, calls };
};

const tools = (answers: Parameters<typeof fakeApi>[0]) => {
	const { api, calls } = fakeApi(answers);
	const handlers = new Map<string, (args: Row) => Promise<unknown>>();
	const tool = ((name, _scope, config, handler) => {
		handlers.set(name, async (args) => handler(config.input.parse(args)));
	}) as RegisterTool;
	registerSourceTools({
		tool,
		principal: {} as McpPrincipal,
		deps: { callApi: (_p, path, input) => api(path, input) } as McpActionDeps,
	});
	const run = async (name: string, args: Row) => {
		const result = (await handlers.get(name)?.(args)) as {
			structuredContent?: Row;
		};
		return result.structuredContent as Row;
	};
	return { run, calls };
};

describe("Finding the GitHub connection for a repository", () => {
	it("uses the only connection", async () => {
		const { api } = fakeApi({
			"github.githubProviders": () => [
				{ githubId: "gh1", gitProvider: { name: "Me" } },
			],
		});
		await expect(
			resolveGithubConnection(api, "im-sacha-cohen", "sevivon-show"),
		).resolves.toBe("gh1");
	});

	it("picks the connection whose installation sees the repository", async () => {
		const { api } = fakeApi({
			"github.githubProviders": () => [
				{ githubId: "work" },
				{ githubId: "perso" },
			],
			"github.getGithubRepositories": ({ githubId }) =>
				githubId === "perso"
					? [repo("im-sacha-cohen/sevivon-show")]
					: [repo("acme/site")],
		});
		await expect(
			resolveGithubConnection(api, "im-sacha-cohen", "Sevivon-Show"),
		).resolves.toBe("perso");
	});

	it("says what to do when no connection can see it, or none exists", async () => {
		const none = fakeApi({ "github.githubProviders": () => [] });
		await expect(resolveGithubConnection(none.api, "a", "b")).rejects.toThrow(
			/No GitHub connection/,
		);
		const blind = fakeApi({
			"github.githubProviders": () => [{ githubId: "x" }, { githubId: "y" }],
			"github.getGithubRepositories": () => [],
		});
		await expect(resolveGithubConnection(blind.api, "a", "b")).rejects.toThrow(
			/None of the GitHub connections can see a\/b/,
		);
	});
});

describe("MCP source and mount tools", () => {
	it("lists Git connections with their IDs and no secrets", async () => {
		const { run } = tools({
			"gitProvider.getAll": () => [
				{
					name: "GitHub perso",
					providerType: "github",
					github: { githubId: "gh1", isConfigured: true, githubAppName: "x" },
					gitlab: null,
					gitea: null,
					bitbucket: null,
				},
			],
		});
		const result = await run("dokploy_list_git_providers", {});
		expect(result.providers).toEqual([
			{
				name: "GitHub perso",
				type: "github",
				githubId: "gh1",
				configured: true,
			},
		]);
	});

	it("lists matching repositories, then a repository's branches", async () => {
		const { run } = tools({
			"github.githubProviders": () => [{ githubId: "gh1" }],
			"github.getGithubRepositories": () => [
				repo("im-sacha-cohen/sevivon-show"),
				repo("im-sacha-cohen/sftpgo"),
			],
			"github.getGithubBranches": () => [{ name: "main" }, { name: "dev" }],
		});
		expect(
			(await run("dokploy_list_git_repositories", { query: "sevivon" }))
				.repositories,
		).toEqual([
			{
				githubId: "gh1",
				repository: "im-sacha-cohen/sevivon-show",
				private: true,
				defaultBranch: "main",
				updatedAt: null,
			},
		]);
		expect(
			await run("dokploy_list_git_repositories", {
				repository: "im-sacha-cohen/sevivon-show",
			}),
		).toEqual({
			githubId: "gh1",
			repository: "im-sacha-cohen/sevivon-show",
			branches: ["main", "dev"],
		});
	});

	it("adds a named volume, and refuses a second mount on the same path", async () => {
		const mounts: Row[] = [];
		const { run, calls } = tools({
			"mounts.listByServiceId": () => mounts,
			"mounts.create": (input) => {
				const created = { mountId: "m1", ...input };
				mounts.push(created);
				return created;
			},
		});
		const args = {
			serviceType: "application",
			serviceId: "app1",
			mount: {
				type: "volume",
				volumeName: "sevivon-data",
				mountPath: "/app/data",
			},
		};
		expect(await run("dokploy_add_mount", args)).toMatchObject({
			mountId: "m1",
			mountPath: "/app/data",
		});
		expect(calls.find((c) => c.path === "mounts.create")?.input).toEqual({
			serviceType: "application",
			serviceId: "app1",
			type: "volume",
			volumeName: "sevivon-data",
			mountPath: "/app/data",
		});
		await expect(run("dokploy_add_mount", args)).rejects.toThrow(
			/already mounted on \/app\/data/,
		);
		await expect(
			run("dokploy_add_mount", {
				...args,
				mount: { ...args.mount, mountPath: "app/data" },
			}),
		).rejects.toThrow(/absolute path/);
	});

	it("sets a compose stack's GitHub source with the connection found", async () => {
		const { run, calls } = tools({
			"github.githubProviders": () => [{ githubId: "gh1" }],
			"compose.update": () => ({}),
		});
		await run("dokploy_set_compose_source", {
			composeId: "c1",
			source: {
				type: "github",
				owner: "im-sacha-cohen",
				repository: "sevivon-show",
				branch: "main",
			},
		});
		expect(calls.find((c) => c.path === "compose.update")?.input).toMatchObject(
			{
				composeId: "c1",
				sourceType: "github",
				githubId: "gh1",
				owner: "im-sacha-cohen",
				repository: "sevivon-show",
				branch: "main",
				composePath: "./docker-compose.yml",
			},
		);
	});
});
