// End-to-end test of the MCP tools that point a service at its code and give
// it storage, against the LOCAL dev instance: Git connections, GitHub source
// without a connection ID, a named volume added before deploying, checked on
// the Swarm service, a second mount on the same path refused, and removal
// behind the human confirmation, then the service deleted through MCP.
// Usage (in the devbox, which has the Docker CLI), with the MCP URL the
// server is configured with:
//   DOKPLOY_MCP_URL=http://127.0.0.1:3000/mcp node dev/mcp/source-e2e.mjs
import { execFileSync } from "node:child_process";
import { baseUrl, call, login } from "../demo-apps/api-client.mjs";
import {
	authorize,
	check,
	mcp,
	registerClient,
	summarize,
	toolCall,
} from "./mcp-client.mjs";

const SCOPES = ["mcp:read", "mcp:deploy", "mcp:config", "mcp:manage"];
const ELICIT = { capabilities: { elicitation: {} } };
const stamp = Date.now().toString(36);
const result = (res) => res.json?.result ?? {};
const data = (res) => result(res).structuredContent ?? {};
const text = (res) => result(res).content?.[0]?.text ?? res.text;
const isError = (res) => result(res).isError === true;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await login();
const settings = await call("/api/mcp.getSettings", undefined, "GET");
const cleanup = [];

try {
	await call("/api/mcp.updateSettings", {
		enabled: true,
		allowedScopes: [...new Set([...settings.allowedScopes, ...SCOPES])],
	});
	const client = await registerClient("Dokploy source E2E", SCOPES);
	cleanup.push(() =>
		call("/api/mcp.revokeGrant", { clientId: client.client_id }),
	);
	const token = (
		await authorize(client.client_id, SCOPES, settings.organizationId)
	).access_token;
	const tool = async (name, args = {}, extra = {}, options = {}) => {
		for (;;) {
			const res = await toolCall(token, name, args, extra, options);
			const retry = /Rate limit reached for changes; retry in (\d+)s/.exec(
				text(res),
			);
			if (!retry) return res;
			await wait((Number(retry[1]) + 1) * 1000);
		}
	};

	const names = (result(await mcp(token, "tools/list")).tools ?? []).map(
		(t) => t.name,
	);
	const added = [
		"dokploy_list_git_providers",
		"dokploy_list_git_repositories",
		"dokploy_set_compose_source",
		"dokploy_list_mounts",
		"dokploy_add_mount",
		"dokploy_remove_mount",
	];
	check(
		"the new tools are listed",
		added.every((n) => names.includes(n)),
		added.filter((n) => !names.includes(n)).join(", "),
	);

	const providers = await tool("dokploy_list_git_providers");
	check(
		"dokploy_list_git_providers answers, without tokens",
		Array.isArray(data(providers).providers) &&
			!/token|secret|privateKey/i.test(JSON.stringify(data(providers))),
		text(providers),
	);
	const githubCount = data(providers).providers.filter(
		(p) => p.githubId,
	).length;

	const project = data(
		await tool("dokploy_create_project", { name: `MCP source E2E ${stamp}` }),
	);
	cleanup.push(() =>
		call("/api/project.remove", { projectId: project.projectId }),
	);
	const app = data(
		await tool("dokploy_create_service", {
			serviceType: "application",
			environmentId: project.environmentId,
			name: "sevivon",
		}),
	);
	const appRef = { serviceType: "application", serviceId: app.serviceId };

	if (githubCount === 0) {
		const github = await tool("dokploy_set_application_source", {
			applicationId: app.serviceId,
			source: {
				type: "github",
				owner: "im-sacha-cohen",
				repository: "sevivon-show",
				branch: "main",
			},
		});
		check(
			"GitHub source without a connection says how to set one up",
			isError(github) && /No GitHub connection/.test(text(github)),
			text(github),
		);
	}

	await tool("dokploy_set_application_source", {
		applicationId: app.serviceId,
		source: { type: "docker", image: "traefik/whoami:v1.10" },
	});

	const mount = await tool("dokploy_add_mount", {
		...appRef,
		mount: {
			type: "volume",
			volumeName: `sevivon-data-${stamp}`,
			mountPath: "/app/data",
		},
	});
	check("dokploy_add_mount (named volume)", !!data(mount).mountId, text(mount));
	const twice = await tool("dokploy_add_mount", {
		...appRef,
		mount: { type: "volume", volumeName: "other", mountPath: "/app/data" },
	});
	check(
		"a second mount on the same path is refused",
		isError(twice) && /already mounted/.test(text(twice)),
		text(twice),
	);
	const listed = data(await tool("dokploy_list_mounts", appRef)).mounts ?? [];
	check(
		"dokploy_list_mounts shows it",
		listed.length === 1 && listed[0].mountPath === "/app/data",
		JSON.stringify(listed),
	);

	await tool("dokploy_deploy_service", appRef);
	let status = "";
	for (let i = 0; i < 40 && status !== "done" && status !== "error"; i++) {
		await wait(3000);
		status = data(await tool("dokploy_get_service", appRef)).applicationStatus;
	}
	check("the deployment finishes", status === "done", status);
	const appName = data(await tool("dokploy_get_service", appRef)).appName;
	const mounts = JSON.parse(
		execFileSync("docker", [
			"service",
			"inspect",
			appName,
			"--format",
			"{{json .Spec.TaskTemplate.ContainerSpec.Mounts}}",
		])
			.toString()
			.trim() || "[]",
	);
	check(
		"the Swarm service mounts the volume on /app/data",
		mounts.some(
			(m) =>
				m.Type === "volume" &&
				m.Target === "/app/data" &&
				m.Source === `sevivon-data-${stamp}`,
		),
		JSON.stringify(mounts),
	);

	const removal = await tool(
		"dokploy_remove_mount",
		{ mountId: data(mount).mountId },
		{},
		ELICIT,
	);
	const pending = result(removal);
	check(
		"dokploy_remove_mount asks for confirmation first",
		pending.resultType === "input_required" &&
			/volume sevivon-data/.test(JSON.stringify(pending)),
		JSON.stringify(pending).slice(0, 300),
	);
	const removed = await tool(
		"dokploy_remove_mount",
		{ mountId: data(mount).mountId },
		{
			inputResponses: {
				confirm: { action: "accept", content: { confirm: true } },
			},
			requestState: pending.requestState,
		},
		ELICIT,
	);
	check(
		"removed once confirmed",
		data(removed).removed === data(mount).mountId,
		text(removed),
	);
	const after = data(await tool("dokploy_list_mounts", appRef)).mounts ?? [];
	check("no mount left", after.length === 0, JSON.stringify(after));

	// Deleting the service goes through domainDns.deleteService (no DNS
	// provider here: nothing to clean up, the service still goes).
	const askDelete = await tool("dokploy_delete_service", appRef, {}, ELICIT);
	const deletePending = result(askDelete);
	check(
		"dokploy_delete_service asks for confirmation",
		deletePending.resultType === "input_required",
		JSON.stringify(deletePending).slice(0, 200),
	);
	const deleted = await tool(
		"dokploy_delete_service",
		appRef,
		{
			inputResponses: {
				confirm: { action: "accept", content: { confirm: true } },
			},
			requestState: deletePending.requestState,
		},
		ELICIT,
	);
	check(
		"the service is deleted, with no DNS record to clean up",
		data(deleted).deleted === app.serviceId &&
			Array.isArray(data(deleted).dnsRecords) &&
			data(deleted).dnsRecords.length === 0,
		text(deleted),
	);
	const gone = await tool("dokploy_get_service", appRef);
	check("it is gone", isError(gone), text(gone).slice(0, 120));
} finally {
	for (const fn of cleanup) await fn().catch(() => {});
	await call("/api/mcp.updateSettings", {
		enabled: settings.enabled,
		allowedScopes: settings.allowedScopes,
	});
	console.log(`(MCP settings restored; ${baseUrl})`);
}

summarize();
