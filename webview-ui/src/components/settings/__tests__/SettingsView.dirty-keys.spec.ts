import { buildUpdatedSettings, getDirtySettings, mergeUneditedSettings, settlePendingSaves } from "../SettingsView"

describe("SettingsView profile merge", () => {
	it("adopts another view's profile save when this view did not edit the profile", () => {
		const baseline = { apiConfiguration: { apiModelId: "model-a" }, soundEnabled: false }
		const cached = { ...baseline, soundEnabled: true }
		const incoming = { apiConfiguration: { apiModelId: "model-b" }, soundEnabled: false }
		const merged = mergeUneditedSettings(cached, baseline, incoming)
		expect(merged.cached.apiConfiguration).toEqual({ apiModelId: "model-b" })
		expect(merged.cached.soundEnabled).toBe(true)
		expect(getDirtySettings(merged.cached, merged.baseline)).toEqual({ soundEnabled: true })
	})

	it("adopts a re-posted profile even after an automatic field sync", () => {
		const baseline = { apiConfiguration: { apiModelId: "model-a" } }
		const cached = { apiConfiguration: { apiModelId: "model-a", modelTemperature: 0.5 } }
		const merged = mergeUneditedSettings(cached, baseline, { apiConfiguration: { apiModelId: "model-b" } })
		expect(merged.cached.apiConfiguration).toEqual({ apiModelId: "model-b" })
	})

	it("keeps profile fields the user edited", () => {
		const baseline = { apiConfiguration: { apiModelId: "model-a", modelTemperature: 0 } }
		const cached = { apiConfiguration: { apiModelId: "model-a", modelTemperature: 0.9 } }
		const incoming = { apiConfiguration: { apiModelId: "model-b", modelTemperature: 0 } }
		const merged = mergeUneditedSettings(cached, baseline, incoming, new Set(["modelTemperature"]))
		expect(merged.cached.apiConfiguration).toEqual({ apiModelId: "model-b", modelTemperature: 0.9 })
	})
})

describe("SettingsView in-flight saves", () => {
	it("ignores a re-post that still carries the pre-save value", () => {
		const saved = { soundEnabled: true }
		const pending = { settings: { soundEnabled: true }, profile: {} }
		const merged = mergeUneditedSettings(saved, saved, { soundEnabled: false }, new Set(), pending)
		expect(merged.cached.soundEnabled).toBe(true)
		expect(merged.baseline.soundEnabled).toBe(true)
	})

	it("settles a pending save once the re-post confirms it", () => {
		const pending = { settings: { soundEnabled: true }, profile: { apiModelId: "model-c" } }
		expect(settlePendingSaves(pending, { soundEnabled: true, apiConfiguration: { apiModelId: "x" } })).toEqual({
			settings: {},
			profile: { apiModelId: "model-c" },
		})
	})
})

describe("SettingsView re-post merge", () => {
	it("shows another view's shared save and keeps it as the baseline", () => {
		const baseline = { terminalCommandDelay: 0, soundEnabled: false }
		const merged = mergeUneditedSettings({ ...baseline }, baseline, {
			terminalCommandDelay: 50,
			soundEnabled: false,
		})
		expect(merged.cached.terminalCommandDelay).toBe(50)
		expect(merged.baseline.terminalCommandDelay).toBe(50)
	})

	it("keeps the user's own edit of the same key", () => {
		const baseline = { terminalCommandDelay: 0 }
		const merged = mergeUneditedSettings({ terminalCommandDelay: 10 }, baseline, { terminalCommandDelay: 50 })
		expect(merged.cached.terminalCommandDelay).toBe(10)
		expect(getDirtySettings(merged.cached, merged.baseline)).toEqual({ terminalCommandDelay: 10 })
	})

	it("returns the same objects when nothing changed", () => {
		const cached = { soundEnabled: true }
		const baseline = { soundEnabled: false }
		const merged = mergeUneditedSettings(cached, baseline, { soundEnabled: false })
		expect(merged.cached).toBe(cached)
		expect(merged.baseline).toBe(baseline)
	})
})

describe("SettingsView dirty settings (multi-instance D6)", () => {
	const baseline = { soundEnabled: false, terminalCommandDelay: 0, alwaysAllowWrite: false, allowedCommands: ["ls"] }

	it("sends only the keys edited since the snapshot", () => {
		const dirty = getDirtySettings({ ...baseline, soundEnabled: true }, baseline)
		expect(dirty).toEqual({ soundEnabled: true })
	})

	it("does not undo an unrelated save made in another view", () => {
		// View B started editing before view A saved terminalCommandDelay = 50.
		const viewBEdited = { ...baseline, alwaysAllowWrite: true }
		const dirty = getDirtySettings(viewBEdited, baseline)
		expect(dirty).not.toHaveProperty("terminalCommandDelay")
		expect(dirty).toEqual({ alwaysAllowWrite: true })
	})

	it("compares arrays by value", () => {
		expect(getDirtySettings({ ...baseline, allowedCommands: ["ls"] }, baseline)).toEqual({})
		expect(getDirtySettings({ ...baseline, allowedCommands: ["ls", "git"] }, baseline)).toEqual({
			allowedCommands: ["ls", "git"],
		})
	})

	it("keeps the full payload shape for the builder", () => {
		expect(buildUpdatedSettings({})).toMatchObject({ allowedMaxRequests: null, allowedCommands: [] })
	})
})
