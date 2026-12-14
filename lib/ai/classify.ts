import { chatComplete, type AiMessage } from "@/lib/ai/client";
import { getClassifyModel, isAiEnabled } from "@/lib/ai/env";
import {
  mentionsAmend,
  mentionsCancel,
  mentionsNewOrder,
  mentionsOrderQuery,
  mentionsProduct,
} from "@/lib/chat/keywords";

export type Intent = "order" | "product" | "smalltalk" | "cancel" | "amend" | "unclear";

export type ClassifiedIntent = {
  intent: Intent;
  /** low → 必須走反問確認，不可硬開流程 */
  confidence: "high" | "low";
};

const SYSTEM = `你是台灣手工豆腐乳賣家「我的自然生活」的訊息分類器。
依客人「真正想做的事」分類（看意圖與語境，不要死盯固定句型）。
intent 可為：
cancel：要取消／不要了已成立的訂單。
amend：要更改已成立訂單的數量、地址、日期、電話、口味等。
order：想要新訂購、下單、買、詢問怎麼買、或只要開訂購表單。
product：在問產品或交易資訊（成分、口味、價格、運費、宅配、保存、出貨），不是查自己訂單列表。
smalltalk：寒暄、閒聊、天氣、心情、道謝、明顯與店務無關。
unclear：句子含糊、可能有多種店務意圖、或你沒把握（寧可 unclear，也不要猜錯去開取消／改單／下單）。
confidence：high（很有把握）或 low（不太確定）。只要有一點猶豫就用 low，並考慮 intent=unclear。
注意：「不改了／不改訂單了／不用了」若語境是結束更改，不是 amend。
「我的訂單／查訂單」屬查進度，不是 order；此分類器若看到查訂單可標 product 或 unclear，系統另有查單處理。
只輸出 json：{"intent":"cancel|amend|order|product|smalltalk|unclear","confidence":"high|low"}。`;

function looksAmbiguous(text: string): boolean {
  const t = text.replace(/\s+/g, "");
  if (t.length <= 1) {
    return true;
  }
  if (/^[?？。.!！~～…]+$/.test(t)) {
    return true;
  }
  // 過短又無明確店務關鍵字
  if (
    t.length <= 4 &&
    !mentionsCancel(text) &&
    !mentionsAmend(text) &&
    !mentionsNewOrder(text) &&
    !mentionsOrderQuery(text) &&
    !mentionsProduct(text)
  ) {
    return true;
  }
  return false;
}

function heuristicIntent(text: string): ClassifiedIntent {
  if (mentionsCancel(text)) {
    return { intent: "cancel", confidence: "high" };
  }
  if (mentionsAmend(text)) {
    return { intent: "amend", confidence: "high" };
  }
  if (mentionsNewOrder(text)) {
    return { intent: "order", confidence: "high" };
  }
  if (mentionsOrderQuery(text)) {
    return { intent: "product", confidence: "high" };
  }
  if (mentionsProduct(text)) {
    return { intent: "product", confidence: "high" };
  }
  if (looksAmbiguous(text)) {
    return { intent: "unclear", confidence: "low" };
  }
  return { intent: "smalltalk", confidence: "high" };
}

function parseClassified(raw: string): ClassifiedIntent | null {
  try {
    const data = JSON.parse(raw) as { intent?: unknown; confidence?: unknown };
    const intent = data.intent;
    const confidence = data.confidence === "low" ? "low" : "high";
    if (
      intent === "order" ||
      intent === "product" ||
      intent === "smalltalk" ||
      intent === "cancel" ||
      intent === "amend" ||
      intent === "unclear"
    ) {
      return { intent, confidence };
    }
  } catch {
    // fallback
  }
  return null;
}

/**
 * 分類客人意圖。不確定時會回 unclear 或 confidence=low，呼叫端應反問確認。
 */
export async function classifyIntentDetailed(
  text: string,
  history: AiMessage[] = [],
): Promise<ClassifiedIntent> {
  if (mentionsCancel(text)) {
    return { intent: "cancel", confidence: "high" };
  }
  if (mentionsAmend(text)) {
    return { intent: "amend", confidence: "high" };
  }
  if (mentionsNewOrder(text)) {
    return { intent: "order", confidence: "high" };
  }
  if (mentionsOrderQuery(text)) {
    return { intent: "product", confidence: "high" };
  }
  if (!isAiEnabled()) {
    return heuristicIntent(text);
  }

  try {
    const raw = await chatComplete({
      model: getClassifyModel(),
      messages: [
        { role: "system", content: SYSTEM },
        ...history.slice(-4),
        { role: "user", content: text },
      ],
      temperature: 0,
      maxTokens: 60,
      json: true,
      timeoutMs: 8_000,
    });
    const parsed = parseClassified(raw) ?? heuristicIntent(text);
    // 關鍵字沒命中、模型卻硬開高風險流程且信心低 → 改反問
    if (
      parsed.confidence === "low" &&
      (parsed.intent === "cancel" || parsed.intent === "amend" || parsed.intent === "order")
    ) {
      return { intent: "unclear", confidence: "low" };
    }
    if (parsed.intent === "unclear") {
      return { intent: "unclear", confidence: "low" };
    }
    return parsed;
  } catch (error) {
    console.error("intent classify failed", error);
    return heuristicIntent(text);
  }
}

/** 相容舊呼叫：只回 intent 字串。 */
export async function classifyIntent(
  text: string,
  history: AiMessage[] = [],
): Promise<Intent> {
  return (await classifyIntentDetailed(text, history)).intent;
}
