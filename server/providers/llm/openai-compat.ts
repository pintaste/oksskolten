import type OpenAI from 'openai'
import type { LLMProvider, LLMMessageParams, LLMStreamResult } from './provider.js'

export function toOpenAIMessages(params: LLMMessageParams): OpenAI.ChatCompletionMessageParam[] {
  const messages: OpenAI.ChatCompletionMessageParam[] = []
  if (params.systemInstruction) {
    messages.push({ role: 'system', content: params.systemInstruction })
  }
  for (const m of params.messages) {
    messages.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })
  }
  return messages
}

export async function createOpenAIMessage(
  client: OpenAI,
  params: LLMMessageParams,
): Promise<LLMStreamResult> {
  const response = await client.chat.completions.create({
    model: params.model,
    max_completion_tokens: params.maxTokens,
    messages: toOpenAIMessages(params),
  })
  return {
    text: response.choices[0]?.message?.content ?? '',
    inputTokens: response.usage?.prompt_tokens ?? 0,
    outputTokens: response.usage?.completion_tokens ?? 0,
  }
}

export async function streamOpenAIMessage(
  client: OpenAI,
  params: LLMMessageParams,
  onText: (delta: string) => void,
): Promise<LLMStreamResult> {
  const stream = await client.chat.completions.create({
    model: params.model,
    max_completion_tokens: params.maxTokens,
    messages: toOpenAIMessages(params),
    stream: true,
    stream_options: { include_usage: true },
  })

  let fullText = ''
  let inputTokens = 0
  let outputTokens = 0

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta?.content ?? ''
    if (delta) {
      fullText += delta
      onText(delta)
    }
    if (chunk.usage) {
      inputTokens = chunk.usage.prompt_tokens ?? inputTokens
      outputTokens = chunk.usage.completion_tokens ?? outputTokens
    }
  }

  return { text: fullText, inputTokens, outputTokens }
}

export function createOpenAICompatProvider(
  name: string,
  getClient: () => OpenAI,
  requireKey: () => void,
): LLMProvider {
  return {
    name,
    requireKey,
    createMessage: (params) => createOpenAIMessage(getClient(), params),
    streamMessage: (params, onText) => streamOpenAIMessage(getClient(), params, onText),
  }
}
