import { chatComplete } from "@/lib/ai/client";
import { getClassifyModel, isAiEnabled } from "@/lib/ai/env";
import {
  looksLikeAdminReport,
  mentionsAbortFlow,
  mentionsAmend,
  mentionsCancel,
  mentionsConfirm,
  mentionsNewOrder,
  mentionsOrderQuery,
  mentionsProduct,
} from "@/lib/chat/keywords";

/**
 * 多輪改單／取消流程中，對使用者回覆的語意分類。
 * 先用寬鬆關鍵字，再必要時用短分類模型，避免只認「不用了／確定」兩句。
 */
export type FlowReplyKind =
  | "abort"
  | "confirm"
  | "switch_cancel"
  | "switch_order"
  | "passthrough"
  | "content";

const SYSTEM = `你在判斷客人於「取消／更改訂單」對話中的這句回覆要怎麼處理。
只輸出 json：{"kind":"abort|confirm|switch_cancel|switch_order|passthrough|content"}
定義：
abort：不想改了、不取消了、算了、維持原樣、結束這個流程。
confirm：同意／確定執行目前這一步（取消或套用更改）。
switch_cancel：改口要取消整筆訂單（不是結束更改流程）。
switch_order：改口要新訂購／開表單。
passthrough：這句其實是查報表、問產品、查自己訂單進度、或完全無關，應離開改單流程改走一般客服。
content：仍在流程內，正在選編號或說明要改的內容。
只輸出 json 物件，不要說明。`;

function heuristicFlowReply(
  text: string,
  ctx: { kind: "cancel" | "amend"; step: string },
): FlowReplyKind {
  if (mentionsAbortFlow(text)) {
    return "abort";
  }
  if (mentionsNewOrder(text)) {
    return "switch_order";
  }
  if (mentionsCancel(text) && ctx.kind === "amend") {
    return "switch_cancel";
  }
  // 在「更改」流程說取消更改，不是取消訂單
  if (ctx.kind === "amend" && /取消\s*(更改|修改|改單)|不要\s*改/.test(text)) {
    return "abort";
  }
  if (looksLikeAdminReport(text) || mentionsOrderQuery(text)) {
    return "passthrough";
  }
  // 改單中突然問產品，且沒有改數量／地址語氣 → 離開流程
  if (
    mentionsProduct(text) &&
    !/(改|變成|改成|改為|數量|地址|電話|日期|原味|辣味|\d+\s*罐)/.test(text)
  ) {
    return "passthrough";
  }
  if (mentionsConfirm(text)) {
    return "confirm";
  }
  if (mentionsAmend(text) && ctx.step !== "change") {
    return "content";
  }
  return "content";
}

function parseKind(raw: string): FlowReplyKind | null {
  try {
    const value = (JSON.parse(raw) as { kind?: unknown }).kind;
    if (
      value === "abort" ||
      value === "confirm" ||
      value === "switch_cancel" ||
      value === "switch_order" ||
      value === "passthrough" ||
      value === "content"
    ) {
      return value;
    }
  } catch {
    // fallback
  }
  return null;
}

/**
 * 僅在關鍵字無法篤定時呼叫 AI（例如「不改訂單了」「先這樣」「好了」）。
 */
export async function interpretFlowReply(
  text: string,
  ctx: { kind: "cancel" | "amend"; step: string },
): Promise<FlowReplyKind> {
  const heuristic = heuristicFlowReply(text, ctx);
  // 關鍵字已能篤定的直接用，省延遲與費用
  if (
    heuristic === "abort" ||
    heuristic === "confirm" ||
    heuristic === "switch_cancel" ||
    heuristic === "switch_order" ||
    heuristic === "passthrough"
  ) {
    return heuristic;
  }

  if (!isAiEnabled()) {
    return heuristic;
  }

  // 短句或含否定／結束語氣時再問模型，避免漏掉口語中止
  const compact = text.replace(/\s+/g, "");
  const needsAi =
    compact.length <= 20 ||
    /不|算了|不用|放棄|維持|原樣|先這樣|沒事|好了|謝謝|先不要|不要/.test(text);

  if (!needsAi) {
    return heuristic;
  }

  try {
    const raw = await chatComplete({
      model: getClassifyModel(),
      messages: [
        { role: "system", content: SYSTEM },
        {
          role: "user",
          content: `目前流程：${ctx.kind}/${ctx.step}\n客人說：${text}`,
        },
      ],
      temperature: 0,
      maxTokens: 40,
      json: true,
      timeoutMs: 6_000,
    });
    return parseKind(raw) ?? heuristic;
  } catch (error) {
    console.error("flow reply interpret failed", error);
    return heuristic;
  }
}
