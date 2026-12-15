export interface ChromiumHttp3Settings {
	/** 用户保存的偏好，而非具体连接协商出的 HTTP 版本。 */
	enabled: boolean;
	enabledAtLaunch: boolean;
	disabledByCommandLine: boolean;
	restartRequired: boolean;
}
