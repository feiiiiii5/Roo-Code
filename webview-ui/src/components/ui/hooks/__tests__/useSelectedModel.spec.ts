// npx vitest src/components/ui/hooks/__tests__/useSelectedModel.spec.ts

import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook } from "@testing-library/react"
import type { Mock } from "vitest"

import {
	ProviderSettings,
	ModelInfo,
	BEDROCK_1M_CONTEXT_MODEL_IDS,
	litellmDefaultModelInfo,
	openAiModelInfoSaneDefaults,
	minimaxDefaultModelId,
	minimaxModels,
	openRouterDefaultModelId,
	vscodeLlmModels,
	vscodeLlmDefaultModelId,
} from "@roo-code/types"

import { useSelectedModel } from "../useSelectedModel"
import { useRouterModels } from "../useRouterModels"
import { useOpenRouterModelProviders } from "../useOpenRouterModelProviders"

import { useVsCodeLmModels } from "../useVsCodeLmModels"

vi.mock("../useVsCodeLmModels")
vi.mock("../useRouterModels")
vi.mock("../useOpenRouterModelProviders")

const mockUseRouterModels = useRouterModels as Mock<typeof useRouterModels>
const mockUseOpenRouterModelProviders = useOpenRouterModelProviders as Mock<typeof useOpenRouterModelProviders>

const mockUseVsCodeLmModels = useVsCodeLmModels as Mock<typeof useVsCodeLmModels>

beforeEach(() => {
	mockUseVsCodeLmModels.mockReturnValue({ data: undefined, isLoading: false, isError: false } as any)
})

const createWrapper = () => {
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
			},
		},
	})
	return ({ children }: { children: React.ReactNode }) =>
		React.createElement(QueryClientProvider, { client: queryClient }, children)
}

describe("useSelectedModel", () => {
	describe("OpenRouter provider merging", () => {
		it("should merge base model info with specific provider info when both exist", () => {
			const baseModelInfo: ModelInfo = {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsImages: false,
				supportsPromptCache: false,
			}

			const specificProviderInfo: ModelInfo = {
				maxTokens: 8192, // Different value that should override
				contextWindow: 16384, // Different value that should override
				supportsImages: true, // Different value that should override
				supportsPromptCache: true, // Different value that should override
				inputPrice: 0.001,
				outputPrice: 0.002,
				description: "Provider-specific description",
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {
						"test-model": baseModelInfo,
					},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {
					"test-provider": specificProviderInfo,
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: "openrouter",
				openRouterModelId: "test-model",
				openRouterSpecificProvider: "test-provider",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("test-model")
			expect(result.current.info).toEqual({
				maxTokens: 8192, // From specific provider (overrides base)
				contextWindow: 16384, // From specific provider (overrides base)
				supportsImages: true, // From specific provider (overrides base)
				supportsPromptCache: true, // From specific provider (overrides base)
				inputPrice: 0.001,
				outputPrice: 0.002,
				description: "Provider-specific description",
			})
		})

		it("should fall back to default when configured model doesn't exist in available models", () => {
			const specificProviderInfo: ModelInfo = {
				maxTokens: 8192,
				contextWindow: 16384,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 0.001,
				outputPrice: 0.002,
				description: "Provider-specific description",
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {
						"anthropic/claude-sonnet-4.5": {
							maxTokens: 8192,
							contextWindow: 200_000,
							supportsImages: true,
							supportsPromptCache: true,
							inputPrice: 3.0,
							outputPrice: 15.0,
							cacheWritesPrice: 3.75,
							cacheReadsPrice: 0.3,
						},
					},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {
					"test-provider": specificProviderInfo,
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: "openrouter",
				openRouterModelId: "test-model", // This model doesn't exist in available models
				openRouterSpecificProvider: "test-provider",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// Should fall back to provider default since "test-model" doesn't exist
			expect(result.current.id).toBe("anthropic/claude-sonnet-4.5")
			// Should still use specific provider info for the default model if specified
			expect(result.current.info).toEqual({
				...{
					maxTokens: 8192,
					contextWindow: 200_000,
					supportsImages: true,
					supportsPromptCache: true,
					inputPrice: 3.0,
					outputPrice: 15.0,
					cacheWritesPrice: 3.75,
					cacheReadsPrice: 0.3,
				},
				...specificProviderInfo,
			})
		})

		it("should demonstrate the merging behavior validates the comment about missing fields", () => {
			const baseModelInfo: ModelInfo = {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsImages: false,
				supportsPromptCache: false,
				cacheWritesPrice: 0.1,
				cacheReadsPrice: 0.01,
			}

			const specificProviderInfo: Partial<ModelInfo> = {
				inputPrice: 0.001,
				outputPrice: 0.002,
				description: "Provider-specific description",
				maxTokens: 8192, // Override this one
				supportsImages: true, // Override this one
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {
						"test-model": baseModelInfo,
					},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: { "test-provider": specificProviderInfo as ModelInfo },
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: "openrouter",
				openRouterModelId: "test-model",
				openRouterSpecificProvider: "test-provider",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("test-model")
			expect(result.current.info).toEqual({
				// Fields from base model that provider doesn't have
				contextWindow: 8192, // From base (provider doesn't override)
				supportsPromptCache: false, // From base (provider doesn't override)
				cacheWritesPrice: 0.1, // From base (provider doesn't have)
				cacheReadsPrice: 0.01, // From base (provider doesn't have)

				// Fields overridden by provider
				maxTokens: 8192, // From provider (overrides base)
				supportsImages: true, // From provider (overrides base)

				// Fields only in provider
				inputPrice: 0.001, // From provider (base doesn't have)
				outputPrice: 0.002, // From provider (base doesn't have)
				description: "Provider-specific description", // From provider (base doesn't have)
			})
		})

		it("should use base model info when no specific provider is configured", () => {
			const baseModelInfo: ModelInfo = {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsImages: false,
				supportsPromptCache: false,
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: { "test-model": baseModelInfo },
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: "openrouter",
				openRouterModelId: "test-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("test-model")
			expect(result.current.info).toEqual(baseModelInfo)
		})

		it("should fall back to default when configured model and provider don't exist", () => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {
						"anthropic/claude-sonnet-4.5": {
							// Default model - using correct default model name
							maxTokens: 8192,
							contextWindow: 200_000,
							supportsImages: true,
							supportsPromptCache: true,
							inputPrice: 3.0,
							outputPrice: 15.0,
							cacheWritesPrice: 3.75,
							cacheReadsPrice: 0.3,
						},
					},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: "openrouter",
				openRouterModelId: "non-existent-model",
				openRouterSpecificProvider: "non-existent-provider",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// Should fall back to provider default since "non-existent-model" doesn't exist
			expect(result.current.id).toBe("anthropic/claude-sonnet-4.5")
			// Should use base model info since provider doesn't exist
			expect(result.current.info).toEqual({
				maxTokens: 8192,
				contextWindow: 200_000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3.0,
				outputPrice: 15.0,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
			})
		})
	})

	describe("loading and error states", () => {
		it("should set loading when router models are loading for the default OpenRouter provider", () => {
			mockUseRouterModels.mockReturnValue({
				data: undefined,
				isLoading: true,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(), { wrapper })

			expect(result.current.isLoading).toBe(true)
		})

		it("should set loading when OpenRouter provider metadata is loading for the default provider", () => {
			mockUseRouterModels.mockReturnValue({
				data: { openrouter: {}, requesty: {}, litellm: {} },
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: undefined,
				isLoading: true,
				isError: false,
			} as any)

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(), { wrapper })

			expect(result.current.isLoading).toBe(true)
		})

		it("should set error when router models error for the default OpenRouter provider", () => {
			mockUseRouterModels.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: true,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(), { wrapper })

			expect(result.current.isError).toBe(true)
		})
	})

	describe("default behavior", () => {
		it("should return OpenRouter default when no configuration is provided", () => {
			mockUseRouterModels.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(), { wrapper })

			expect(result.current.provider).toBe("openrouter")
			expect(result.current.id).toBe(openRouterDefaultModelId)
			expect(result.current.info).toBeUndefined()
		})
	})

	describe("anthropic provider with 1M context", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should apply 1M pricing tier for Claude Sonnet 4.6 when enabled", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "anthropic",
				apiModelId: "claude-sonnet-4-6",
				anthropicBeta1MContext: true,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("claude-sonnet-4-6")
			expect(result.current.info?.contextWindow).toBe(1_000_000)
			expect(result.current.info?.inputPrice).toBe(6.0)
			expect(result.current.info?.outputPrice).toBe(22.5)
		})
	})

	describe("bedrock provider with 1M context", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should enable 1M context window for Bedrock Claude Sonnet 4 when awsBedrock1MContext is true", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "bedrock",
				apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
				awsBedrock1MContext: true,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe(BEDROCK_1M_CONTEXT_MODEL_IDS[0])
			expect(result.current.info?.contextWindow).toBe(1_000_000)
		})

		it("should use default context window for Bedrock Claude Sonnet 4 when awsBedrock1MContext is false", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "bedrock",
				apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
				awsBedrock1MContext: false,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe(BEDROCK_1M_CONTEXT_MODEL_IDS[0])
			expect(result.current.info?.contextWindow).toBe(200_000)
		})

		it("should not affect context window for non-Claude Sonnet 4 Bedrock models", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "bedrock",
				apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
				awsBedrock1MContext: true,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0")
			expect(result.current.info?.contextWindow).toBe(200_000)
		})
	})

	describe("bedrock provider with custom ARN", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should enable supportsPromptCache for custom-arn model", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "bedrock",
				apiModelId: "custom-arn",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("custom-arn")
			expect(result.current.info?.supportsPromptCache).toBe(true)
		})

		it("should enable supportsImages for custom-arn model", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "bedrock",
				apiModelId: "custom-arn",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("custom-arn")
			expect(result.current.info?.supportsImages).toBe(true)
		})
	})

	describe("litellm provider", () => {
		beforeEach(() => {
			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should use litellmDefaultModelInfo as fallback when routerModels.litellm is empty", () => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: "litellm",
				litellmModelId: "some-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("litellm")
			// Should fall back to default model ID since "some-model" doesn't exist in empty litellm models
			expect(result.current.id).toBe("claude-3-7-sonnet-20250219")
			// Should use litellmDefaultModelInfo as fallback
			expect(result.current.info).toEqual(litellmDefaultModelInfo)
		})

		it("should use litellmDefaultModelInfo when selected model not found in routerModels", () => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {
						"existing-model": {
							maxTokens: 4096,
							contextWindow: 8192,
							supportsImages: false,
							supportsPromptCache: false,
						},
					},
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: "litellm",
				litellmModelId: "non-existing-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("litellm")
			// Falls back to default model ID
			expect(result.current.id).toBe("claude-3-7-sonnet-20250219")
			// Should use litellmDefaultModelInfo as fallback since default model also not in router models
			expect(result.current.info).toEqual(litellmDefaultModelInfo)
		})

		it("should return routerModels info when model exists", () => {
			const customModelInfo: ModelInfo = {
				maxTokens: 16384,
				contextWindow: 128000,
				supportsImages: true,
				supportsPromptCache: true,
				description: "Custom LiteLLM model",
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {
						"custom-model": customModelInfo,
					},
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: "litellm",
				litellmModelId: "custom-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("litellm")
			expect(result.current.id).toBe("custom-model")
			expect(result.current.info).toEqual(customModelInfo)
		})
	})

	describe("openai provider", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should use openAiModelInfoSaneDefaults when no custom model info is provided", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "openai",
				openAiModelId: "gpt-4o",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("openai")
			expect(result.current.id).toBe("gpt-4o")
			expect(result.current.info).toEqual(openAiModelInfoSaneDefaults)
		})

		it("should return custom model info when provided", () => {
			const customModelInfo: ModelInfo = {
				maxTokens: 16384,
				contextWindow: 128000,
				supportsImages: true,
				supportsPromptCache: false,
				inputPrice: 0.01,
				outputPrice: 0.03,
				description: "Custom OpenAI-compatible model",
			}

			const apiConfiguration: ProviderSettings = {
				apiProvider: "openai",
				openAiModelId: "custom-model",
				openAiCustomModelInfo: customModelInfo,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("openai")
			expect(result.current.id).toBe("custom-model")
			expect(result.current.info).toEqual(customModelInfo)
		})

		it("should return custom model info as-is", () => {
			const customModelInfo: ModelInfo = {
				maxTokens: 8192,
				contextWindow: 32000,
				supportsImages: false,
				supportsPromptCache: false,
			}

			const apiConfiguration: ProviderSettings = {
				apiProvider: "openai",
				openAiModelId: "custom-model-no-tools",
				openAiCustomModelInfo: customModelInfo,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("openai")
			expect(result.current.id).toBe("custom-model-no-tools")
			expect(result.current.info).toEqual(customModelInfo)
		})
	})

	describe("minimax provider", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should return default minimax model when no custom model is specified", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "minimax",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("minimax")
			expect(result.current.id).toBe(minimaxDefaultModelId)
			expect(result.current.info).toEqual(minimaxModels[minimaxDefaultModelId])
		})

		it("should use custom model ID and info when model exists in minimaxModels", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "minimax",
				apiModelId: "MiniMax-M2.7",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("minimax")
			expect(result.current.id).toBe("MiniMax-M2.7")
			expect(result.current.info).toEqual(minimaxModels["MiniMax-M2.7"])
		})
	})

	describe("vscode-lm provider", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue({
				data: { openrouter: {}, requesty: {}, litellm: {} },
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("resolves a listed family's contextWindow to its maxInputTokens (the value the gate uses)", () => {
			const listedFamily = vscodeLlmDefaultModelId
			const apiConfiguration: ProviderSettings = {
				apiProvider: "vscode-lm",
				vsCodeLmModelSelector: { vendor: "copilot", family: listedFamily },
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("vscode-lm")
			expect(result.current.id).toBe(`copilot/${listedFamily}`)
			expect(result.current.info?.contextWindow).toBe(vscodeLlmModels[listedFamily].maxInputTokens)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it.each([
			["gpt-6-astra", 266789],
			["grok-4.5", 199783],
			["grok-4.6", 199784],
			["gemini-3.7-flash", 935783],
			["gemini-3.8-flash", 955113],
			["claude-opus-5", 680456],
			["gemini-3.6-flash", 935785],
			["gemini-4-neon", 897718],
			["gemini-4-hydrogen", 897719],
			["gemini-4-carbon", 899900],
			["gpt-6.2-astra", 271119],
			["gpt-6.2-sol", 271119],
			["gpt-6.3-astra", 271119],
			["gpt-5.6-sol-daybreak-blue", 271118],
			["gpt-6-luna-daybreak-blue", 270560],
			["gpt-6-sol-daybreak-blue", 270559],
			["claude-sonnet-5", 659034],
			["gpt-5.6-luna", 196967],
			["gpt-5.6-sol", 271118],
		])("feeds the gauge %s's static maxInputTokens", (family, expected) => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "vscode-lm",
				vsCodeLmModelSelector: { vendor: "copilot", family },
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// The gauge denominator and the condense gate must read the SAME static row, otherwise the
			// bar fills at a different point than the one that triggers condensing.
			expect(result.current.info?.contextWindow).toBe(expected)
			expect(result.current.info?.contextWindow).toBe(
				vscodeLlmModels[family as keyof typeof vscodeLlmModels].maxInputTokens,
			)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it.each([
			["copilot", 871793],
			["copilotcli", 167790],
			[undefined, 167790],
		] as const)("feeds the Fable 5.2 gauge for selector vendor %s", (vendor, expected) => {
			const selector = { vendor, family: "claude-fable-5.2", id: "claude-fable-5.2" }
			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: "vscode-lm", vsCodeLmModelSelector: selector }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.info?.contextWindow).toBe(expected)
			expect(result.current.id).toBe(`${vendor}/claude-fable-5.2`)
			expect(selector).toEqual({ vendor, family: "claude-fable-5.2", id: "claude-fable-5.2" })
		})

		it.each([
			["copilot", undefined, 871793],
			["copilotcli", undefined, 167790],
			[undefined, "copilot", 871793],
			[undefined, "copilotcli", 167790],
			[undefined, undefined, 167790],
		] as const)(
			"feeds the Fable 5.2 gauge with live vendor %s and selector vendor %s",
			(liveVendor, selectorVendor, expected) => {
				mockUseVsCodeLmModels.mockReturnValue({
					data: [{ id: "claude-fable-5.2", family: "claude-fable-5.2", vendor: liveVendor }],
				} as any)
				const { result } = renderHook(
					() =>
						useSelectedModel({
							apiProvider: "vscode-lm",
							vsCodeLmModelSelector: {
								id: "claude-fable-5.2",
								vendor: selectorVendor,
								family: selectorVendor ? "claude-fable-5.2" : undefined,
							},
						}),
					{ wrapper: createWrapper() },
				)

				expect(result.current.info?.contextWindow).toBe(expected)
			},
		)

		it("resolves a non-Fable family from the live model when the selector names only an id", () => {
			mockUseVsCodeLmModels.mockReturnValue({
				data: [{ id: "gemini-3.8-flash", family: "gemini-3.8-flash", vendor: "copilotcli" }],
			} as any)
			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: "vscode-lm", vsCodeLmModelSelector: { id: "gemini-3.8-flash" } }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.info?.contextWindow).toBe(955113)
		})

		it("reads the same row regardless of the user-selected vendor", () => {
			const wrapper = createWrapper()
			const forVendor = (vendor: string) =>
				renderHook(
					() =>
						useSelectedModel({
							apiProvider: "vscode-lm",
							vsCodeLmModelSelector: { vendor, family: "gemini-3.8-flash" },
						} as ProviderSettings),
					{ wrapper },
				).result.current

			// Vendor only affects the display id; the window lookup is family-keyed.
			expect(forVendor("copilot").info?.contextWindow).toBe(955113)
			expect(forVendor("some-other-vendor").info?.contextWindow).toBe(955113)
			expect(forVendor("some-other-vendor").id).toBe("some-other-vendor/gemini-3.8-flash")
		})

		it("does not inherit image support from an image-capable static family", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "vscode-lm",
				vsCodeLmModelSelector: { vendor: "copilot", family: "claude-sonnet-4.5" },
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(vscodeLlmModels["claude-sonnet-4.5"].supportsImages).toBe(true)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it("does not inherit image rejection from an image-incapable static family", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "vscode-lm",
				vsCodeLmModelSelector: { vendor: "copilot", family: "gpt-4o-mini" },
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it("falls back to the default model's window for an unlisted family (NOT 128000)", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: "vscode-lm",
				vsCodeLmModelSelector: { vendor: "copilot", family: "totally-unknown-family" },
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe("vscode-lm")
			// An unlisted family must not silently collapse to the 128K openAiModelInfoSaneDefaults window,
			// which would diverge from the gate and break the context bar / auto-condense.
			expect(result.current.info?.contextWindow).not.toBe(128000)
			expect(result.current.info?.contextWindow).toBe(vscodeLlmModels[vscodeLlmDefaultModelId].maxInputTokens)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		const liveModel = {
			id: "live-model",
			vendor: "other-vendor",
			family: "unlisted-family",
			version: "1",
			name: "Live model",
			maxInputTokens: 12345,
			supportsImages: true,
		}

		it.each([true, false, undefined])(
			"uses the unique live capability %s and preserves fork budgets",
			(supportsImages) => {
				mockUseVsCodeLmModels.mockReturnValue({ data: [{ ...liveModel, supportsImages }] } as any)
				const { result } = renderHook(
					() => useSelectedModel({ apiProvider: "vscode-lm", vsCodeLmModelSelector: liveModel }),
					{ wrapper: createWrapper() },
				)

				expect(result.current.info?.supportsImages).toBe(supportsImages)
				expect(result.current.info?.contextWindow).toBe(vscodeLlmModels[vscodeLlmDefaultModelId].maxInputTokens)
				expect(result.current.info?.maxTokens).toBe(openAiModelInfoSaneDefaults.maxTokens)
				expect(mockUseVsCodeLmModels).toHaveBeenCalledWith(true)
			},
		)

		it.each(["id", "vendor", "family", "version"] as const)("requires the specified %s to match", (field) => {
			mockUseVsCodeLmModels.mockReturnValue({ data: [liveModel] } as any)
			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: "vscode-lm",
						vsCodeLmModelSelector: { ...liveModel, [field]: "different" },
					}),
				{ wrapper: createWrapper() },
			)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it.each(["id", "vendor", "family", "version"] as const)("allows selection by %s alone", (field) => {
			mockUseVsCodeLmModels.mockReturnValue({ data: [liveModel] } as any)
			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: "vscode-lm",
						vsCodeLmModelSelector: { [field]: liveModel[field] },
					}),
				{ wrapper: createWrapper() },
			)
			expect(result.current.info?.supportsImages).toBe(true)
		})

		it.each([true, false])("rejects ambiguous matches regardless of listing order (%s first)", (firstSupport) => {
			mockUseVsCodeLmModels.mockReturnValue({
				data: [
					{ ...liveModel, supportsImages: firstSupport },
					{ ...liveModel, id: "second-model", supportsImages: !firstSupport },
				],
			} as any)
			const { result } = renderHook(
				() =>
					useSelectedModel({ apiProvider: "vscode-lm", vsCodeLmModelSelector: { family: liveModel.family } }),
				{ wrapper: createWrapper() },
			)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it("uses id and version to disambiguate entries sharing vendor and family", () => {
			mockUseVsCodeLmModels.mockReturnValue({
				data: [{ ...liveModel, id: "older-model", version: "0", supportsImages: false }, liveModel],
			} as any)
			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: "vscode-lm", vsCodeLmModelSelector: liveModel }),
				{ wrapper: createWrapper() },
			)
			expect(result.current.info?.supportsImages).toBe(true)
		})

		it("keeps capability unknown before selection even with one discovered model", () => {
			mockUseVsCodeLmModels.mockReturnValue({ data: [liveModel] } as any)
			const { result } = renderHook(() => useSelectedModel({ apiProvider: "vscode-lm" }), {
				wrapper: createWrapper(),
			})
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it("updates capability when the selection changes without another discovery", () => {
			mockUseVsCodeLmModels.mockReturnValue({
				data: [liveModel, { ...liveModel, id: "text-model", supportsImages: false }],
			} as any)
			const { result, rerender } = renderHook(
				({ id }) => useSelectedModel({ apiProvider: "vscode-lm", vsCodeLmModelSelector: { id } }),
				{ initialProps: { id: liveModel.id }, wrapper: createWrapper() },
			)
			expect(result.current.info?.supportsImages).toBe(true)
			rerender({ id: "text-model" })
			expect(result.current.info?.supportsImages).toBe(false)
			rerender({ id: "missing" })
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it("ignores nonboolean discovery capability", () => {
			mockUseVsCodeLmModels.mockReturnValue({ data: [{ ...liveModel, supportsImages: "true" }] } as any)
			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: "vscode-lm", vsCodeLmModelSelector: liveModel }),
				{ wrapper: createWrapper() },
			)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it("does not wait for discovery to expose the text-only model budget", () => {
			mockUseVsCodeLmModels.mockReturnValue({ data: undefined, isLoading: true, isError: false } as any)
			const { result } = renderHook(() => useSelectedModel({ apiProvider: "vscode-lm" }), {
				wrapper: createWrapper(),
			})
			expect(result.current.info?.contextWindow).toBe(vscodeLlmModels[vscodeLlmDefaultModelId].maxInputTokens)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})
	})
})
