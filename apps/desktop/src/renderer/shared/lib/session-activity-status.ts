/**
 * 会话的「活动状态」：侧栏会话行、命令面板与其入口角标共用同一套判定，
 * 避免同一个会话在不同入口显示不同状态。
 *
 * - `waiting`：卡在等用户处理（提问 / 审批 / 询问 / 授权）；
 * - `running`：agent 还在跑；
 * - `unread`：一轮已结束（完成或失败），用户还没打开看。
 */
export type SessionActivityStatus = "running" | "waiting" | "unread";

export interface SessionActivity {
	readonly runningPaths: ReadonlySet<string>;
	/** sessionPath → 剩余待处理请求数。 */
	readonly waitingPaths: ReadonlyMap<string, number>;
	/**
	 * 需要用户回来看的会话（主进程与 Dock 角标同一份，见 attentionSessionPathsAtom）；
	 * 它也包含在跑、在等的会话，不在跑也不在等的才是「跑完未看」。
	 */
	readonly attentionPaths: ReadonlySet<string>;
}

/** 等用户处理压过在跑，在跑压过跑完未看：同时成立时只报最需要用户动手的那个。 */
export function resolveSessionStatus(path: string, activity: SessionActivity): SessionActivityStatus | undefined {
	if ((activity.waitingPaths.get(path) ?? 0) > 0) return "waiting";
	if (activity.runningPaths.has(path)) return "running";
	if (activity.attentionPaths.has(path)) return "unread";
	return undefined;
}
