import { chatComplete, type AiMessage } from "@/lib/ai/client";
import { getChatModel, isAiEnabled, isWebSearchEnabled } from "@/lib/ai/env";
import { loadFaq } from "@/lib/ai/faq";
import {
  clarifySystemPrompt,
  productSystemPrompt,
  smalltalkSystemPrompt,
} from "@/lib/ai/persona";
import { answerWithWebSearch } from "@/lib/ai/responses";
import { isGeneralKnowledgeQuestion, isShopSpecQuestion } from "@/lib/chat/keywords";
import {
  AI_UNAVAILABLE_MESSAGE,
  CLARIFY_FALLBACK_MESSAGE,
  SMALLTALK_TURN_LIMIT,
} from "@/lib/chat/policy";

const MAX_REPLY_CHARS = 220;

function trimReply(text: string): string {
  const single = text.replace(/\s*\n\s*/g, " ").trim();
  return single.length > MAX_REPLY_CHARS ? `${single.slice(0, MAX_REPLY_CHARS)}…` : single;
}

async function generate(system: string, history: AiMessage[], text: string): Promise<string> {
  const raw = await chatComplete({
    model: getChatModel(),
    messages: [
      { role: "system", content: system },
      ...history.slice(-8),
      { role: "user", content: text },
    ],
    temperature: 0.6,
    maxTokens: 300,
    timeoutMs: 15_000,
  });
  return trimReply(raw);
}

/** 規格題只走 FAQ；一般知識才走 /responses 搜尋，失敗再退回 FAQ。 */
export async function answerProductQuestion(
  text: string,
  history: AiMessage[],
): Promise<string> {
  if (!isAiEnabled()) {
    return AI_UNAVAILABLE_MESSAGE;
  }

  const faq = await loadFaq();
  const allowSearch =
    isWebSearchEnabled() && isGeneralKnowledgeQuestion(text) && !isShopSpecQuestion(text);

  if (allowSearch) {
    try {
      const answer = await answerWithWebSearch({
        model: getChatModel(),
        instructions: productSystemPrompt(faq, true),
        history: history.slice(-8),
        text,
      });
      return trimReply(answer.text);
    } catch (error) {
      console.error("web search answer failed, falling back to faq only", error);
    }
  }

  try {
    return await generate(productSystemPrompt(faq), history, text);
  } catch (error) {
    console.error("product answer failed", error);
    return AI_UNAVAILABLE_MESSAGE;
  }
}

export async function answerSmalltalk(
  text: string,
  history: AiMessage[],
  turnsUsed: number,
): Promise<string> {
  if (!isAiEnabled()) {
    return AI_UNAVAILABLE_MESSAGE;
  }
  try {
    return await generate(
      smalltalkSystemPrompt(turnsUsed, SMALLTALK_TURN_LIMIT),
      history,
      text,
    );
  } catch (error) {
    console.error("smalltalk reply failed", error);
    return AI_UNAVAILABLE_MESSAGE;
  }
}

/** 意圖不清：禮貌反問並教正確問法／導向訂購。 */
export async function answerUnclear(
  text: string,
  history: AiMessage[],
): Promise<string> {
  if (!isAiEnabled()) {
    return CLARIFY_FALLBACK_MESSAGE;
  }
  try {
    return await generate(clarifySystemPrompt(), history, text);
  } catch (error) {
    console.error("clarify reply failed", error);
    return CLARIFY_FALLBACK_MESSAGE;
  }
}
