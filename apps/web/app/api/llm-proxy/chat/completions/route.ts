import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { MODELS } from "@/lib/llm";
import { canAffordWork } from "@/lib/billing";
import {
  verifyCoderToken,
  coderTokensUsed,
  recordCoderUsage,
  estimateTokens,
  costForTokens,
  effectiveTaskTokenCap,
  CODER_MAX_COMPLETION_TOKENS,
} from "@/lib/coderProxy";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * Server-side LLM proxy for the in-container coding agent.
 *
 * The container never sees the real Together key: it authenticates with a
 * short-lived per-task token (minted by produceCoding), and this route is the
 * only place the provider key is attached. Every call is scoped to one live
 * coding task, clamped in size, and metered against the user's Work quota.
 */

const TOGETHER_URL = "https://api.together.xyz/v1/chat/completions";
const TERMINAL_STATUSES = new Set(["completed", "partially_completed", "failed", "cancelled"]);

function errorBody(message: string, type = "invalid_request_error") {
  return { error: { message, type } };
}

/** Approximate size of the prompt: message text, tool-call payloads, and tool
 *  schemas (the provider bills schema tokens too). */
function promptChars(body: any): number {
  let n = 0;
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    if (typeof m?.content === "string") n += m.content.length;
    else if (Array.isArray(m?.content)) {
      for (const part of m.content) if (typeof part?.text === "string") n += part.text.length;
    }
    if (Array.isArray(m?.tool_calls)) n += JSON.stringify(m.tool_calls).length;
  }
  if (Array.isArray(body?.tools)) n += JSON.stringify(body.tools).length;
  if (Array.isArray(body?.functions)) n += JSON.stringify(body.functions).length;
  return n;
}

export async function POST(req: NextRequest) {
  const togetherKey = process.env.TOGETHER_API_KEY || "";
  if (togetherKey.length <= 20) {
    return NextResponse.json(errorBody("LLM proxy is not configured", "server_error"), { status: 500 });
  }

  // 1) Authenticate: short-lived per-task token only — session cookies and the
  //    real provider key are not accepted here.
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const creds = token ? await verifyCoderToken(token) : null;
  if (!creds) {
    return NextResponse.json(errorBody("Invalid or expired coder token", "authentication_error"), { status: 401 });
  }

  // 2) The bound task must be a live coding task owned by the token's user.
  const task = await prisma.task.findUnique({ where: { id: creds.taskId } }).catch(() => null);
  if (!task || String((task as any).userId) !== creds.userId || String((task as any).workKind) !== "coding") {
    return NextResponse.json(errorBody("Token does not match a coding task", "authorization_error"), { status: 403 });
  }
  if (TERMINAL_STATUSES.has(String((task as any).status))) {
    return NextResponse.json(errorBody("Task is finished — token no longer usable", "authorization_error"), { status: 403 });
  }

  // 3) Validate and normalize the request body.
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(errorBody("Invalid JSON body"), { status: 400 });
  }
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    return NextResponse.json(errorBody("messages array is required"), { status: 400 });
  }
  if (body.model !== undefined && body.model !== MODELS.code) {
    return NextResponse.json(errorBody(`Model not allowed through this proxy: ${String(body.model)}`), { status: 403 });
  }

  const estPromptTokens = estimateTokens(promptChars(body));
  const requestedMax = Number(body.max_tokens ?? body.max_completion_tokens ?? 0);
  const maxTokens = Math.min(requestedMax > 0 ? requestedMax : CODER_MAX_COMPLETION_TOKENS, CODER_MAX_COMPLETION_TOKENS);
  const stream = Boolean(body.stream);

  // 4) Quota enforcement: cumulative per-task budget (platform ceiling
  //    tightened by the user's per-task dollar cap) + the user's monthly Work
  //    quota. The pessimistic worst case of THIS call (estimated prompt +
  //    clamped completion) must fit in the remaining task budget, so no single
  //    call can overrun the allowance.
  const quotaRow = await prisma.workQuota.findUnique({ where: { userId: creds.userId } }).catch(() => null);
  const taskCap = effectiveTaskTokenCap(Number((quotaRow as any)?.perTaskCap) || undefined);
  const taskUsed = await coderTokensUsed(creds.taskId, creds.userId).catch(() => 0);
  const worstCaseTokens = estPromptTokens + maxTokens;
  if (taskUsed + worstCaseTokens > taskCap) {
    return NextResponse.json(
      errorBody(`Task token budget exhausted (cap ${taskCap} tokens, used ${taskUsed})`, "insufficient_quota"),
      { status: 429 },
    );
  }
  const worstCaseCost = costForTokens(worstCaseTokens);
  const afford = await canAffordWork(creds.userId, worstCaseCost).catch((): { ok: boolean; reason?: string } => ({ ok: true }));
  if (!afford.ok) {
    return NextResponse.json(errorBody(`Monthly work quota exceeded: ${afford.reason || "cap reached"}`, "insufficient_quota"), { status: 429 });
  }

  const upstreamBody: Record<string, unknown> = { ...body, model: MODELS.code, max_tokens: maxTokens, n: 1 };
  delete upstreamBody.max_completion_tokens;

  const upstream = await fetch(TOGETHER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${togetherKey}`,
      "Content-Type": "application/json",
      // Together's edge rejects non-browser user agents with error 1010
      "User-Agent": "woibot/1.0 (+https://woibot.com)",
    },
    body: JSON.stringify(upstreamBody),
    signal: AbortSignal.timeout(280000),
  }).catch(() => null);

  if (!upstream) {
    return NextResponse.json(errorBody("Upstream provider unreachable", "server_error"), { status: 502 });
  }
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    return new NextResponse(detail || JSON.stringify(errorBody(`upstream_${upstream.status}`, "server_error")), {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") || "application/json" },
    });
  }

  // 5a) Non-streaming: exact usage from the provider response, metered before replying.
  if (!stream) {
    const data: any = await upstream.json().catch(() => null);
    if (!data) return NextResponse.json(errorBody("Upstream returned invalid JSON", "server_error"), { status: 502 });
    const usage = data?.usage || {};
    let completionChars = 0;
    for (const c of data?.choices || []) {
      if (typeof c?.message?.content === "string") completionChars += c.message.content.length;
      if (typeof c?.message?.reasoning_content === "string") completionChars += c.message.reasoning_content.length;
    }
    const promptTokens = Number(usage.prompt_tokens) || estPromptTokens;
    const completionTokens = Number(usage.completion_tokens) || estimateTokens(completionChars);
    await recordCoderUsage(creds.userId, creds.taskId, {
      promptTokens,
      completionTokens,
      model: MODELS.code,
      estimated: !usage.prompt_tokens,
    }).catch(() => undefined);
    return NextResponse.json(data);
  }

  // 5b) Streaming: pass the SSE stream through untouched while counting the
  //     completion text (and catching a usage chunk when the provider sends
  //     one). Usage is metered exactly once — on normal close, on client
  //     disconnect, and on upstream error — so interrupted streams cannot
  //     escape quota accounting. The stream is pumped manually because a
  //     TransformStream flush never runs when the client cancels.
  if (!upstream.body) {
    return NextResponse.json(errorBody("Upstream returned no body", "server_error"), { status: 502 });
  }
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = "";
  let completionChars = 0;
  let streamUsage: any = null;
  let metered = false;

  const scanLine = (line: string) => {
    line = line.trim();
    if (!line.startsWith("data:") || line === "data: [DONE]") return;
    try {
      const j = JSON.parse(line.slice(5).trim());
      if (j?.usage) streamUsage = j.usage;
      for (const c of j?.choices || []) {
        const d = c?.delta;
        if (typeof d?.content === "string") completionChars += d.content.length;
        if (typeof d?.reasoning_content === "string") completionChars += d.reasoning_content.length;
        if (Array.isArray(d?.tool_calls)) completionChars += JSON.stringify(d.tool_calls).length;
      }
    } catch {
      /* metering must never corrupt the stream */
    }
  };
  const meterOnce = () => {
    if (metered) return;
    metered = true;
    const promptTokens = Number(streamUsage?.prompt_tokens) || estPromptTokens;
    const completionTokens = Number(streamUsage?.completion_tokens) || estimateTokens(completionChars);
    recordCoderUsage(creds.userId, creds.taskId, {
      promptTokens,
      completionTokens,
      model: MODELS.code,
      estimated: !streamUsage,
    }).catch(() => undefined);
  };

  const out = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          sseBuffer += decoder.decode();
          if (sseBuffer.trim()) scanLine(sseBuffer);
          controller.close();
          meterOnce();
          return;
        }
        sseBuffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = sseBuffer.indexOf("\n")) >= 0) {
          scanLine(sseBuffer.slice(0, idx));
          sseBuffer = sseBuffer.slice(idx + 1);
        }
        controller.enqueue(value);
      } catch (e) {
        meterOnce();
        controller.error(e);
      }
    },
    async cancel() {
      meterOnce();
      await reader.cancel().catch(() => undefined);
    },
  });

  return new NextResponse(out as any, {
    status: 200,
    headers: {
      "content-type": upstream.headers.get("content-type") || "text/event-stream",
      "cache-control": "no-store",
    },
  });
}
