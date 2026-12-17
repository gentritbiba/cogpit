export const MAX_FEEDBACK_BYTES = 16 * 1024

export interface Feedback {
  message: string
  email?: string
  system?: string
}

export function parseFeedback(body: unknown): Feedback | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  if (Object.keys(body).some(key => !["message", "email", "system"].includes(key))) return null
  const { message, email, system } = body as Partial<Feedback>
  if (typeof message !== "string" || !message.trim() || message.length > 4000) return null
  if (email !== undefined && (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return null
  if (system !== undefined && (typeof system !== "string" || !/^Cogpit [\w.+-]{1,48} · [\w.-]{1,20} [\d.]{1,20} [\w-]{1,16}$/.test(system))) return null
  return { message: message.trim(), email, system }
}
