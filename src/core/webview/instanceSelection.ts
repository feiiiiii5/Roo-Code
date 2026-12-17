import type { GlobalSettings } from "@roo-code/types"

import { defaultModeSlug } from "../../shared/modes"

/** Auto-approve keys owned by each Roo view; the remaining auto-approve options stay shared. */
export const INSTANCE_AUTO_APPROVE_KEYS = [
	"autoApprovalEnabled",
	"alwaysAllowReadOnly",
	"alwaysAllowWrite",
	"alwaysAllowMcp",
	"alwaysAllowModeSwitch",
	"alwaysAllowSubtasks",
	"alwaysAllowExecute",
	"alwaysAllowFollowupQuestions",
	"alwaysAllowReadOnlyOutsideWorkspace",
	"alwaysAllowWriteOutsideWorkspace",
	"alwaysAllowWriteProtected",
] as const

export type InstanceAutoApproveKey = (typeof INSTANCE_AUTO_APPROVE_KEYS)[number]

export type InstanceAutoApprove = { [K in InstanceAutoApproveKey]?: GlobalSettings[K] }

export interface InstanceSelection {
	mode: string
	apiConfigName?: string
	autoApprove: InstanceAutoApprove
}

export const INSTANCE_SELECTION_KEYS: readonly string[] = [
	"mode",
	"currentApiConfigName",
	...INSTANCE_AUTO_APPROVE_KEYS,
]

export const isInstanceAutoApproveKey = (key: string): key is InstanceAutoApproveKey =>
	(INSTANCE_AUTO_APPROVE_KEYS as readonly string[]).includes(key)

export const isInstanceSelectionKey = (key: string) => INSTANCE_SELECTION_KEYS.includes(key)

type SeedReader = { getValue: (key: any) => unknown }

// Automatic messages must not redirect commands (FR9).
const AUTOMATIC_MESSAGE_TYPES = new Set([
	"webviewDidLaunch",
	"didShowAnnouncement",
	"debugSetting",
	"cancelAutoApproval",
	"playTts",
	"listWorktrees",
	"readFileContent",
])

export const isUserInitiatedMessage = (message: { type?: unknown }) =>
	typeof message?.type === "string" &&
	!AUTOMATIC_MESSAGE_TYPES.has(message.type) &&
	!message.type.startsWith("request") &&
	!message.type.startsWith("get")

/** The global keys are seeds: a new view copies them once (design D1, D2). */
export function readInstanceSelectionSeeds(seedSource: SeedReader): InstanceSelection {
	const read = (key: string) => seedSource.getValue(key)
	const autoApprove: InstanceAutoApprove = {}

	for (const key of INSTANCE_AUTO_APPROVE_KEYS) {
		const value = read(key)
		if (value !== undefined) {
			;(autoApprove as Record<string, unknown>)[key] = value
		}
	}

	const mode = read("mode")
	const apiConfigName = read("currentApiConfigName")

	return {
		mode: typeof mode === "string" && mode.length > 0 ? mode : defaultModeSlug,
		apiConfigName: typeof apiConfigName === "string" ? apiConfigName : undefined,
		autoApprove,
	}
}
