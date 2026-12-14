import type { Order } from "@prisma/client";
import { getPrisma } from "@/lib/db/prisma";
import { parseFlowJson, type OrderFlow } from "@/lib/chat/flow";
import { interpretFlowReply } from "@/lib/chat/flow-intent";
import { updateConversation } from "@/lib/chat/conversation";
import {
  mentionsAbortFlow,
  mentionsAmend,
  mentionsCancel,
  mentionsConfirm,
  mentionsNewOrder,
  parseListIndex,
} from "@/lib/chat/keywords";
import { formatOrderCard } from "@/lib/order/format";
import { toDateOnlyUtc } from "@/lib/order/dates";
import {
  applyPatch,
  describePatch,
  parseOrderPatchResult,
  type OrderPatch,
} from "@/lib/order/patch";
import { notifyOrderChanged } from "@/lib/line/notify-order";

const NO_DB = "資料庫暫時無法使用，改單請稍後再試，或直接傳「訂購」重新下單。";
const NO_ORDERS = "目前沒有查到你名下已成立的訂單。若要新訂購，請傳「訂購」。";
const ABORTED = "好的，這次先不改訂單。之後若要取消或更改，隨時跟我說。";
const ABORTED_CANCEL = "好的，訂單先保留、不取消。之後若要取消或更改，隨時跟我說。";

async function activeOrders(lineUserId: string): Promise<Order[]> {
  const prisma = getPrisma();
  if (!prisma) {
    return [];
  }
  return prisma.order.findMany({
    where: { lineUserId, status: "confirmed" },
    orderBy: { createdAt: "desc" },
    take: 10,
  });
}

async function orderById(id: string, lineUserId: string): Promise<Order | null> {
  const prisma = getPrisma();
  if (!prisma) {
    return null;
  }
  return prisma.order.findFirst({
    where: { id, lineUserId, status: "confirmed" },
  });
}

async function setFlow(key: string, flow: OrderFlow | null, lastIntent: string): Promise<void> {
  await updateConversation(key, {
    lastIntent,
    smalltalkTurns: 0,
    closedAt: null,
    flowJson: flow ? JSON.stringify(flow) : null,
  });
}

function listText(orders: Order[], kind: "cancel" | "amend"): string {
  const heading =
    kind === "cancel"
      ? "這是你目前已成立的訂單。請回覆編號（例如 1）告訴我要取消哪一筆；若都不取消，請回「不用了」或「不取消了」。"
      : "這是你目前已成立的訂單。請回覆編號（例如 1）告訴我要更改哪一筆；若都不改，請回「不用了」或「不改了」。";
  const cards = orders.map((order, index) => formatOrderCard(order, index + 1)).join("\n\n");
  return `${heading}\n\n${cards}`;
}

async function startKind(
  conversationKey: string,
  lineUserId: string,
  kind: "cancel" | "amend",
): Promise<string> {
  const prisma = getPrisma();
  if (!prisma) {
    return NO_DB;
  }
  const orders = await activeOrders(lineUserId);
  if (orders.length === 0) {
    await setFlow(conversationKey, null, kind);
    return NO_ORDERS;
  }
  if (orders.length === 1) {
    const order = orders[0];
    if (kind === "cancel") {
      await setFlow(
        conversationKey,
        { speakerId: lineUserId, kind: "cancel", step: "confirm", orderId: order.id },
        "cancel",
      );
      return `請確認是否取消這一筆：\n\n${formatOrderCard(order)}\n\n確定取消請回「確定」；要保留請回「不用了」或「不取消了」。`;
    }
    await setFlow(
      conversationKey,
      { speakerId: lineUserId, kind: "amend", step: "change", orderId: order.id },
      "amend",
    );
    return `目前這一筆訂單如下：\n\n${formatOrderCard(order)}\n\n請告訴我要改哪些內容（例如：原味改成 2 罐、地址改為……）。若不用改，請回「不用了」或「不改了」。`;
  }
  await setFlow(
    conversationKey,
    {
      speakerId: lineUserId,
      kind,
      step: "pick",
      orderIds: orders.map((order) => order.id),
    },
    kind,
  );
  return listText(orders, kind);
}

async function pickOrder(
  conversationKey: string,
  lineUserId: string,
  text: string,
  flow: Extract<OrderFlow, { step: "pick" }>,
): Promise<string> {
  const index = parseListIndex(text, flow.orderIds.length);
  if (index === null) {
    return `請回覆 1 到 ${flow.orderIds.length} 的編號；若要結束請回「不用了」或「不改了」。`;
  }
  const order = await orderById(flow.orderIds[index], lineUserId);
  if (!order) {
    await setFlow(conversationKey, null, flow.kind);
    return "找不到這一筆訂單，可能已取消。請再說一次「取消訂購」或「更改訂購」。";
  }
  if (flow.kind === "cancel") {
    await setFlow(
      conversationKey,
      { speakerId: lineUserId, kind: "cancel", step: "confirm", orderId: order.id },
      "cancel",
    );
    return `請確認是否取消：\n\n${formatOrderCard(order)}\n\n確定請回「確定」；要保留請回「不用了」或「不取消了」。`;
  }
  await setFlow(
    conversationKey,
    { speakerId: lineUserId, kind: "amend", step: "change", orderId: order.id },
    "amend",
  );
  return `要改的是這一筆：\n\n${formatOrderCard(order)}\n\n請說明要改的內容；若不用改，請回「不改了」。`;
}

async function confirmCancel(
  conversationKey: string,
  lineUserId: string,
  text: string,
  orderId: string,
): Promise<string> {
  if (!mentionsConfirm(text) && !mentionsCancel(text)) {
    return "不好意思跟您確認一下：若確定要取消這一筆，請回「確定」；若要保留訂單，請回「不用了」或「不取消了」。";
  }
  const prisma = getPrisma();
  if (!prisma) {
    return NO_DB;
  }
  const order = await orderById(orderId, lineUserId);
  if (!order) {
    await setFlow(conversationKey, null, "cancel");
    return "這一筆已不存在或已取消。";
  }
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: { status: "cancelled" },
  });
  await setFlow(conversationKey, null, "cancel_done");
  await notifyOrderChanged(updated, "cancelled");
  return `已取消訂單 ${order.id.slice(-6)}。資料庫已更新。若要重新訂購，請傳「訂購」。`;
}

async function collectPatch(
  conversationKey: string,
  lineUserId: string,
  text: string,
  orderId: string,
): Promise<string | { abort: true }> {
  const order = await orderById(orderId, lineUserId);
  if (!order) {
    await setFlow(conversationKey, null, "amend");
    return "這一筆已不存在或已取消。";
  }
  const parsed = await parseOrderPatchResult(text);
  if (parsed.kind === "abort") {
    return { abort: true };
  }
  if (parsed.kind === "unclear") {
    return "不好意思，我想先跟您確認：請問是要改數量、地址、電話，還是訂購日期呢？例如可以說「辣味改 3 罐」或「地址改為台中市……」。若這次不用改了，回「不改了」即可。";
  }
  const patch = parsed.patch;
  const applied = applyPatch(order, patch);
  if (!applied.ok) {
    return `這次無法更改，原因：\n${applied.reasons.map((reason) => `・${reason}`).join("\n")}\n訂單尚未更動，請再說明一次；或回「不改了」結束。`;
  }
  await setFlow(
    conversationKey,
    {
      speakerId: lineUserId,
      kind: "amend",
      step: "confirm",
      orderId,
      patch: patch as Record<string, unknown>,
    },
    "amend",
  );
  return `將做這些更改：\n${describePatch(patch)}\n\n確定請回「確定」；要重說請直接再傳一次更改內容；放棄請回「不改了」。`;
}

async function confirmAmend(
  conversationKey: string,
  lineUserId: string,
  text: string,
  orderId: string,
  patchRecord: Record<string, unknown>,
): Promise<string | { abort: true }> {
  if (mentionsAmend(text) || /原味|辣味|地址|電話|日期/.test(text)) {
    const again = await collectPatch(conversationKey, lineUserId, text, orderId);
    if (typeof again === "object") {
      return again;
    }
    return again;
  }
  if (!mentionsConfirm(text)) {
    return "不好意思確認一下：若同意剛才的更改，請回「確定」；若要重說更改內容請直接再傳一次；若不用改了請回「不改了」。";
  }
  const prisma = getPrisma();
  if (!prisma) {
    return NO_DB;
  }
  const order = await orderById(orderId, lineUserId);
  if (!order) {
    await setFlow(conversationKey, null, "amend");
    return "這一筆已不存在或已取消。";
  }
  const patch = patchRecord as OrderPatch;
  const applied = applyPatch(order, patch);
  if (!applied.ok) {
    return `無法寫入：\n${applied.reasons.map((reason) => `・${reason}`).join("\n")}`;
  }
  const next = applied.next;
  const updated = await prisma.order.update({
    where: { id: order.id },
    data: {
      name: next.name,
      phone: next.phone,
      orderDate: toDateOnlyUtc(next.orderDate),
      orderItem: next.orderItem,
      plainQty: next.plainQty,
      spicyQty: next.spicyQty,
      address: next.address,
      notes: next.notes,
    },
  });
  await setFlow(conversationKey, null, "amend_done");
  await notifyOrderChanged(updated, "updated");
  return `訂單已更新：\n\n${formatOrderCard(updated)}`;
}

export async function startOrderFlow(
  conversationKey: string,
  lineUserId: string,
  kind: "cancel" | "amend",
): Promise<string> {
  return startKind(conversationKey, lineUserId, kind);
}

/** 客人查「我的訂單／進度」：列出本人已成立訂單，而非只回 FAQ。 */
export async function describeMyOrders(lineUserId: string): Promise<string> {
  const prisma = getPrisma();
  if (!prisma) {
    return NO_DB;
  }
  const orders = await activeOrders(lineUserId);
  if (orders.length === 0) {
    return "目前沒有查到你名下已成立的訂單。若要訂購請傳「訂購」；若剛才有下單但沒看到，請稍後再查一次。";
  }
  const cards = orders.map((order, index) => formatOrderCard(order, index + 1)).join("\n\n");
  return `這是你目前已成立的訂單：\n\n${cards}\n\n若要更改請傳「更改訂購」；要取消請傳「取消訂購」。`;
}

export type FlowContinue =
  | { action: "reply"; text: string }
  | { action: "passthrough" }
  | { action: "ignore" };

export async function continueOrderFlow(
  conversationKey: string,
  lineUserId: string,
  text: string,
  flowJson: string | null,
): Promise<FlowContinue> {
  const flow = parseFlowJson(flowJson);
  if (!flow) {
    return { action: "passthrough" };
  }
  if (flow.speakerId !== lineUserId) {
    if (mentionsNewOrder(text) || mentionsCancel(text) || mentionsAmend(text)) {
      return { action: "passthrough" };
    }
    return { action: "ignore" };
  }

  // 先做語意分流，避免只認少數固定句而卡在流程裡
  const replyKind = await interpretFlowReply(text, {
    kind: flow.kind,
    step: flow.step,
  });

  if (replyKind === "abort" || mentionsAbortFlow(text)) {
    await setFlow(conversationKey, null, "flow_aborted");
    return {
      action: "reply",
      text: flow.kind === "cancel" ? ABORTED_CANCEL : ABORTED,
    };
  }
  if (replyKind === "passthrough") {
    await setFlow(conversationKey, null, "flow_passthrough");
    return { action: "passthrough" };
  }
  if (replyKind === "switch_order" || mentionsNewOrder(text)) {
    await setFlow(conversationKey, null, "flow_aborted");
    return { action: "passthrough" };
  }
  if (replyKind === "switch_cancel" || (mentionsCancel(text) && flow.kind === "amend")) {
    return { action: "reply", text: await startKind(conversationKey, lineUserId, "cancel") };
  }

  if (flow.step === "pick") {
    return { action: "reply", text: await pickOrder(conversationKey, lineUserId, text, flow) };
  }
  if (flow.kind === "cancel" && flow.step === "confirm") {
    if (replyKind === "confirm" || mentionsConfirm(text) || mentionsCancel(text)) {
      return {
        action: "reply",
        text: await confirmCancel(conversationKey, lineUserId, "確定", flow.orderId),
      };
    }
    return {
      action: "reply",
      text: await confirmCancel(conversationKey, lineUserId, text, flow.orderId),
    };
  }
  if (flow.kind === "amend" && flow.step === "change") {
    const result = await collectPatch(conversationKey, lineUserId, text, flow.orderId);
    if (typeof result === "object") {
      await setFlow(conversationKey, null, "flow_aborted");
      return { action: "reply", text: ABORTED };
    }
    return { action: "reply", text: result };
  }
  if (flow.kind === "amend" && flow.step === "confirm") {
    const result = await confirmAmend(
      conversationKey,
      lineUserId,
      replyKind === "confirm" ? "確定" : text,
      flow.orderId,
      flow.patch,
    );
    if (typeof result === "object") {
      await setFlow(conversationKey, null, "flow_aborted");
      return { action: "reply", text: ABORTED };
    }
    return { action: "reply", text: result };
  }
  return { action: "passthrough" };
}
