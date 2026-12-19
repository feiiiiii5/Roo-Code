import { execa } from "execa"
import psTree from "ps-tree"
import process from "process"

export interface ProcessInfo {
	pid: number
	parentPid: number
	name: string
	createdAtMs?: number
}

export interface GetDescendantsOptions {
	createdAfterMs?: number
}

export interface KillProcessTreeOptions {
	createdAfterMs?: number
	commandPid?: number
	rootExited?: boolean
}

const WINDOWS_TOOL_TIMEOUT_MS = 10_000
const TASKKILL_PROCESS_NOT_FOUND = 128
const TASKKILL_FAILED = -1

const CIM_QUERY =
	"Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CreationDate | ConvertTo-Json -Compress"

interface CimProcessRow {
	ProcessId?: number
	ParentProcessId?: number
	Name?: string | null
	CreationDate?: string | null
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function parseCimDate(value: string | null | undefined): number | undefined {
	const match = value ? /Date\((-?\d+)/.exec(value) : null
	return match ? Number(match[1]) : undefined
}

export function parseCimProcessJson(json: string): ProcessInfo[] {
	const trimmed = json.trim()

	if (trimmed === "") {
		return []
	}

	const parsed: CimProcessRow | CimProcessRow[] = JSON.parse(trimmed)
	const rows = Array.isArray(parsed) ? parsed : [parsed]

	return rows
		.filter((row) => typeof row.ProcessId === "number" && typeof row.ParentProcessId === "number")
		.map((row) => ({
			pid: row.ProcessId!,
			parentPid: row.ParentProcessId!,
			name: row.Name ?? "",
			createdAtMs: parseCimDate(row.CreationDate),
		}))
}

async function getWindowsSnapshot(): Promise<ProcessInfo[]> {
	const { stdout } = await execa("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", CIM_QUERY], {
		timeout: WINDOWS_TOOL_TIMEOUT_MS,
		windowsHide: true,
	})

	return parseCimProcessJson(stdout)
}

function isCreatedAfter(info: ProcessInfo, createdAfterMs?: number): boolean {
	return createdAfterMs === undefined || info.createdAtMs === undefined || info.createdAtMs >= createdAfterMs
}

export function walkDescendants(snapshot: ProcessInfo[], parentPid: number, createdAfterMs?: number): ProcessInfo[] {
	const childrenByParent = new Map<number, ProcessInfo[]>()

	for (const info of snapshot) {
		// PID 0 lists itself as its own parent; skipping self-parents keeps the walk finite.
		if (info.pid === info.parentPid) {
			continue
		}

		const siblings = childrenByParent.get(info.parentPid) ?? []
		siblings.push(info)
		childrenByParent.set(info.parentPid, siblings)
	}

	const result: ProcessInfo[] = []
	const visited = new Set<number>([parentPid])
	const queue = [parentPid]

	for (let queueIndex = 0; queueIndex < queue.length; queueIndex++) {
		for (const child of childrenByParent.get(queue[queueIndex]) ?? []) {
			if (visited.has(child.pid) || !isCreatedAfter(child, createdAfterMs)) {
				continue
			}

			visited.add(child.pid)
			result.push(child)
			queue.push(child.pid)
		}
	}

	return result
}

function getPosixDescendants(parentPid: number): Promise<ProcessInfo[]> {
	return new Promise((resolve, reject) => {
		psTree(parentPid, (err, children) => {
			if (err) {
				reject(err)
				return
			}

			resolve(
				children
					.map((child) => ({
						pid: parseInt(child.PID),
						parentPid: parseInt(child.PPID),
						name: child.COMMAND,
					}))
					.filter((info) => !isNaN(info.pid)),
			)
		})
	})
}

export async function getDescendants(parentPid: number, options: GetDescendantsOptions = {}): Promise<ProcessInfo[]> {
	if (process.platform === "win32") {
		return walkDescendants(await getWindowsSnapshot(), parentPid, options.createdAfterMs)
	}

	return getPosixDescendants(parentPid)
}

async function runTaskkill(pid: number): Promise<number> {
	try {
		const result = await execa("taskkill", ["/T", "/F", "/PID", String(pid)], {
			timeout: WINDOWS_TOOL_TIMEOUT_MS,
			reject: false,
			windowsHide: true,
		})

		if (result.timedOut) {
			console.warn(`[processTree] taskkill timed out for PID ${pid}`)
			return TASKKILL_FAILED
		}

		return result.exitCode ?? TASKKILL_FAILED
	} catch (error) {
		console.warn(`[processTree] taskkill failed for PID ${pid}: ${errorMessage(error)}`)
		return TASKKILL_FAILED
	}
}

function warnOnTaskkillFailure(pid: number, exitCode: number): void {
	if (exitCode !== 0 && exitCode !== TASKKILL_PROCESS_NOT_FOUND) {
		console.warn(`[processTree] taskkill exited ${exitCode} for PID ${pid}`)
	}
}

async function killWindowsProcessTree(rootPid: number, options: KillProcessTreeOptions): Promise<void> {
	const rootExitCode = options.rootExited ? TASKKILL_PROCESS_NOT_FOUND : await runTaskkill(rootPid)
	warnOnTaskkillFailure(rootPid, rootExitCode)
	const commandPidDiffers = options.commandPid !== undefined && options.commandPid !== rootPid

	if (rootExitCode === 0 && !commandPidDiffers) {
		return
	}

	let snapshot: ProcessInfo[]

	try {
		snapshot = await getWindowsSnapshot()
	} catch (error) {
		console.error(`[processTree] Failed to get process snapshot for PID ${rootPid}: ${errorMessage(error)}`)
		return
	}

	// Orphans keep their dead parent's PID, and taskkill /T on a live shell misses children of a dead command.
	const parentPids = new Set([rootPid, options.commandPid ?? rootPid])
	const orphans = snapshot.filter(
		(info) =>
			parentPids.has(info.parentPid) &&
			info.pid !== info.parentPid &&
			isCreatedAfter(info, options.createdAfterMs),
	)

	for (const orphan of orphans) {
		warnOnTaskkillFailure(orphan.pid, await runTaskkill(orphan.pid))
	}
}

function killPosixProcess(pid: number): void {
	try {
		process.kill(pid, "SIGKILL")
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ESRCH") {
			console.warn(`[processTree] Failed to send SIGKILL to PID ${pid}: ${errorMessage(error)}`)
		}
	}
}

async function killPosixProcessTree(rootPid: number): Promise<void> {
	try {
		for (const descendant of await getPosixDescendants(rootPid)) {
			killPosixProcess(descendant.pid)
		}
	} catch (error) {
		console.error(`[processTree] Failed to get process tree for PID ${rootPid}: ${errorMessage(error)}`)
	}

	killPosixProcess(rootPid)
}

export async function killProcessTree(rootPid: number, options: KillProcessTreeOptions = {}): Promise<void> {
	if (process.platform === "win32") {
		await killWindowsProcessTree(rootPid, options)
	} else {
		await killPosixProcessTree(rootPid)
	}
}
