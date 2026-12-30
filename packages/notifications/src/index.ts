import nodemailer from "nodemailer";

export interface AlertMessage { key: string; subject: string; text: string }

export class AlertNotifier {
  private readonly sentAt = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly transport;
  constructor(private readonly options: { host: string; port: number; secure: boolean; user?: string; password?: string; from: string; recipients: string[]; cooldownMs?: number }) {
    this.transport = nodemailer.createTransport({ host: options.host, port: options.port, secure: options.secure,
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
      ...(options.user ? { auth: { user: options.user, pass: options.password ?? "" } } : {}) });
  }
  async send(message: AlertMessage): Promise<boolean> {
    const now = Date.now();
    if (this.inFlight.has(message.key) || now - (this.sentAt.get(message.key) ?? 0) < (this.options.cooldownMs ?? 15 * 60_000)) return false;
    const sending = this.transport.sendMail({ from: this.options.from, to: this.options.recipients, subject: message.subject.slice(0, 160), text: message.text.slice(0, 4_000) })
      .then(() => { this.sentAt.set(message.key, Date.now()); })
      .finally(() => this.inFlight.delete(message.key));
    this.inFlight.set(message.key, sending);
    await sending;
    return true;
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.inFlight.values());
  }

  async verify(): Promise<boolean> {
    await this.transport.verify();
    return true;
  }
}
