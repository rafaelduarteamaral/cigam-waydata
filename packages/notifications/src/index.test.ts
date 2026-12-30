import { expect, it, vi } from "vitest";
import { AlertNotifier } from "./index";

const sendMail = vi.hoisted(() => vi.fn());
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail }) } }));

it("agrupa alertas concorrentes, preserva o intervalo de envio e aguarda os pendentes ao encerrar", async () => {
  const notifier = new AlertNotifier({ host: "smtp.test", port: 587, secure: false, from: "a@test", recipients: ["b@test"] });
  const message = { key: "AUTH", text: "Alerta", subject: "Erro de acesso" };
  let finish!: () => void;
  sendMail.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  const first = notifier.send(message);
  const flushed = vi.fn();
  const draining = notifier.flush().then(flushed);
  await expect(notifier.send(message)).resolves.toBe(false);
  expect(flushed).not.toHaveBeenCalled();
  finish();
  await draining;
  await expect(first).resolves.toBe(true);
  await expect(notifier.send(message)).resolves.toBe(false);
  expect(sendMail).toHaveBeenCalledOnce();
});
