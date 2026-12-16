import EventEmitter from "node:events"
import { Socket } from "node:net"
import * as crypto from "node:crypto"

import ipc from "node-ipc"

import {
	type IpcServerEvents,
	type RooCodeIpcServer,
	type TaskCommandResult,
	IpcOrigin,
	IpcMessageType,
	type IpcMessage,
	TaskCommandErrorCode,
	ipcMessageSchema,
	isTaskScopedCommandName,
	taskCommandSchema,
} from "@roo-code/types"

export class IpcServer extends EventEmitter<IpcServerEvents> implements RooCodeIpcServer {
	private readonly _socketPath: string
	private readonly _log: (...args: unknown[]) => void
	private readonly _clients: Map<string, Socket>

	private _isListening = false

	constructor(socketPath: string, log = console.log) {
		super()

		this._socketPath = socketPath
		this._log = log
		this._clients = new Map()
	}

	public listen() {
		this._isListening = true

		ipc.config.silent = true

		ipc.serve(this.socketPath, () => {
			ipc.server.on("connect", (socket) => this.onConnect(socket))
			ipc.server.on("socket.disconnected", (socket) => this.onDisconnect(socket))
			ipc.server.on("message", (data) => this.onMessage(data))
		})

		ipc.server.start()
	}

	private onConnect(socket: Socket) {
		const clientId = crypto.randomBytes(6).toString("hex")
		this._clients.set(clientId, socket)
		this.log(`[server#onConnect] clientId = ${clientId}, # clients = ${this._clients.size}`)

		this.send(socket, {
			type: IpcMessageType.Ack,
			origin: IpcOrigin.Server,
			data: { clientId, pid: process.pid, ppid: process.ppid },
		})

		this.emit(IpcMessageType.Connect, clientId)
	}

	private onDisconnect(destroyedSocket: Socket) {
		let disconnectedClientId: string | undefined

		for (const [clientId, socket] of this._clients.entries()) {
			if (socket === destroyedSocket) {
				disconnectedClientId = clientId
				this._clients.delete(clientId)
				break
			}
		}

		this.log(`[server#socket.disconnected] clientId = ${disconnectedClientId}, # clients = ${this._clients.size}`)

		if (disconnectedClientId) {
			this.emit(IpcMessageType.Disconnect, disconnectedClientId)
		}
	}

	private onMessage(data: unknown) {
		if (typeof data !== "object" || data === null) {
			this.log(`[server#onMessage] invalid data -> ${JSON.stringify(data)}`)
			return
		}

		const envelope = data as { type?: unknown; origin?: unknown; clientId?: unknown; data?: unknown }

		if (envelope.type === IpcMessageType.TaskCommand && envelope.origin === IpcOrigin.Client) {
			this.onTaskCommand(envelope.clientId, envelope.data)
			return
		}

		const result = ipcMessageSchema.safeParse(data)

		if (!result.success) {
			this.log(
				`[server#onMessage] invalid payload -> ${JSON.stringify(result.error.issues)} -> ${JSON.stringify(data)}`,
			)

			return
		}

		const payload = result.data

		if (payload.origin === IpcOrigin.Client) {
			switch (payload.type) {
				case IpcMessageType.TaskCommand:
					this.emit(IpcMessageType.TaskCommand, payload.clientId, payload.data)
					break
				default:
					this.log(`[server#onMessage] unhandled payload: ${JSON.stringify(payload)}`)
					break
			}
		}
	}

	// Drop unreadable envelopes; check task id before other payload errors so legacy shapes get TaskIdRequired.
	private onTaskCommand(clientId: unknown, command: unknown) {
		const fields = (typeof command === "object" && command !== null ? command : {}) as {
			commandName?: unknown
			data?: unknown
		}
		const commandName = fields.commandName

		if (typeof clientId !== "string" || typeof commandName !== "string") {
			this.log(`[server#onMessage] unreadable task command -> ${JSON.stringify(command)}`)
			return
		}

		const payload = (typeof fields.data === "object" && fields.data !== null ? fields.data : {}) as {
			taskId?: unknown
			requestId?: unknown
		}
		const requestId = typeof payload.requestId === "string" ? payload.requestId : undefined
		const taskId = typeof payload.taskId === "string" && payload.taskId.length > 0 ? payload.taskId : undefined

		const reject = (code: TaskCommandErrorCode, message: string) =>
			this.sendCommandResult(clientId, {
				requestId,
				commandName,
				taskId,
				ok: false,
				error: { code, message },
			})

		if (isTaskScopedCommandName(commandName) && !taskId) {
			reject(TaskCommandErrorCode.TaskIdRequired, `${commandName} requires a task id (data.taskId).`)
			return
		}

		const parsed = taskCommandSchema.safeParse(command)

		if (!parsed.success) {
			this.log(`[server#onMessage] invalid task command -> ${JSON.stringify(parsed.error.issues)}`)
			const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
			reject(TaskCommandErrorCode.InvalidInput, `Invalid ${commandName} command: ${issues.join("; ")}`)
			return
		}

		this.emit(IpcMessageType.TaskCommand, clientId, parsed.data)
	}

	public sendCommandResult(clientId: string, result: TaskCommandResult) {
		this.send(clientId, { type: IpcMessageType.TaskCommandResult, origin: IpcOrigin.Server, data: result })
	}

	private log(...args: unknown[]) {
		this._log(...args)
	}

	public broadcast(message: IpcMessage) {
		// this.log("[server#broadcast] message =", message)
		ipc.server.broadcast("message", message)
	}

	public send(client: string | Socket, message: IpcMessage) {
		// this.log("[server#send] message =", message)

		if (typeof client === "string") {
			const socket = this._clients.get(client)

			if (socket) {
				ipc.server.emit(socket, "message", message)
			}
		} else {
			ipc.server.emit(client, "message", message)
		}
	}

	public get socketPath() {
		return this._socketPath
	}

	public get isListening() {
		return this._isListening
	}
}
