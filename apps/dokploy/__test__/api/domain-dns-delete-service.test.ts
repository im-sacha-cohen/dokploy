import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => [] as string[]);
const state = vi.hoisted(() => ({
	canDeleteDns: true,
	domains: [] as { domainId: string; host: string }[],
	tracked: new Map<string, Record<string, unknown>>(),
	info: new Map<string, Record<string, unknown>>(),
}));
const noop = vi.fn();

vi.mock("@dokploy/server", () => ({
	findApplicationById: vi.fn(async () => ({
		name: "sevivon",
		serverId: null,
		environment: { name: "production", project: { organizationId: "org-1" } },
	})),
	findComposeById: noop,
	findDnsProvidersByOrganizationId: noop,
	findDomainById: noop,
	findDomainsByApplicationId: vi.fn(async () => state.domains),
	findDomainsByComposeId: vi.fn(async () => state.domains),
	findServerById: noop,
	getAccessibleServerIds: noop,
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkServicePermissionAndAccess: vi.fn(async () => undefined),
	hasPermission: vi.fn(async () => true),
	checkPermission: vi.fn(
		async (_ctx, permissions: Record<string, string[]>) => {
			if (permissions.dnsProvider?.includes("delete") && !state.canDeleteDns) {
				throw new TRPCError({ code: "FORBIDDEN", message: "No DNS delete" });
			}
		},
	),
}));

vi.mock("@dokploy/server/smart-deploy/dns/domain-dns", () => ({
	deleteRecordQuietly: vi.fn(
		async (_org, _provider, _zone, recordId: string) => {
			log.push(`delete record ${recordId}`);
		},
	),
	removeTunnelRouteQuietly: vi.fn(async (_org, _provider, name: string) => {
		log.push(`remove route ${name}`);
	}),
	describeTrackedRecord: vi.fn(async (_org, tracked: { recordId: string }) =>
		state.info.get(tracked.recordId),
	),
	findTrackedRecord: vi.fn(
		async (domainId: string) => state.tracked.get(domainId) ?? null,
	),
	getServiceServerIps: vi.fn(async () => ["203.0.113.7"]),
	trackedTunnel: (t: Record<string, string | null>) =>
		t.tunnelId
			? {
					tunnelAccountId: t.tunnelAccountId,
					tunnelId: t.tunnelId,
					tunnelService: t.tunnelService,
				}
			: null,
	describeTunnelForProvider: noop,
	ensureDomainRecord: noop,
	findTrackedDomainIds: noop,
	suggestDomainRecord: noop,
	trackDomainRecord: noop,
}));

vi.mock("@dokploy/server/smart-deploy/dns/names", () => ({ baseLabel: noop }));
vi.mock("@dokploy/server/smart-deploy/tunnel/detect", () => ({
	detectTunnel: noop,
}));

vi.mock("@/server/api/routers/application", () => ({
	applicationRouter: {
		createCaller: () => ({
			delete: vi.fn(async ({ applicationId }: { applicationId: string }) => {
				log.push(`delete service ${applicationId}`);
			}),
		}),
	},
}));
vi.mock("@/server/api/routers/compose", () => ({
	composeRouter: { createCaller: () => ({ delete: noop }) },
}));
vi.mock("@/server/api/routers/domain", () => ({
	domainRouter: { createCaller: () => ({ create: noop, delete: noop }) },
}));
vi.mock("@dokploy/server/lib/auth", () => ({ validateRequest: vi.fn() }));
vi.mock("@/server/api/root", () => ({ appRouter: {} }));

const { domainDnsRouter } = await import("@/server/api/routers/domain-dns");

const caller = domainDnsRouter.createCaller({
	session: { activeOrganizationId: "org-1", userId: "user-1" },
	user: { id: "user-1", email: "user@example.com", role: "owner" },
} as Parameters<typeof domainDnsRouter.createCaller>[0]);

const track = (
	domainId: string,
	host: string,
	recordId: string,
	tunnel: boolean,
	deletable: boolean,
) => {
	state.domains.push({ domainId, host });
	state.tracked.set(domainId, {
		domainId,
		dnsProviderId: "cf",
		zoneId: "zone",
		recordId,
		name: host,
		tunnelAccountId: tunnel ? "acc" : null,
		tunnelId: tunnel ? "tun" : null,
		tunnelService: tunnel ? "http://localhost:80" : null,
	});
	state.info.set(recordId, {
		name: host,
		providerName: "Cloudflare",
		viaTunnel: tunnel,
		exists: true,
		deletable,
		reason: deletable
			? null
			: "The record was changed since Dokploy created it",
	});
};

describe("domainDns.deleteService", () => {
	beforeEach(() => {
		log.length = 0;
		state.canDeleteDns = true;
		state.domains = [];
		state.tracked.clear();
		state.info.clear();
	});

	it("deletes the service, then its tunnel route and the records still pointing here", async () => {
		track("d1", "sevivon.example.com", "r1", true, true);
		track("d2", "old.example.com", "r2", false, false);
		const result = await caller.deleteService({
			serviceType: "application",
			serviceId: "app-1",
			deleteRecords: true,
		});
		expect(log).toEqual([
			"delete service app-1",
			"delete record r1",
			"remove route sevivon.example.com",
		]);
		expect(result.records).toEqual([
			{
				name: "sevivon.example.com",
				viaTunnel: true,
				removed: true,
				reason: null,
			},
			{
				name: "old.example.com",
				viaTunnel: false,
				removed: false,
				reason: "The record was changed since Dokploy created it",
			},
		]);
	});

	it("leaves the records alone when not asked to delete them", async () => {
		track("d1", "sevivon.example.com", "r1", true, true);
		const result = await caller.deleteService({
			serviceType: "application",
			serviceId: "app-1",
			deleteRecords: false,
		});
		expect(log).toEqual(["delete service app-1"]);
		expect(result.records).toEqual([]);
	});

	it("refuses before deleting anything without the right to delete DNS records", async () => {
		track("d1", "sevivon.example.com", "r1", false, true);
		state.canDeleteDns = false;
		await expect(
			caller.deleteService({
				serviceType: "application",
				serviceId: "app-1",
				deleteRecords: true,
			}),
		).rejects.toThrow("No DNS delete");
		expect(log).toEqual([]);
	});
});
