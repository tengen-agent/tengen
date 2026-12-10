import type { SshPromptRequestEvent } from "@/shared/ssh-prompt-ipc";
import { Button } from "@shared/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@tengen-agent/ui/dialog";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

/** 全局浮层接管 Git 和远程项目的 SSH 交互；新请求不能覆盖用户正在输入的口令。 */
export function SshPromptDialog(): JSX.Element | null {
	const [requests, setRequests] = useState<readonly SshPromptRequestEvent[]>([]);
	useEffect(() => {
		const offRequest = window.tengen.ssh.onPromptRequest((event) => {
			setRequests((current) => [...current, event]);
		});
		const offCancel = window.tengen.ssh.onPromptCancelled((id) => {
			setRequests((current) => current.filter((request) => request.id !== id));
		});
		return () => {
			offRequest();
			offCancel();
		};
	}, []);

	const request = requests[0];
	if (!request) return null;
	return (
		<SshPromptForm key={request.id} request={request} dismiss={() => {
			setRequests((current) => current.filter((entry) => entry.id !== request.id));
		}} />
	);
}

function SshPromptForm({ request, dismiss }: { request: SshPromptRequestEvent; dismiss: () => void }): JSX.Element {
	const { t } = useTranslation("settings");
	const [value, setValue] = useState("");
	const [remember, setRemember] = useState(false);
	const isConfirm = request.kind === "confirm";
	const operation = request.gitOperation ? t(`gitSsh.operations.${request.gitOperation}`) : undefined;
	const respond = (ok: boolean): void => {
		if (ok && !isConfirm && value.length === 0) return;
		window.tengen.ssh.respondToPrompt({
			id: request.id,
			ok,
			...(ok && !isConfirm ? { value } : {}),
			...(ok && request.rememberable && remember ? { remember: true } : {}),
		});
		dismiss();
	};
	return (
		<Dialog open onOpenChange={(open) => !open && respond(false)}>
			<DialogContent className="max-w-[480px]">
				<DialogHeader>
					<DialogTitle>{t(isConfirm ? "sshPromptConfirmTitle" : operation ? "gitSsh.title" : "sshPromptSecretTitle")}</DialogTitle>
					<DialogDescription>{operation
						? t("gitSsh.context", { host: request.hostLabel, operation })
						: t("sshPromptHost", { host: request.hostLabel })}</DialogDescription>
				</DialogHeader>
				{/* 主机名、密钥路径和指纹必须保留 OpenSSH 原文供用户核对。 */}
				<pre className="max-h-40 overflow-auto rounded-lg bg-muted px-3 py-2 text-[12px] whitespace-pre-wrap text-foreground">{request.prompt}</pre>
				{!isConfirm && (
					<form onSubmit={(event) => { event.preventDefault(); respond(true); }}>
						<label className="flex flex-col gap-1.5">
							<span className="text-[12px] font-medium text-foreground">
								{t(operation ? "gitSsh.passphrase" : request.kind === "verification-code" ? "sshPromptCodeLabel" : "sshPromptSecretLabel")}
							</span>
							<input type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)}
								// biome-ignore lint/a11y/noAutofocus: 对话框唯一的输入，弹出即可输入是这里的预期
								autoFocus className="h-8 w-full rounded-lg border border-border bg-input px-2.5 text-[13px] text-foreground outline-none focus-visible:border-ring"
							/>
						</label>
						{request.rememberable && (
							<label className="mt-2 flex items-center gap-2">
								<input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} className="size-3.5" />
								<span className="text-[12px] text-muted-foreground">{t(operation ? "gitSsh.remember" : "sshPromptRemember")}</span>
							</label>
						)}
						{operation && !request.rememberable && <p className="mt-2 text-[12px] text-muted-foreground">{t("gitSsh.oneTime")}</p>}
					</form>
				)}
				<DialogFooter>
					<Button variant="outline" onClick={() => respond(false)}>{t(isConfirm ? "sshPromptReject" : "cancel")}</Button>
					<Button variant="primary" disabled={!isConfirm && value.length === 0} onClick={() => respond(true)}>
						{t(isConfirm ? "sshPromptAccept" : "sshPromptSubmit")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
