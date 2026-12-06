// Tools to point a service at its code and give it storage: the Git
// connections and repositories the user can use, the source of a compose
// stack, and volume, bind and file mounts. Same tRPC procedures (and
// permission checks) as the web UI.
import { z } from "zod";
import type { McpApiPath } from "./api-paths";
import type { McpPrincipal } from "./token";
import {
	ID,
	json,
	type McpActionDeps,
	type RegisterTool,
	ToolError,
} from "./tool-kit";

type Row = Record<string, unknown>;
type Api = <T = Row>(path: McpApiPath, input?: unknown) => Promise<T>;

const REPOSITORIES_LIMIT = 100;

const MOUNT_SERVICE_TYPES = [
	"application",
	"compose",
	"postgres",
	"mysql",
	"mariadb",
	"mongo",
	"redis",
] as const;

interface GithubRepository {
	name: string;
	full_name?: string;
	owner?: { login?: string };
	private?: boolean;
	default_branch?: string;
	updated_at?: string | null;
}

const githubConnections = async (api: Api) =>
	(await api<Row[]>("github.githubProviders")).map((p) => ({
		githubId: p.githubId as string,
		name: ((p.gitProvider as Row | undefined)?.name as string) ?? null,
		url: (p.githubUrl as string) ?? null,
	}));

const ownerOf = (repo: GithubRepository) =>
	repo.owner?.login ?? repo.full_name?.split("/")[0] ?? "";

const sameRepo = (repo: GithubRepository, owner: string, name: string) =>
	ownerOf(repo).toLowerCase() === owner.toLowerCase() &&
	repo.name.toLowerCase() === name.toLowerCase();

/**
 * The GitHub connection to use for owner/repository: the one given, else the
 * only connection, else the one whose installation can see the repository.
 */
export const resolveGithubConnection = async (
	api: Api,
	owner: string,
	repository: string,
	githubId?: string,
) => {
	if (githubId) return githubId;
	const connections = await githubConnections(api);
	if (connections.length === 0) {
		throw new ToolError(
			"No GitHub connection is set up in Dokploy (Settings › Git). Connect GitHub there first, or use a Git URL source.",
		);
	}
	if (connections.length === 1) return connections[0]?.githubId as string;
	const matches: string[] = [];
	for (const connection of connections) {
		const repos = await api<GithubRepository[]>(
			"github.getGithubRepositories",
			{ githubId: connection.githubId },
		).catch(() => []);
		if (repos.some((r) => sameRepo(r, owner, repository))) {
			matches.push(connection.githubId);
		}
	}
	if (matches.length === 1) return matches[0] as string;
	throw new ToolError(
		matches.length === 0
			? `None of the GitHub connections can see ${owner}/${repository}. Give the GitHub App access to it, or pass githubId (see dokploy_list_git_providers).`
			: `Several GitHub connections can see ${owner}/${repository}: pass githubId (see dokploy_list_git_providers).`,
	);
};

export const registerSourceTools = ({
	tool,
	principal,
	deps,
}: {
	tool: RegisterTool;
	principal: McpPrincipal;
	deps: McpActionDeps;
}) => {
	const api: Api = <T = Row>(path: McpApiPath, input?: unknown) =>
		deps.callApi(principal, path, input) as Promise<T>;

	tool(
		"dokploy_list_git_providers",
		"mcp:read",
		{
			title: "List Git connections",
			description:
				"Git connections set up in Dokploy (GitHub, GitLab, Gitea, Bitbucket) that you can use, with the ID a source needs. No tokens are returned.",
			input: z.object({}),
		},
		async () => {
			const providers = await api<Row[]>("gitProvider.getAll");
			return json({
				providers: providers.map((p) => {
					const github = p.github as Row | null;
					const gitlab = p.gitlab as Row | null;
					const gitea = p.gitea as Row | null;
					const bitbucket = p.bitbucket as Row | null;
					return {
						name: p.name ?? null,
						type: p.providerType ?? null,
						githubId: github?.githubId ?? undefined,
						gitlabId: gitlab?.gitlabId ?? undefined,
						giteaId: gitea?.giteaId ?? undefined,
						bitbucketId: bitbucket?.bitbucketId ?? undefined,
						configured:
							(github ?? gitlab ?? gitea)?.isConfigured ??
							(bitbucket ? !bitbucket.isDeprecated : null),
					};
				}),
				note: "dokploy_set_application_source and dokploy_set_compose_source accept a GitHub repository; with one GitHub connection, githubId can be left out.",
			});
		},
	);

	tool(
		"dokploy_list_git_repositories",
		"mcp:read",
		{
			title: "List GitHub repositories",
			description:
				"Repositories a GitHub connection can deploy, filtered by name; with repository set, the branches of that repository.",
			input: z.object({
				githubId: ID.optional(),
				query: z.string().max(200).optional(),
				repository: z
					.string()
					.regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Expected owner/name")
					.optional(),
			}),
		},
		async ({ githubId, query, repository }) => {
			if (repository) {
				const [owner = "", name = ""] = repository.split("/");
				const id = await resolveGithubConnection(api, owner, name, githubId);
				const branches = await api<{ name: string }[]>(
					"github.getGithubBranches",
					{ githubId: id, owner, repo: name },
				);
				return json({
					githubId: id,
					repository,
					branches: branches.map((b) => b.name),
				});
			}
			const connections = await githubConnections(api);
			const ids = githubId ? [githubId] : connections.map((c) => c.githubId);
			if (ids.length === 0) {
				throw new ToolError(
					"No GitHub connection is set up in Dokploy (Settings › Git).",
				);
			}
			const needle = query?.toLowerCase() ?? "";
			const repositories: Row[] = [];
			for (const id of ids) {
				const repos = await api<GithubRepository[]>(
					"github.getGithubRepositories",
					{ githubId: id },
				);
				for (const repo of repos) {
					const fullName = `${ownerOf(repo)}/${repo.name}`;
					if (needle && !fullName.toLowerCase().includes(needle)) continue;
					repositories.push({
						githubId: id,
						repository: fullName,
						private: repo.private ?? null,
						defaultBranch: repo.default_branch ?? null,
						updatedAt: repo.updated_at ?? null,
					});
				}
			}
			return json({
				repositories: repositories.slice(0, REPOSITORIES_LIMIT),
				truncated: repositories.length > REPOSITORIES_LIMIT,
			});
		},
	);

	tool(
		"dokploy_set_compose_source",
		"mcp:config",
		{
			title: "Set compose source",
			description:
				"Sets where a compose stack's files come from: a GitHub repository connected to Dokploy, or a Git URL. For a compose file edited in Dokploy, use dokploy_update_compose_file.",
			input: z.object({
				composeId: ID,
				source: z.discriminatedUnion("type", [
					z.object({
						type: z.literal("github"),
						githubId: ID.optional(),
						owner: z.string().min(1).max(200),
						repository: z.string().min(1).max(200),
						branch: z.string().min(1).max(200),
						composePath: z.string().max(500).default("./docker-compose.yml"),
						triggerType: z.enum(["push", "tag"]).default("push"),
						watchPaths: z.array(z.string().max(500)).max(50).default([]),
						enableSubmodules: z.boolean().default(false),
					}),
					z.object({
						type: z.literal("git"),
						url: z.string().min(1).max(500),
						branch: z.string().min(1).max(200),
						composePath: z.string().max(500).default("./docker-compose.yml"),
						sshKeyId: ID.optional(),
						watchPaths: z.array(z.string().max(500)).max(50).default([]),
						enableSubmodules: z.boolean().default(false),
					}),
				]),
			}),
			mutation: true,
		},
		async ({ composeId, source }) => {
			if (source.type === "github") {
				const githubId = await resolveGithubConnection(
					api,
					source.owner,
					source.repository,
					source.githubId,
				);
				await api("compose.update", {
					composeId,
					sourceType: "github",
					githubId,
					owner: source.owner,
					repository: source.repository,
					branch: source.branch,
					composePath: source.composePath,
					triggerType: source.triggerType,
					watchPaths: source.watchPaths,
					enableSubmodules: source.enableSubmodules,
				});
				return json({
					saved: true,
					sourceType: "github",
					githubId,
					note: "Deploy the stack to build from the new source.",
				});
			}
			await api("compose.update", {
				composeId,
				sourceType: "git",
				customGitUrl: source.url,
				customGitBranch: source.branch,
				customGitSSHKeyId: source.sshKeyId ?? null,
				composePath: source.composePath,
				watchPaths: source.watchPaths,
				enableSubmodules: source.enableSubmodules,
			});
			return json({
				saved: true,
				sourceType: "git",
				note: "Deploy the stack to build from the new source.",
			});
		},
	);

	const mountInput = {
		serviceType: z.enum(MOUNT_SERVICE_TYPES),
		serviceId: ID,
	};

	tool(
		"dokploy_list_mounts",
		"mcp:read",
		{
			title: "List mounts",
			description:
				"Volumes, bind mounts and files mounted into a service, with where they are mounted. File contents are not returned.",
			input: z.object(mountInput),
		},
		async ({ serviceType, serviceId }) => {
			const mounts = await api<Row[]>("mounts.listByServiceId", {
				serviceType,
				serviceId,
			});
			return json({
				mounts: mounts.map((m) => ({
					mountId: m.mountId,
					type: m.type,
					volumeName: m.volumeName ?? undefined,
					hostPath: m.hostPath ?? undefined,
					filePath: m.filePath ?? undefined,
					mountPath: m.mountPath,
				})),
			});
		},
	);

	tool(
		"dokploy_add_mount",
		"mcp:config",
		{
			title: "Add mount",
			description:
				"Mounts storage into a service so its data survives redeploys: a named Docker volume (the usual choice), a folder of the server (bind, may need an administrator's permission), or a file whose content you give. Redeploy the service for it to take effect.",
			input: z.object({
				...mountInput,
				mount: z.discriminatedUnion("type", [
					z.object({
						type: z.literal("volume"),
						volumeName: z
							.string()
							.regex(
								/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/,
								"Letters, digits, _ . - only",
							),
						mountPath: z.string().min(1).max(500),
					}),
					z.object({
						type: z.literal("bind"),
						hostPath: z.string().min(1).max(500),
						mountPath: z.string().min(1).max(500),
					}),
					z.object({
						type: z.literal("file"),
						filePath: z.string().min(1).max(500),
						content: z.string().max(200_000),
						mountPath: z.string().min(1).max(500),
					}),
				]),
			}),
			mutation: true,
		},
		async ({ serviceType, serviceId, mount }) => {
			if (!mount.mountPath.startsWith("/")) {
				throw new ToolError(
					"mountPath must be an absolute path in the container.",
				);
			}
			const existing = await api<Row[]>("mounts.listByServiceId", {
				serviceType,
				serviceId,
			});
			const clash = existing.find((m) => m.mountPath === mount.mountPath);
			if (clash) {
				throw new ToolError(
					`Something is already mounted on ${mount.mountPath} (mount ${String(clash.mountId)}). Remove it first with dokploy_remove_mount.`,
				);
			}
			const created = await api<Row>("mounts.create", {
				serviceType,
				serviceId,
				...mount,
			});
			return json({
				mountId: created.mountId,
				type: mount.type,
				mountPath: mount.mountPath,
				note: "Redeploy the service for the mount to take effect.",
			});
		},
	);

	tool(
		"dokploy_remove_mount",
		"mcp:config",
		{
			title: "Remove mount",
			description:
				"Unmounts storage from a service. A named volume's data stays on the server; the service no longer sees it after its next deploy. Asks the user to confirm.",
			input: z.object({ mountId: ID }),
			mutation: true,
			destructive: true,
			confirm: async ({ mountId }) => {
				const mount = await api<Row>("mounts.one", { mountId });
				const what =
					mount.type === "volume"
						? `the volume ${String(mount.volumeName)}`
						: mount.type === "bind"
							? `the server folder ${String(mount.hostPath)}`
							: `the file ${String(mount.filePath)}`;
				return `Unmount ${what} from ${String(mount.mountPath)}? After the next deploy the service will no longer see that data${mount.type === "volume" ? " (the volume itself is kept)" : ""}.`;
			},
		},
		async ({ mountId }) => {
			await api("mounts.remove", { mountId });
			return json({
				removed: mountId,
				note: "Redeploy the service for the change to take effect.",
			});
		},
	);
};
