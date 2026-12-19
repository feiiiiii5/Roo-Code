import { execa, ExecaError } from "execa"
import process from "process"

import type { RooTerminal } from "./types"
import { BaseTerminal } from "./BaseTerminal"
import { BaseTerminalProcess } from "./BaseTerminalProcess"
import { getDescendants, killProcessTree, type ProcessInfo } from "./processTree"

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

export function selectCommandPid(shellPid: number, descendants: ProcessInfo[]): number {
	const command = descendants.find((info) => info.parentPid === shellPid && info.name.toLowerCase() !== "conhost.exe")

	return command?.pid ?? shellPid
}

export class ExecaTerminalProcess extends BaseTerminalProcess {
	private terminalRef: WeakRef<RooTerminal>
	private aborted = false
	private pid?: number
	private shellPid?: number
	private spawnedAtMs?: number
	private subprocess?: ReturnType<typeof execa>
	private pidUpdatePromise?: Promise<void>

	constructor(terminal: RooTerminal) {
		super()

		this.terminalRef = new WeakRef(terminal)

		this.once("completed", () => {
			this.terminal.busy = false
		})
	}

	public get terminal(): RooTerminal {
		const terminal = this.terminalRef.deref()

		if (!terminal) {
			throw new Error("Unable to dereference terminal")
		}

		return terminal
	}

	public override async run(command: string) {
		this.command = command

		try {
			this.isHot = true

			// Taken before spawning so children created milliseconds after the shell pass the age filter.
			this.spawnedAtMs = Date.now()
			this.subprocess = execa({
				shell: BaseTerminal.getExecaShellPath() || true,
				cwd: this.terminal.getCurrentWorkingDirectory(),
				all: true,
				// Ignore stdin to ensure non-interactive mode and prevent hanging
				stdin: "ignore",
				env: {
					...process.env,
					// Ensure UTF-8 encoding for Ruby, CocoaPods, etc.
					LANG: "en_US.UTF-8",
					LC_ALL: "en_US.UTF-8",
				},
			})`${command}`

			this.pid = this.subprocess.pid
			this.shellPid = this.subprocess.pid

			// When using shell: true, the PID is for the shell, not the actual command
			const shellPid = this.shellPid
			if (shellPid) {
				this.pidUpdatePromise = new Promise<void>((resolve) => setTimeout(resolve, 100))
					.then(() => getDescendants(shellPid))
					.then((descendants) => {
						if (!this.aborted) {
							this.pid = selectCommandPid(shellPid, descendants)
						}
					})
					.catch((error) => {
						console.error(
							`[ExecaTerminalProcess#run] Failed to get process tree for PID ${shellPid}: ${errorMessage(error)}`,
						)
					})
			}

			const rawStream = this.subprocess.iterable({ from: "all", preserveNewlines: true })

			// Wrap the stream to ensure all chunks are strings (execa can return Uint8Array)
			const stream = (async function* () {
				for await (const chunk of rawStream) {
					yield typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
				}
			})()

			this.terminal.setActiveStream(stream, this.pid)

			for await (const line of stream) {
				if (this.aborted) {
					break
				}

				this.fullOutput += line

				const now = Date.now()

				if (this.isListening && (now - this.lastEmitTime_ms > 500 || this.lastEmitTime_ms === 0)) {
					this.emitRemainingBufferIfListening()
					this.lastEmitTime_ms = now
				}

				this.startHotTimer(line)
			}

			if (this.aborted) {
				let timeoutId: NodeJS.Timeout | undefined

				const kill = new Promise<void>((resolve) => {
					console.log(`[ExecaTerminalProcess#run] SIGKILL -> ${this.pid}`)

					timeoutId = setTimeout(() => {
						try {
							this.subprocess?.kill("SIGKILL")
						} catch (e) {}

						resolve()
					}, 5_000)
				})

				try {
					await Promise.race([this.subprocess, kill])
				} catch (error) {
					console.log(
						`[ExecaTerminalProcess#run] subprocess termination error: ${error instanceof Error ? error.message : String(error)}`,
					)
				}

				if (timeoutId) {
					clearTimeout(timeoutId)
				}
			}

			this.emit("shell_execution_complete", { exitCode: 0 })
		} catch (error) {
			if (error instanceof ExecaError) {
				console.error(`[ExecaTerminalProcess#run] shell execution error: ${error.message}`)
				this.emit("shell_execution_complete", { exitCode: error.exitCode ?? 0, signalName: error.signal })
			} else {
				console.error(
					`[ExecaTerminalProcess#run] shell execution error: ${error instanceof Error ? error.message : String(error)}`,
				)

				this.emit("shell_execution_complete", { exitCode: 1 })
			}
			this.subprocess = undefined
		}

		this.terminal.setActiveStream(undefined)
		this.emitRemainingBufferIfListening()
		this.stopHotTimer()
		this.emit("completed", this.fullOutput)
		this.emit("continue")
		this.subprocess = undefined
	}

	public override continue() {
		this.isListening = false
		this.removeAllListeners("line")
		this.emit("continue")
	}

	public override abort() {
		this.aborted = true

		const subprocess = this.subprocess
		const commandPid = this.pid
		const rootExited = !subprocess || subprocess.exitCode !== null || subprocess.signalCode !== null

		// Root-only kills run after the tree kill so they cannot remove the root before it is walked.
		const performBackstopKills = () => {
			if (subprocess) {
				try {
					subprocess.kill("SIGKILL")
				} catch (e) {
					console.warn(`[ExecaTerminalProcess#abort] Failed to kill subprocess: ${errorMessage(e)}`)
				}
			}

			if (commandPid) {
				try {
					process.kill(commandPid, "SIGKILL")
				} catch (e) {
					// The tree kill normally already removed it, so ESRCH is the success path.
					if ((e as NodeJS.ErrnoException)?.code !== "ESRCH") {
						console.warn(
							`[ExecaTerminalProcess#abort] Failed to kill process ${commandPid}: ${errorMessage(e)}`,
						)
					}
				}
			}
		}

		const treeKill = this.shellPid
			? killProcessTree(this.shellPid, { createdAfterMs: this.spawnedAtMs, commandPid, rootExited })
			: Promise.resolve()

		treeKill
			.catch((error) => {
				console.error(
					`[ExecaTerminalProcess#abort] Failed to kill process tree for PID ${this.shellPid}: ${errorMessage(error)}`,
				)
			})
			.then(performBackstopKills)
			.catch((error) => {
				console.error(`[ExecaTerminalProcess#abort] Backstop kill failed: ${errorMessage(error)}`)
			})
	}

	public override hasUnretrievedOutput() {
		return this.lastRetrievedIndex < this.fullOutput.length
	}

	public override getUnretrievedOutput() {
		let output = this.fullOutput.slice(this.lastRetrievedIndex)
		let index = output.lastIndexOf("\n")

		if (index === -1) {
			return ""
		}

		index++
		this.lastRetrievedIndex += index

		// console.log(
		// 	`[ExecaTerminalProcess#getUnretrievedOutput] fullOutput.length=${this.fullOutput.length} lastRetrievedIndex=${this.lastRetrievedIndex}`,
		// 	output.slice(0, index),
		// )

		return output.slice(0, index)
	}

	private emitRemainingBufferIfListening() {
		if (!this.isListening) {
			return
		}

		const output = this.getUnretrievedOutput()

		if (output !== "") {
			this.emit("line", output)
		}
	}
}
