import { describe, it, expect } from "vitest"

import { getVscodeLlmModelInfo, vscodeLlmModels, vscodeLlmDefaultModelId } from "../providers/vscode-llm.js"

// The five families added and the two refreshed on 2026-09-10 (VS Code 1.137.0), with Astra remeasured 2026-09-23.
const SCOPED_ROWS = {
	"gpt-6-astra": { contextWindow: 921793, maxInputTokens: 266789, supportsImages: true },
	"grok-4.5": { contextWindow: 424794, maxInputTokens: 199783, supportsImages: false },
	"grok-4.6": { contextWindow: 424794, maxInputTokens: 199784, supportsImages: false },
	"gemini-3.7-flash": { contextWindow: 935793, maxInputTokens: 935783, supportsImages: true },
	"gemini-3.8-flash": { contextWindow: 982833, maxInputTokens: 955113, supportsImages: true },
	"claude-opus-5": { contextWindow: 935793, maxInputTokens: 680456, supportsImages: true },
	"gemini-3.6-flash": { contextWindow: 935793, maxInputTokens: 935785, supportsImages: true },
} as const

describe("getVscodeLlmModelInfo", () => {
	it.each(["copilot", "copilotcli", "unknown-vendor", undefined])(
		"resolves other known families independently of vendor %s",
		(vendor) => {
			for (const [family, model] of Object.entries(vscodeLlmModels)) {
				if (family !== "claude-fable-5.2") {
					expect(getVscodeLlmModelInfo(family, vendor)).toBe(model)
				}
			}
		},
	)

	it.each([undefined, "", "unknown-family"])("keeps the default row for family %s", (family) => {
		expect(getVscodeLlmModelInfo(family, "copilot")).toBe(vscodeLlmModels[vscodeLlmDefaultModelId])
	})

	it("resolves Fable 5.2's advertised budget for Copilot", () => {
		const model = getVscodeLlmModelInfo("claude-fable-5.2", "copilot")
		expect(model).toBe(vscodeLlmModels["claude-fable-5.2"])
		expect(model.maxInputTokens).toBe(871793)
	})

	it.each(["copilotcli", "unknown-vendor", undefined])(
		"keeps the default row for Fable 5.2 with vendor %s",
		(vendor) => {
			const model = getVscodeLlmModelInfo("claude-fable-5.2", vendor)
			expect(model).toBe(vscodeLlmModels[vscodeLlmDefaultModelId])
			expect(model.maxInputTokens).toBe(167790)
		},
	)
})

describe("vscodeLlmModels", () => {
	it("exposes the opus-4.8 row with its measured maxInputTokens and contextWindow", () => {
		// The two values differ for this row, so pin the exact stored values rather than forcing equality.
		expect(vscodeLlmModels).toHaveProperty("claude-opus-4.8")
		expect(vscodeLlmModels["claude-opus-4.8"].contextWindow).toBe(679560)
		expect(vscodeLlmModels["claude-opus-4.8"].maxInputTokens).toBe(197897)
	})

	it("preserves the real window for models captured with a smaller maxInputTokens", () => {
		expect(vscodeLlmModels["gpt-4o-mini"].maxInputTokens).toBe(12078)
		expect(vscodeLlmModels["gpt-4o-mini"].contextWindow).toBe(12078)
		expect(vscodeLlmModels["gemini-2.5-pro"].contextWindow).toBe(108594)
		expect(vscodeLlmModels["gemini-2.5-pro"].maxInputTokens).toBe(108594)
	})

	it("keeps the unrefreshed 2026-07-14 gpt-5.6-terra row", () => {
		expect(vscodeLlmModels["gpt-5.6-terra"].maxInputTokens).toBe(271785)
		expect(vscodeLlmModels["gpt-5.6-terra"].contextWindow).toBe(271785)
	})

	it("refreshes three 2026-12-14 budgets without changing names, capabilities or prices", () => {
		// Advertised windows now exceed the measured budgets, so the two fields deliberately differ.
		const expected = {
			"claude-sonnet-5": { contextWindow: 935793, maxInputTokens: 659034, name: "Claude Sonnet 5" },
			"gpt-5.6-luna": { contextWindow: 921793, maxInputTokens: 196967, name: "GPT-5.6 Luna" },
			"gpt-5.6-sol": { contextWindow: 921793, maxInputTokens: 271118, name: "GPT-5.6 Sol" },
		} as const

		for (const [family, row] of Object.entries(expected)) {
			const model = vscodeLlmModels[family as keyof typeof expected]
			expect(model.maxInputTokens, `${family}: maxInputTokens`).toBe(row.maxInputTokens)
			expect(model.contextWindow, `${family}: contextWindow`).toBe(row.contextWindow)
			expect(model.name, `${family}: name`).toBe(row.name)
			expect(model.supportsImages, `${family}: supportsImages`).toBe(true)
			expect(model.supportsToolCalling, `${family}: supportsToolCalling`).toBe(true)
			expect(model.supportsPromptCache, `${family}: supportsPromptCache`).toBe(false)
			expect(model, `${family}: inputPrice`).toHaveProperty("inputPrice", 0)
			expect(model, `${family}: outputPrice`).toHaveProperty("outputPrice", 0)
		}
	})

	it("records the 2026-12-14 additions at their accepted sizes without a margin or unmeasured pricing", () => {
		const expected = {
			"gpt-6.3-astra": { contextWindow: 921793, maxInputTokens: 271119, name: "GPT-6.3 Astra" },
			"gpt-5.6-sol-daybreak-blue": {
				contextWindow: 921793,
				maxInputTokens: 271118,
				name: "GPT-5.6 Sol Daybreak Blue",
			},
			"gpt-6-luna-daybreak-blue": {
				contextWindow: 871793,
				maxInputTokens: 270560,
				name: "GPT-6 Luna Daybreak Blue",
			},
			"gpt-6-sol-daybreak-blue": {
				contextWindow: 871793,
				maxInputTokens: 270559,
				name: "GPT-6 Sol Daybreak Blue",
			},
		} as const

		for (const [family, row] of Object.entries(expected)) {
			const model = vscodeLlmModels[family as keyof typeof expected]
			expect(model.maxInputTokens, `${family}: maxInputTokens`).toBe(row.maxInputTokens)
			expect(model.contextWindow, `${family}: contextWindow`).toBe(row.contextWindow)
			expect(model.name, `${family}: name`).toBe(row.name)
			expect(model.supportsImages, `${family}: supportsImages`).toBe(true)
			expect(model.supportsToolCalling, `${family}: supportsToolCalling`).toBe(true)
			expect(model.supportsPromptCache, `${family}: supportsPromptCache`).toBe(false)
			expect(model.family, `${family}: family`).toBe(family)
			expect(model.version, `${family}: version`).toBe(family)
			expect(model, `${family}: inputPrice`).not.toHaveProperty("inputPrice")
			expect(model, `${family}: outputPrice`).not.toHaveProperty("outputPrice")
		}
	})

	it("replaces the conservative 197897 placeholders with the 2026-09-10 measured ceilings", () => {
		// These rows previously carried the placeholder 197897 (a borrowed sibling ceiling, not a
		// measurement); the 2026-09-10 bracket-derived values supersede it. contextWindow is
		// unchanged, so a failure here means the ceiling reverted to the placeholder.
		expect(vscodeLlmModels["claude-opus-5"].maxInputTokens).toBe(680456)
		expect(vscodeLlmModels["claude-opus-5"].contextWindow).toBe(935793)
		expect(vscodeLlmModels["gemini-3.6-flash"].maxInputTokens).toBe(935785)
		expect(vscodeLlmModels["gemini-3.6-flash"].contextWindow).toBe(935793)
	})

	it("pins every 2026-09-10 row's windows and capability flags", () => {
		for (const [family, expected] of Object.entries(SCOPED_ROWS)) {
			const model = vscodeLlmModels[family as keyof typeof vscodeLlmModels]

			expect(model.maxInputTokens, `${family}: maxInputTokens`).toBe(expected.maxInputTokens)
			expect(model.contextWindow, `${family}: contextWindow`).toBe(expected.contextWindow)
			expect(model.supportsImages, `${family}: supportsImages`).toBe(expected.supportsImages)

			// Caching false is a schema default, not a backend claim. Keep legacy zero prices except
			// Astra's unmeasured prices, whose omission is checked separately below.
			expect(model.supportsPromptCache, `${family}: supportsPromptCache`).toBe(false)
			if (family !== "gpt-6-astra") {
				expect(model, `${family}: inputPrice`).toHaveProperty("inputPrice", 0)
				expect(model, `${family}: outputPrice`).toHaveProperty("outputPrice", 0)
			}
			expect(model.supportsToolCalling, `${family}: supportsToolCalling`).toBe(true)

			// Provider and gauge look rows up by the live client's family string, so the key, family
			// and version must agree or lookups silently degrade to the default row.
			expect(model.family, `${family}: family`).toBe(family)
			expect(model.version, `${family}: version`).toBe(family)
		}
	})

	it("records the 2026-09-23 Opus 5.5 row at its verified accepted lower bound", () => {
		// 677108 is the largest ACCEPTED request over 13 trials (VS Code 1.137.0, copilot), not the
		// exact ceiling — 695778 was rejected and model-declined errors left the bracket open.
		// Images and tool calling were observed; prompt caching remains unverified.
		expect(vscodeLlmModels).toHaveProperty("claude-opus-5.5")
		expect(vscodeLlmModels["claude-opus-5.5"].maxInputTokens).toBe(677108)
		expect(vscodeLlmModels["claude-opus-5.5"].contextWindow).toBe(871793)
		expect(vscodeLlmModels["claude-opus-5.5"].family).toBe("claude-opus-5.5")
		expect(vscodeLlmModels["claude-opus-5.5"].version).toBe("claude-opus-5.5")
		expect(vscodeLlmModels["claude-opus-5.5"].name).toBe("Claude Opus 5.5")
		expect(vscodeLlmModels["claude-opus-5.5"].supportsImages).toBe(true)
		expect(vscodeLlmModels["claude-opus-5.5"].supportsToolCalling).toBe(true)
		expect(vscodeLlmModels["claude-opus-5.5"].supportsPromptCache).toBe(false)
		expect(vscodeLlmModels["claude-opus-5.5"].inputPrice).toBe(0)
		expect(vscodeLlmModels["claude-opus-5.5"].outputPrice).toBe(0)
	})

	it("records GPT-6 Astra with a 5K safety margin and without unmeasured pricing or caching claims", () => {
		// Includes a 5K safety margin below the accepted 271789; caching false remains a schema default.
		const astra = vscodeLlmModels["gpt-6-astra"]
		expect(astra.maxInputTokens).toBe(266789)
		expect(astra.contextWindow).toBe(921793)
		expect(astra.family).toBe("gpt-6-astra")
		expect(astra.version).toBe("gpt-6-astra")
		expect(astra.name).toBe("GPT-6 Astra")
		expect(astra.supportsImages).toBe(true)
		expect(astra.supportsToolCalling).toBe(true)
		expect(astra.supportsPromptCache).toBe(false)
		// Pricing was never measured, and ModelInfo makes those fields optional, so they are omitted
		// rather than filled with zeros the way older hand-authored rows were.
		expect(astra).not.toHaveProperty("inputPrice")
		expect(astra).not.toHaveProperty("outputPrice")
	})

	it("records the 2026-10-28 rows at their measured accepted sizes without unmeasured pricing", () => {
		const expected = {
			"claude-sonnet-5.5": { contextWindow: 871793, maxInputTokens: 680552, supportsImages: true },
			"claude-haiku-5.5": { contextWindow: 871793, maxInputTokens: 99784, supportsImages: true },
			"grok-4.7": { contextWindow: 424794, maxInputTokens: 199751, supportsImages: false },
			"gemini-4-argon": { contextWindow: 982833, maxInputTokens: 953064, supportsImages: true },
			vscModelF: { contextWindow: 921790, maxInputTokens: 921736, supportsImages: true },
			"oswe-vscode-modelD": { contextWindow: 127790, maxInputTokens: 127783, supportsImages: true },
		} as const

		for (const [family, row] of Object.entries(expected)) {
			const model = vscodeLlmModels[family as keyof typeof expected]
			expect(model.maxInputTokens, `${family}: maxInputTokens`).toBe(row.maxInputTokens)
			expect(model.contextWindow, `${family}: contextWindow`).toBe(row.contextWindow)
			expect(model.supportsImages, `${family}: supportsImages`).toBe(row.supportsImages)
			expect(model.supportsToolCalling, `${family}: supportsToolCalling`).toBe(true)
			expect(model.supportsPromptCache, `${family}: supportsPromptCache`).toBe(false)
			expect(model.family, `${family}: family`).toBe(family)
			expect(model.version, `${family}: version`).toBe(family)
			expect(model, `${family}: inputPrice`).not.toHaveProperty("inputPrice")
			expect(model, `${family}: outputPrice`).not.toHaveProperty("outputPrice")
		}
	})

	it("records the GPT and Fable rows captured 2026-10-28 UTC (Fable 5: 2026-10-29 UTC) at their accepted sizes without unmeasured pricing", () => {
		const expected = {
			"gpt-6.1-sol": { contextWindow: 921793, maxInputTokens: 269903, name: "GPT-6.1 Sol" },
			"gpt-5.6-sol-fast": {
				contextWindow: 921793,
				maxInputTokens: 269903,
				name: "GPT-5.6 Sol Fast (Internal only)",
			},
			"gpt-6.1-terra": { contextWindow: 871793, maxInputTokens: 269123, name: "GPT-6.1 Terra" },
			"gpt-6-luna": { contextWindow: 871793, maxInputTokens: 269122, name: "GPT-6 Luna" },
			"gpt-6-sol": { contextWindow: 871793, maxInputTokens: 269122, name: "GPT-6 Sol" },
			"claude-fable-5.1": { contextWindow: 935793, maxInputTokens: 660686, name: "Claude Fable 5.1" },
			"claude-fable-5": { contextWindow: 935793, maxInputTokens: 658785, name: "Claude Fable 5" },
		} as const

		for (const [family, row] of Object.entries(expected)) {
			const model = vscodeLlmModels[family as keyof typeof expected]
			expect(model.maxInputTokens, `${family}: maxInputTokens`).toBe(row.maxInputTokens)
			expect(model.contextWindow, `${family}: contextWindow`).toBe(row.contextWindow)
			expect(model.name, `${family}: name`).toBe(row.name)
			expect(model.supportsImages, `${family}: supportsImages`).toBe(true)
			expect(model.supportsToolCalling, `${family}: supportsToolCalling`).toBe(true)
			expect(model.supportsPromptCache, `${family}: supportsPromptCache`).toBe(false)
			expect(model.family, `${family}: family`).toBe(family)
			expect(model.version, `${family}: version`).toBe(family)
			expect(model, `${family}: inputPrice`).not.toHaveProperty("inputPrice")
			expect(model, `${family}: outputPrice`).not.toHaveProperty("outputPrice")
		}
	})

	it("records the 2026-11-26 rows at their accepted sizes without a margin or unmeasured pricing", () => {
		const expected = {
			"gemini-4-neon": { contextWindow: 982833, maxInputTokens: 897718, name: "Gemini 4 Neon" },
			"gemini-4-hydrogen": {
				contextWindow: 982830,
				maxInputTokens: 897719,
				name: "Gemini 4 Hydrogen",
			},
			"gemini-4-carbon": {
				contextWindow: 935793,
				maxInputTokens: 899900,
				name: "Gemini 4 Carbon",
			},
			"gpt-6.2-astra": { contextWindow: 921793, maxInputTokens: 271119, name: "GPT-6.2 Astra" },
			"gpt-6.2-sol": { contextWindow: 921793, maxInputTokens: 271119, name: "GPT-6.2 Sol" },
		} as const

		for (const [family, row] of Object.entries(expected)) {
			const model = vscodeLlmModels[family as keyof typeof expected]
			expect(model.maxInputTokens, `${family}: maxInputTokens`).toBe(row.maxInputTokens)
			expect(model.contextWindow, `${family}: contextWindow`).toBe(row.contextWindow)
			expect(model.name, `${family}: name`).toBe(row.name)
			expect(model.supportsImages, `${family}: supportsImages`).toBe(true)
			expect(model.supportsToolCalling, `${family}: supportsToolCalling`).toBe(true)
			expect(model.supportsPromptCache, `${family}: supportsPromptCache`).toBe(false)
			expect(model.family, `${family}: family`).toBe(family)
			expect(model.version, `${family}: version`).toBe(family)
			expect(model, `${family}: inputPrice`).not.toHaveProperty("inputPrice")
			expect(model, `${family}: outputPrice`).not.toHaveProperty("outputPrice")
		}
	})

	it("pins Fable 5.5 to the user-requested Fable 5.1 values, not a measurement", () => {
		const model = vscodeLlmModels["claude-fable-5.5"]
		expect(model.contextWindow).toBe(935793)
		expect(model.maxInputTokens).toBe(660686)
		expect(model.family).toBe("claude-fable-5.5")
		expect(model.version).toBe("claude-fable-5.5")
		expect(model.name).toBe("Claude Fable 5.5")
		expect(model.supportsImages).toBe(true)
		expect(model.supportsToolCalling).toBe(true)
		expect(model.supportsPromptCache).toBe(false)
		expect(model).not.toHaveProperty("inputPrice")
		expect(model).not.toHaveProperty("outputPrice")
	})

	it("pins Fable 5.2 to the user-authorized advertised budget, not a measurement", () => {
		const model = vscodeLlmModels["claude-fable-5.2"]
		expect(model.contextWindow).toBe(871793)
		expect(model.maxInputTokens).toBe(871793)
		expect(model.family).toBe("claude-fable-5.2")
		expect(model.version).toBe("claude-fable-5.2")
		expect(model.name).toBe("Claude Fable 5.2")
		expect(model.supportsImages).toBe(true)
		expect(model.supportsToolCalling).toBe(true)
		expect(model.supportsPromptCache).toBe(false)
		expect(model).not.toHaveProperty("inputPrice")
		expect(model).not.toHaveProperty("outputPrice")
	})

	it("keeps both window fields populated and positive for every row", () => {
		// The two fields are ALLOWED to differ (claude-opus-4.8: 679560 vs 197897), so equality is
		// deliberately NOT asserted. The invariant is positive integers on both fields; a missing or
		// zero value indicates hand-authored drift, not a captured row.
		for (const [family, model] of Object.entries(vscodeLlmModels)) {
			expect(model.contextWindow, `${family}: contextWindow must be a positive integer`).toBeGreaterThan(0)
			expect(model.maxInputTokens, `${family}: maxInputTokens must be a positive integer`).toBeGreaterThan(0)
		}
	})

	it("excludes fabricated/internal/alias families and the dropped legacy rows", () => {
		// These were never in the live capture, or were removed by the full table REPLACE; their
		// presence would signal hand-authored drift.
		expect(vscodeLlmModels).not.toHaveProperty("claude-opus-4.7-high")
		expect(vscodeLlmModels).not.toHaveProperty("claude-3.5-sonnet")
		expect(vscodeLlmModels).not.toHaveProperty("claude-4-sonnet")
		expect(vscodeLlmModels).not.toHaveProperty("auto")
		expect(vscodeLlmModels).not.toHaveProperty("copilot-utility")
		expect(vscodeLlmModels).not.toHaveProperty("copilot-utility-small")
		expect(vscodeLlmModels).not.toHaveProperty("copilot-dictation-cleanup-luna")
		expect(vscodeLlmModels).not.toHaveProperty("copilot-dictation-cleanup-nano")
	})

	it("defaults to a model id that exists in the table", () => {
		expect(vscodeLlmDefaultModelId).toBe("claude-sonnet-4.5")
		expect(vscodeLlmModels).toHaveProperty(vscodeLlmDefaultModelId)
	})
})
