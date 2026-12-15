import { Checkbox } from "@/components/ui/checkbox";
import { api } from "@/utils/api";

/**
 * In a delete dialog: the DNS records and tunnel routes Dokploy created for
 * the service's domains, and whether to delete them with it. Nothing when
 * there are none.
 */
export const ServiceRecordsChoice = ({
	serviceType,
	serviceId,
	checked,
	onCheckedChange,
}: {
	serviceType: "application" | "compose";
	serviceId: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
}) => {
	const { data: records = [] } = api.domainDns.serviceRecords.useQuery(
		{ serviceType, serviceId },
		{ enabled: !!serviceId },
	);
	if (records.length === 0) return null;
	const deletable = records.some((r) => r.deletable);
	return (
		<div className="flex flex-col gap-2 rounded-md border p-3">
			<div className="flex items-center space-x-2">
				<Checkbox
					id={`delete-records-${serviceId}`}
					checked={checked && deletable}
					disabled={!deletable}
					onCheckedChange={(value) => onCheckedChange(value === true)}
				/>
				<label
					htmlFor={`delete-records-${serviceId}`}
					className="text-sm font-medium"
				>
					Also delete the DNS records and tunnel routes Dokploy created for its
					domains
				</label>
			</div>
			<ul className="ml-6 flex flex-col gap-1 text-sm text-muted-foreground">
				{records.map((record) => (
					<li key={record.domainId}>
						<span className="font-mono">{record.name}</span>{" "}
						{record.viaTunnel
							? "(DNS record and Cloudflare Tunnel route)"
							: "(DNS record)"}
						{!record.deletable &&
							` — kept: ${record.reason ?? "you cannot delete DNS records"}`}
					</li>
				))}
			</ul>
		</div>
	);
};
