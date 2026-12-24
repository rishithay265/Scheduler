import { httpRequest, type FetchLike } from "./platforms/errors";

export type Email = { to: string; subject: string; text: string };

export type EmailConfig = { apiKey: string; from: string };

export function emailConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EmailConfig | null {
  if (!env.RESEND_API_KEY || !env.ALERT_FROM_EMAIL) return null;
  return { apiKey: env.RESEND_API_KEY, from: env.ALERT_FROM_EMAIL };
}

/** Sends one plain-text email through Resend. Throws on any failure. */
export async function sendEmail(config: EmailConfig, email: Email, fetchImpl: FetchLike = fetch): Promise<void> {
  const res = await httpRequest(fetchImpl, "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: config.from, to: [email.to], subject: email.subject, text: email.text }),
    timeoutMs: 15_000,
  });
  if (res.status < 200 || res.status >= 300) {
    const detail = (res.json as { message?: string } | null)?.message ?? res.text.slice(0, 200);
    throw new Error(`Email provider returned ${res.status}: ${detail}`);
  }
}
