/**
 * Admin alerts (ADMIN-SETUP §5: watchdog, runner-version and health alerts).
 * A Slack-compatible incoming webhook (`{"text": ...}`) when ALERT_WEBHOOK_URL
 * is set. Alert text is built from fixed strings and broker-side values
 * only (machine ids, versions, problem lists): never tokens or request bodies.
 *
 * `send` reports whether the alert was delivered. A failure must not break
 * the caller, but it must not vanish either: the broker records it in the
 * audit log and shows it on GET /health (app.ts).
 */

import type { Fetch } from "./github.ts";

export type AlertResult = "sent" | "not-configured" | "failed";

export interface Alerter { send(text: string): Promise<AlertResult> }

export class WebhookAlerter implements Alerter {
  private readonly url: string | undefined;
  private readonly fetchFn: Fetch;
  constructor(url: string | undefined, fetchFn: Fetch) {
    this.url = url && /^https:\/\/[^\s]+$/.test(url) ? url : undefined;
    this.fetchFn = fetchFn;
  }
  async send(text: string): Promise<AlertResult> {
    if (!this.url) return "not-configured";
    try {
      const r = await this.fetchFn(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `[sd-runner-rack] ${text}`.slice(0, 3000) }),
        redirect: "manual", // never follow; a 3xx counts as a failed delivery
      });
      return r.status >= 200 && r.status < 300 ? "sent" : "failed";
    } catch {
      return "failed";
    }
  }
}

export class MemoryAlerter implements Alerter {
  readonly sent: string[] = [];
  fail = false;
  async send(text: string): Promise<AlertResult> {
    if (this.fail) return "failed";
    this.sent.push(text);
    return "sent";
  }
}
