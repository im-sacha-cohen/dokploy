import type { McpApiPath } from "@dokploy/server/mcp/api-paths";
import { registerPlatformTools } from "@dokploy/server/mcp/platform-tools";
import type { McpPrincipal } from "@dokploy/server/mcp/token";
import type { McpActionDeps, RegisterTool } from "@dokploy/server/mcp/tool-kit";
import type { Redactor } from "@dokploy/server/smart-deploy/diagnostics/redact";
import { describe, expect, it } from "vitest";

type Row = Record<string, unknown>;
type Config = {
	input: { parse: (v: unknown) => Row };
	confirm?: (args: Row) => Promise<string> | string;
};

/** Platform tools over a fake Dokploy API that answers per path and records calls. */
const platform = (
	answers: Partial<Record<McpApiPath, (input: Row) => unknown>>,
) => {
	const calls: { path: McpApiPath; input: Row }[] = [];
	const tools = new Map<
		string,
		{ config: Config; handler: (a: Row) => Promise<unknown> }
	>();
	const tool = ((name, _scope, config, handler) => {
		tools.set(name, {
			config: config as unknown as Config,
			handler: handler as never,
		});
	}) as RegisterTool;
	registerPlatformTools({
		tool,
		principal: {} as McpPrincipal,
		deps: {
			callApi: async (_p, path, input) => {
				calls.push({ path, input: (input ?? {}) as Row });
				const answer = answers[path];
				if (!answer) throw new Error(`unexpected call ${path}`);
				return answer((input ?? {}) as Row);
			},
		} as McpActionDeps,
		redact: ((text: string) => text) as unknown as Redactor,
	});
	const get = (name: string) =>
		tools.get(name) as NonNullable<ReturnType<typeof tools.get>>;
	return {
		calls,
		confirm: async (name: string, args: Row) =>
			get(name).config.confirm?.(get(name).config.input.parse(args)),
		run: async (name: string, args: Row) => {
			const t = get(name);
			const result = (await t.handler(t.config.input.parse(args))) as {
				structuredContent?: Row;
			};
			return result.structuredContent as Row;
		},
	};
};

const app = { name: "sevivon", appName: "sevivon-x1" };

describe("MCP: deleting a service with its DNS records", () => {
	const records = [
		{
			domainId: "d1",
			name: "sevivon.example.com",
			viaTunnel: true,
			deletable: true,
			reason: null,
		},
		{
			domainId: "d2",
			name: "old.example.com",
			viaTunnel: false,
			deletable: false,
			reason: "changed",
		},
	];

	it("names the records it will delete when asking to confirm", async () => {
		const { confirm } = platform({
			"application.one": () => app,
			"domainDns.serviceRecords": () => records,
		});
		const message = await confirm("dokploy_delete_service", {
			serviceType: "application",
			serviceId: "app-1",
		});
		expect(message).toContain(
			"sevivon.example.com (and tunnel route) will be deleted too",
		);
		expect(message).not.toContain("old.example.com");
	});

	it("deletes through domainDns.deleteService, records included by default", async () => {
		const { run, calls } = platform({
			"domainDns.deleteService": () => ({
				deleted: true,
				records: [{ name: "sevivon.example.com", removed: true }],
			}),
		});
		const result = await run("dokploy_delete_service", {
			serviceType: "application",
			serviceId: "app-1",
		});
		expect(calls).toEqual([
			{
				path: "domainDns.deleteService",
				input: {
					serviceType: "application",
					serviceId: "app-1",
					deleteRecords: true,
					deleteVolumes: false,
				},
			},
		]);
		expect(result.dnsRecords).toEqual([
			{ name: "sevivon.example.com", removed: true },
		]);
	});

	it("keeps them when asked, and deletes a database the usual way", async () => {
		const { run, calls } = platform({
			"domainDns.deleteService": () => ({ records: [] }),
			"postgres.remove": () => ({}),
		});
		await run("dokploy_delete_service", {
			serviceType: "compose",
			serviceId: "c1",
			deleteDnsRecords: false,
		});
		await run("dokploy_delete_service", {
			serviceType: "postgres",
			serviceId: "pg1",
		});
		expect(calls.map((c) => [c.path, c.input.deleteRecords])).toEqual([
			["domainDns.deleteService", false],
			["postgres.remove", undefined],
		]);
	});
});

describe("MCP: a domain through the Cloudflare Tunnel", () => {
	const dns = {
		dnsProviderId: "cf",
		zoneId: "zone",
		name: "sevivon",
		target: "tunnel",
	};
	const args = {
		serviceType: "application",
		serviceId: "app-1",
		port: 3000,
		dns,
	};

	it("creates the tunnel route, without an IP", async () => {
		const { run, calls } = platform({
			"domainDns.context": () => ({
				serverIps: ["203.0.113.7"],
				tunnel: { status: "found", tunnelId: "t1" },
			}),
			"domainDns.createDomain": () => ({
				domain: { domainId: "dom1" },
				record: { name: "sevivon.example.com", created: true, viaTunnel: true },
			}),
		});
		const result = await run("dokploy_create_domain", args);
		const create = calls.find(
			(c) => c.path === "domainDns.createDomain",
		)?.input;
		expect(create).toMatchObject({
			target: "tunnel",
			name: "sevivon",
			applicationId: "app-1",
		});
		expect(create).not.toHaveProperty("ip");
		expect(result).toMatchObject({
			domainId: "dom1",
			host: "sevivon.example.com",
		});
		expect(String(result.dnsRecord)).toContain("Cloudflare Tunnel route");
	});

	it("says so when the server runs no tunnel Dokploy can manage", async () => {
		const { run, calls } = platform({
			"domainDns.context": () => ({
				serverIps: ["203.0.113.7"],
				tunnel: { status: "missing" },
			}),
		});
		await expect(run("dokploy_create_domain", args)).rejects.toThrow(
			/No Cloudflare Tunnel/,
		);
		expect(calls.map((c) => c.path)).toEqual(["domainDns.context"]);
	});
});
