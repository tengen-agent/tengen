/** 设置 → 模型配置 → 网络协议里 HTTP/3 开关的读写结果。 */
export interface ModelHttp3Settings {
	/** 已保存的偏好。缺省关闭。 */
	enabled: boolean;
	/** 已保存的偏好与本次启动实际生效的不一致，需要重启应用。 */
	restartRequired: boolean;
}
