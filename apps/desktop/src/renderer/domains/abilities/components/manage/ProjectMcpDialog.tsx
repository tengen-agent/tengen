import type { McpServerConfigData } from "@preload/api";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@shared/components/ui/dialog";
import { Button, INPUT_FILL_CLASS, Input } from "@tengen-agent/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteMcpServer } from "@/shared/mcp-server-kind";

type Transport = "stdio" | "http" | "sse";

export interface ProjectMcpDialogProps {
	readonly open: boolean;
	readonly projectLabel: string;
	readonly initialName?: string;
	readonly initialServer?: McpServerConfigData;
	readonly saving: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly onSubmit: (name: string, server: McpServerConfigData, previousName?: string) => Promise<void>;
}

function formatKeyValueMap(map: Record<string, string> | undefined): string {
	if (!map) return "";
	return Object.entries(map)
		.map(([key, value]) => `${key}=${value}`)
		.join("\n");
}

function parseKeyValueMap(raw: string): Record<string, string> | undefined {
	const result: Record<string, string> = {};
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const idx = trimmed.indexOf("=");
		if (idx <= 0) continue;
		const key = trimmed.slice(0, idx).trim();
		const value = trimmed.slice(idx + 1).trim();
		if (key) result[key] = value;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

export function ProjectMcpDialog({
	open,
	projectLabel,
	initialName,
	initialServer,
	saving,
	onOpenChange,
	onSubmit,
}: ProjectMcpDialogProps): JSX.Element {
	const { t } = useTranslation("abilities");
	const [name, setName] = useState("");
	const [transport, setTransport] = useState<Transport>("stdio");
	const [command, setCommand] = useState("");
	const [argsText, setArgsText] = useState("");
	const [envText, setEnvText] = useState("");
	const [url, setUrl] = useState("");
	const [headersText, setHeadersText] = useState("");
	const [formError, setFormError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		setFormError(null);
		setName(initialName ?? "");
		if (initialServer && isRemoteMcpServer(initialServer)) {
			setTransport(initialServer.type);
			setUrl(initialServer.url);
			setHeadersText(formatKeyValueMap(initialServer.headers));
			setCommand("");
			setArgsText("");
			setEnvText("");
		} else if (initialServer) {
			setTransport("stdio");
			setCommand(initialServer.command);
			setArgsText((initialServer.args ?? []).join(" "));
			setEnvText(formatKeyValueMap(initialServer.env));
			setUrl("");
			setHeadersText("");
		} else {
			setTransport("stdio");
			setCommand("");
			setArgsText("");
			setEnvText("");
			setUrl("");
			setHeadersText("");
		}
	}, [initialName, initialServer, open]);

	const handleSubmit = async (event: React.FormEvent): Promise<void> => {
		event.preventDefault();
		const trimmedName = name.trim();
		if (!trimmedName) {
			setFormError(t("manage.mcp.dialog.nameRequired"));
			return;
		}
		let server: McpServerConfigData;
		if (transport === "stdio") {
			const trimmedCommand = command.trim();
			if (!trimmedCommand) {
				setFormError(t("manage.mcp.dialog.commandRequired"));
				return;
			}
			const args = argsText
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			const env = parseKeyValueMap(envText);
			server = {
				...(initialServer && !isRemoteMcpServer(initialServer) ? initialServer : {}),
				type: "stdio",
				command: trimmedCommand,
				...(args.length > 0 ? { args } : { args: undefined }),
				...(env ? { env } : { env: undefined }),
			};
		} else {
			const trimmedUrl = url.trim();
			if (!trimmedUrl) {
				setFormError(t("manage.mcp.dialog.urlRequired"));
				return;
			}
			const headers = parseKeyValueMap(headersText);
			server =
				transport === "sse"
					? {
							type: "sse",
							url: trimmedUrl,
							...(headers ? { headers } : {}),
							...(initialServer?.disabled ? { disabled: true } : {}),
						}
					: {
							type: "http",
							url: trimmedUrl,
							...(headers ? { headers } : {}),
							...(initialServer?.disabled ? { disabled: true } : {}),
						};
		}
		try {
			await onSubmit(trimmedName, server, initialName);
			onOpenChange(false);
		} catch (err: unknown) {
			setFormError(err instanceof Error ? err.message : String(err));
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>
						{initialName ? t("manage.mcp.dialog.editTitle") : t("manage.mcp.dialog.addTitle")}
					</DialogTitle>
					<DialogDescription>{t("manage.mcp.dialog.description", { project: projectLabel })}</DialogDescription>
				</DialogHeader>
				<form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-3.5">
					<div className="flex flex-col gap-1.5">
						<label htmlFor="project-mcp-name" className="text-[12px] font-medium text-foreground">
							{t("manage.mcp.dialog.nameLabel")}
						</label>
						<Input
							id="project-mcp-name"
							value={name}
							onChange={(event) => setName(event.target.value)}
							placeholder="my-project-mcp"
							className={INPUT_FILL_CLASS}
						/>
					</div>

					<div className="flex flex-col gap-1.5">
						<span className="text-[12px] font-medium text-foreground">{t("manage.mcp.dialog.transportLabel")}</span>
						<div className="flex items-center gap-1.5">
							{(["stdio", "http", "sse"] as const).map((kind) => (
								<Button
									key={kind}
									type="button"
									size="sm"
									variant={transport === kind ? "secondary" : "outline"}
									onClick={() => setTransport(kind)}
									className="h-7 px-3 text-[12px] uppercase"
								>
									{kind}
								</Button>
							))}
						</div>
					</div>

					{transport === "stdio" ? (
						<>
							<div className="flex flex-col gap-1.5">
								<label htmlFor="project-mcp-command" className="text-[12px] font-medium text-foreground">
									{t("manage.mcp.dialog.commandLabel")}
								</label>
								<Input
									id="project-mcp-command"
									value={command}
									onChange={(event) => setCommand(event.target.value)}
									placeholder="npx"
									className={INPUT_FILL_CLASS}
								/>
							</div>
							<div className="flex flex-col gap-1.5">
								<label htmlFor="project-mcp-args" className="text-[12px] font-medium text-foreground">
									{t("manage.mcp.dialog.argsLabel")}
								</label>
								<Input
									id="project-mcp-args"
									value={argsText}
									onChange={(event) => setArgsText(event.target.value)}
									placeholder="-y @modelcontextprotocol/server-filesystem ."
									className={INPUT_FILL_CLASS}
								/>
							</div>
							<div className="flex flex-col gap-1.5">
								<label htmlFor="project-mcp-env" className="text-[12px] font-medium text-foreground">
									{t("manage.mcp.dialog.envLabel")}
								</label>
								<textarea
									id="project-mcp-env"
									rows={3}
									value={envText}
									onChange={(event) => setEnvText(event.target.value)}
									placeholder="API_TOKEN=${MY_API_TOKEN}"
									className="w-full rounded-lg border border-border/60 bg-input px-3 py-2 font-mono text-[12px] text-foreground outline-none focus:border-primary/50"
								/>
							</div>
						</>
					) : (
						<>
							<div className="flex flex-col gap-1.5">
								<label htmlFor="project-mcp-url" className="text-[12px] font-medium text-foreground">
									{t("manage.mcp.dialog.urlLabel")}
								</label>
								<Input
									id="project-mcp-url"
									value={url}
									onChange={(event) => setUrl(event.target.value)}
									placeholder="https://example.com/mcp"
									className={INPUT_FILL_CLASS}
								/>
							</div>
							<div className="flex flex-col gap-1.5">
								<label htmlFor="project-mcp-headers" className="text-[12px] font-medium text-foreground">
									{t("manage.mcp.dialog.headersLabel")}
								</label>
								<textarea
									id="project-mcp-headers"
									rows={3}
									value={headersText}
									onChange={(event) => setHeadersText(event.target.value)}
									placeholder="Authorization=Bearer ${TOKEN}"
									className="w-full rounded-lg border border-border/60 bg-input px-3 py-2 font-mono text-[12px] text-foreground outline-none focus:border-primary/50"
								/>
							</div>
						</>
					)}

					{formError && <p className="text-[12px] text-destructive">{formError}</p>}

					<DialogFooter>
						<Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
							{t("actions.cancel")}
						</Button>
						<Button type="submit" size="sm" disabled={saving}>
							{t("manage.mcp.dialog.save")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
