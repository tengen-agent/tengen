import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import {
	createNodeFileReadSession,
	detectSupportedImageMimeTypeFromBuffer,
	type EditOperations,
	IMAGE_SNIFF_BYTES,
	type LsOperations,
	type ReadOperations,
	type ReadSourceRequest,
	type ReadToolOptions,
	type WriteOperations,
	type WritePathPolicy,
} from "@tengen/runtime-node/coding";
import type { SshConnection } from "@tengen/ssh-transport";
import { bindSshMutation } from "./ssh-mutation-target.js";

/**
 * 把工具的文件端口接到一条 SSH 连接上。
 *
 * 工具本身的逻辑（schema、行号、截断、锚点编辑、路径策略）完全复用 runtime-node 的
 * 实现，这里只替换底层的读写。模型因此看到与本地完全一致的工具行为，只是作用在
 * 远端机器上。
 */
/**
 * `~` 由这里展开，而不是由工具的路径解析展开：那一步是同步的，拿不到远端家目录，
 * 只能把 `~/x` 原样递过来。所有命令都给路径加单引号，不展开的话 `'~'` 就是一个
 * 名叫 `~` 的目录。
 */
type Expand = (path: string) => Promise<string>;

export interface SshReadOperationsOptions {
	/**
	 * 本机上、远程会话也必须读得到的目录。
	 *
	 * 会话里有一类文件天然在本机：用户粘贴的图片、技能的参考资料、被截断的命令输出的完整
	 * 日志。宿主把它们的**本机路径**交给模型，模型再用 read 去读——项目在远端时，这条
	 * 路径在远端要么不存在，要么碰巧是另一份无关的文件。落在这些目录下的路径因此改读本机。
	 *
	 * 只影响 read。写入与命令始终作用在远端：这些目录由 Tengen 管理，模型不该往里写。
	 */
	readonly localReadRoots?: readonly string[];
	/** 区分本机路径的路由不代表授权；宿主决定能否交付这一个文件。 */
	readonly localReadPolicy?: (path: string, sessionId: string) => "allow" | "deny" | "confirm";
	readonly confirmLocalRead?: (path: string, signal: AbortSignal) => Promise<boolean>;
}

export function createSshReadSource(
	connection: SshConnection,
	options: SshReadOperationsOptions & { sessionId?: string; readSessionId?: () => string; remoteCwd?: string },
) {
	const roots = (options.localReadRoots ?? []).filter((root) => isAbsolute(root)).map((root) => resolve(root));
	const remoteCwd = options.remoteCwd;
	const isLocal = (path: string): boolean => {
		if (!isAbsolute(path)) return false;
		// POSIX 绝对路径不能被补成当前盘下的同名本机目录。显式 UNC 和盘符路径仍可匹配。
		if (process.platform === "win32" && win32.parse(path).root.length <= 1) return false;
		if (remoteCwd && posix.isAbsolute(path)) {
			const offset = posix.relative(remoteCwd, path);
			if (offset !== ".." && !offset.startsWith("../")) return false;
		}
		return roots.some((root) => {
			const offset = relative(root, resolve(path));
			return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
		});
	};
	const sessionId = options.sessionId ?? randomUUID();
	const session = createNodeFileReadSession({
		cwd: `ssh://${connection.host.id}${remoteCwd ?? ""}`,
		sessionId,
		readSessionId: options.readSessionId,
		localReadRoots: roots,
		localReadPolicy: options.localReadPolicy,
		confirmLocalRead: options.confirmLocalRead,
		async remoteRead(path, signal, consume) {
			const target = await connection.expandRemotePath(path, signal);
			signal.throwIfAborted();
			// 外层工具立即响应取消；底层容量须等远端回执或通道关闭才释放。
			await connection.streamFile(target, signal, consume);
		},
	});
	return {
		bindMutation(request: ReadSourceRequest, policy?: WritePathPolicy) {
			const id = options.sessionId === undefined ? sessionId : request.sessionId;
			return bindSshMutation(connection, session, id, request.signal, policy);
		},
		readSignal: session.fullAccess.readSignal,
		processRead: (request: ReadSourceRequest, process: Parameters<typeof session.fullAccess.processRead>[1]) =>
			session.fullAccess.processRead(options.sessionId === undefined ? { ...request, sessionId } : request, process),
		readSource(path: string, request: ReadSourceRequest): ReturnType<Required<ReadToolOptions>["readSource"]> {
			// 非会话工厂仅使用宿主分配的实例身份，不从请求获取授权主体。
			const subject = options.sessionId === undefined ? { ...request, sessionId } : request;
			if (request.requestedPath && isAbsolute(request.requestedPath) && isLocal(path)) {
				return session.readLocal(path, subject);
			}
			return session.readRemote(path, subject);
		},
		isLocal,
		dispose: session.dispose,
	};
}

export function createSshReadOperations(
	connection: SshConnection,
	options: SshReadOperationsOptions = {},
): ReadOperations {
	const source = createSshReadSource(connection, options);
	const readFile = async (path: string) => {
		const bytes = await source.readSource(path, { sessionId: "", signal: source.readSignal, requestedPath: path });
		if (!Buffer.isBuffer(bytes)) throw new Error("Expected a complete file");
		return bytes;
	};
	return {
		readFile,
		access: async (path) => {
			if (source.isLocal(path)) {
				await readFile(path);
				return;
			}
			if ((await connection.stat(await connection.expandRemotePath(path))) === null)
				throw Object.assign(new Error(`ENOENT: no such file or directory, access '${path}'`), { code: "ENOENT" });
		},
		detectImageMimeType: async (path) =>
			detectSupportedImageMimeTypeFromBuffer(
				source.isLocal(path)
					? (await readFile(path)).subarray(0, IMAGE_SNIFF_BYTES)
					: await connection.readFileHead(await connection.expandRemotePath(path), IMAGE_SNIFF_BYTES),
			),
	};
}

function digest(bytes: Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

export function createSshWriteOperations(connection: SshConnection): WriteOperations {
	const expand: Expand = (path) => connection.expandRemotePath(path);
	return {
		writeFile: async (absolutePath, content, before, signal) => {
			const revision = before == null ? before : digest(before);
			await connection.writeFile(await expand(absolutePath), Buffer.from(content), signal, revision);
		},
		mkdir: async (directory) => {
			await connection.makeDirectory(await expand(directory));
		},
		tryReadFile: async (absolutePath) => {
			const expanded = await expand(absolutePath);
			const entry = await connection.stat(expanded);
			if (entry === null) return null;
			return Buffer.from(await connection.readFile(expanded));
		},
	};
}

/**
 * edit 是「读—改—写」：读回来的内容在本机改完再整份写回去。远端的这个窗口比本地长得多
 * （两次网络往返，中间还隔着模型的一次思考），期间文件被别人改掉的话，整份写回会把对方的
 * 修改悄悄盖掉。
 *
 * 读取时记录原字节摘要，连接层负责在实际写入主机上校验。不在工具层选择或重试传输。
 */
export function createSshEditOperations(connection: SshConnection): EditOperations {
	const source = createSshReadSource(connection, {});
	const read = () => source.bindMutation({ sessionId: "", signal: source.readSignal });
	const revisions = new Map<string, string>();
	return {
		readFile: async (absolutePath) => {
			const content = await read().readFile(absolutePath);
			revisions.set(absolutePath, digest(content));
			return content;
		},
		access: (absolutePath) => read().access(absolutePath),
		writeFile: async (absolutePath, content, before, signal) => {
			const bytes = Buffer.from(content);
			const expectedRevision = before ? digest(before) : revisions.get(absolutePath);
			if (!expectedRevision) throw new Error("Read the remote file before editing it.");
			await connection.writeFile(
				await connection.expandRemotePath(absolutePath, signal),
				bytes,
				signal,
				expectedRevision,
			);
			revisions.set(absolutePath, digest(bytes));
		},
	};
}

export function createSshLsOperations(connection: SshConnection): LsOperations {
	const expand: Expand = (path) => connection.expandRemotePath(path);
	return {
		exists: async (absolutePath) => (await connection.stat(await expand(absolutePath))) !== null,
		stat: async (absolutePath) => {
			const entry = await connection.stat(await expand(absolutePath));
			if (entry === null) throw new Error(`ENOENT: no such file or directory, stat '${absolutePath}'`);
			const isDirectory = entry.kind === "directory";
			return { isDirectory: () => isDirectory };
		},
		readdir: async (absolutePath) =>
			(await connection.listDirectory(await expand(absolutePath))).map((entry) => entry.name),
	};
}
