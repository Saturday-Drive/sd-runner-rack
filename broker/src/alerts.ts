/**
 * Admin alerts (ADMIN-SETUP §5: watchdog, runner-version and health alerts).
 * A Slack-compatible incoming webhook (`{"text": ...}`) when ALERT_WEBHOOK_URL
 * is set. Alert text is built from fixed strings and broker-side values
 * only (machine ids, versions, problem lists): never tokens or request bodies.
 * Delivery failures never break the caller: the audit log is the record.
 */

import type { Fetch } from "./github.ts";

export interface Alerter { send(text: string): Promise<void> }

export class WebhookAlerter implements Alerter {
  private readonly url: string | undefined;
  private readonly fetchFn: Fetch;
  constructor(url: string | undefined, fetchFn: Fetch) {
    this.url = url && /^https:\/\/[^\s]+$/.test(url) ? url : undefined;
    this.fetchFn = fetchFn;
  }
  async send(text: string): Promise<void> {
    if (!this.url) return;
    try {
      await this.fetchFn(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `[sd-runner-rack] ${text}`.slice(0, 3000) }),
        redirect: "error",
      });
    } catch {
      // Swallowed on purpose; see the module comment.
    }
  }
}

export class MemoryAlerter implements Alerter {
  readonly sent: string[] = [];
  async send(text: string): Promise<void> { this.sent.push(text); }
}
