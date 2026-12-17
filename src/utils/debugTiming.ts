import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { Package } from "../shared/package"

const DEBUG_LOG = path.join(os.tmpdir(), "roo-timing-debug.log")
const SETTING_KEY = "timingDiagnostics.enabled"

let timingEnabled = false

export function isTimingEnabled(): boolean {
	return timingEnabled
}

function readSetting(): boolean {
	return vscode.workspace.getConfiguration(Package.name).get<boolean>(SETTING_KEY) === true
}

export function initTimingDiagnostics(context: vscode.ExtensionContext, onChange: () => void) {
	timingEnabled = readSetting()
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(`${Package.name}.${SETTING_KEY}`)) {
				timingEnabled = readSetting()
				onChange()
			}
		}),
	)
}

export function debugTiming(message: string, data?: unknown) {
	if (!timingEnabled) {
		return
	}
	try {
		const payload = data === undefined ? "" : " " + JSON.stringify(data)
		fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${message}${payload}\n`)
	} catch {}
}
