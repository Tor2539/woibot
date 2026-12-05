/**
 * Credentials and quota accounting for the in-container coding agent.
 *
 * Trust boundary: the platform's Together API key must NEVER enter a user's
 * Cloud Computer — the user owns that container and can read any process
 * environment inside it (POST /api/computer action=exec). The coding agent
 * therefore receives only:
 *   1. a short-lived per-task JWT (this module), and
 *   2. the base URL of the server-side LLM proxy
 *      (/api/llm-proxy/chat/completions), which verifies the token, enforces
 *      per-task and per-user quotas, and attaches the real provider key
 *      server-side.
 */
import { SignJWT, jwtVerify } from "jose";
import { prisma } from "./db";
import { authSecret } from "./session";
import { recordUsage, UsageInsertError, WORK_RATES } from "./billing";

/** Token lifetime: the in-container agent loop is capped at 12 minutes, plus margin. */
const TOKEN_TTL_SECONDS = Math.max(600, Number(process.env.CODER_TOKEN_TTL_SECONDS || 1500));

/** Hard per-task token budget — bounds what one extracted token can spend. */
export const CODER_TASK_TOKEN_CAP = Math.max(10_000, Number(process.env.CODER_TASK_TOKEN_CAP || 400_000));

/** Ceiling on completion tokens for a single proxied call. */
export const CODER_MAX_COMPLETION_TOKENS = Math.max(1024, Number(process.env.CODER_MAX_COMPLETION_TOKENS || 8192));

/** Public origin the in-container agent uses to reach this server. */
export function coderProxyBaseUrl(): string {
  return (process.env.WOIBOT_PUBLIC_ORIGIN || "https://woibot.com").replace(/\/+$/, "");
}

export async function mintCoderToken(userId: string, taskId: string): Promise<string> {
  return new SignJWT({ scope: "coder-llm", task: taskId })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${TOKEN_TTL_SECONDS}s`)
    .sign(authSecret());
}

export async function verifyCoderToken(token: string): Promise<{ userId: string; taskId: string } | null> {
  try {
    const { payload } = await jwtVerify(token, authSecret());
    if (payload.scope !== "coder-llm" || typeof payload.task !== "string" || !payload.sub) return null;
    return { userId: payload.sub, taskId: payload.task };
  } catch {
    return null;
  }
}

/** Rough token estimate from text length — used only when the provider does not report usage. */
export function estimateTokens(textLength: number): number {
  return Math.ceil(textLength / 3);
}

export function costForTokens(tokens: number): number {
  return Math.round((tokens / 1000) * WORK_RATES.coding.rate * 100) / 100;
}

/** Tokens already consumed by proxied calls for this task.
 *  Only rows this proxy wrote count: the generic /api/usage endpoint accepts
 *  arbitrary taskIds, so foreign or self-written rows must never influence
 *  the budget. The userId cross-check makes forged rows inert because an
 *  attacker can only write rows carrying their OWN userId. */
export async function coderTokensUsed(taskId: string, userId: string): Promise<number> {
  const events = await prisma.usageEvent.findMany({
    where: { taskId, userId, kind: "coding", product: "work" },
  });
  let sum = 0;
  for (const e of events as any[]) {
    let meta: any = e?.meta;
    if (typeof meta === "string") {
      try {
        meta = JSON.parse(meta);
      } catch {
        continue;
      }
    }
    if (meta?.source !== "coder-llm-proxy") continue;
    const n = Number(e?.tokens);
    if (Number.isFinite(n) && n > 0) sum += n;
  }
  return sum;
}

/** Per-task budget in tokens: the platform ceiling, tightened by the user's
 *  per-task dollar cap converted at the metered coding rate. */
export function effectiveTaskTokenCap(perTaskCapUsd?: number): number {
  if (!perTaskCapUsd || !Number.isFinite(perTaskCapUsd) || perTaskCapUsd <= 0) return CODER_TASK_TOKEN_CAP;
  const fromDollars = Math.floor((perTaskCapUsd / WORK_RATES.coding.rate) * 1000);
  return Math.max(1, Math.min(CODER_TASK_TOKEN_CAP, fromDollars));
}

/** Meter one proxied call into the Work ledger (also increments the user's monthly quota use). */
export async function recordCoderUsage(
  userId: string,
  taskId: string,
  usage: { promptTokens: number; completionTokens: number; model: string; estimated: boolean },
): Promise<void> {
  const total = Math.max(0, Math.round(usage.promptTokens + usage.completionTokens));
  if (!total) return;
  const data = {
    product: "work" as const,
    kind: "coding",
    taskId,
    tokens: total,
    inputTokens: Math.max(0, Math.round(usage.promptTokens)),
    outputTokens: Math.max(0, Math.round(usage.completionTokens)),
    cost: costForTokens(total),
    meta: { source: "coder-llm-proxy", model: usage.model, estimated: usage.estimated },
  };
  try {
    // refundOnInsertError: false — the completion is already delivered, so a
    // metering insert failure must keep the debit (err toward charging).
    await recordUsage(userId, data, { refundOnInsertError: false });
  } catch (e) {
    if (!(e instanceof UsageInsertError)) return; // debit never committed — nothing to recover
    // The debit is retained; retry the LEDGER INSERT once (never the debit —
    // a retried increment could double-charge) so the per-task token budget
    // still counts these tokens. Worst case of the retry is a duplicated
    // ledger row, which only tightens the budget.
    await prisma.usageEvent.create({
      data: {
        userId,
        product: data.product,
        kind: data.kind,
        taskId,
        tokens: data.tokens,
        inputTokens: data.inputTokens,
        outputTokens: data.outputTokens,
        gpuSeconds: 0,
        buildMinutes: 0,
        storageMb: 0,
        cost: data.cost,
        meta: JSON.stringify(data.meta),
      },
    }).catch(() => {});
  }
}
