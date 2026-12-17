import { vscode } from "./vscode"

let timingEnabled = false

export function setWebviewTimingEnabled(enabled: boolean) {
	timingEnabled = enabled
}

export function isWebviewTimingEnabled(): boolean {
	return timingEnabled
}

export function webviewDebugTiming(label: string, values?: Record<string, number>) {
	if (!timingEnabled) {
		return
	}
	vscode.postMessage({ type: "debugTimingLog", text: label, values: { at: Date.now(), ...values } })
}

/** Logs when the browser actually paints after the current task finishes. */
export function webviewDebugTimingAfterPaint(label: string, startedAt: number) {
	if (!timingEnabled) {
		return
	}
	requestAnimationFrame(() =>
		setTimeout(() => webviewDebugTiming(label, { sinceStartMs: Date.now() - startedAt }), 0),
	)
}
