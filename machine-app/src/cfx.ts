// IPC-CFX (IPC-2591) endpoints for the SMT machines: CFX envelopes as UTF-8 JSON in an AMQP 1.0
// Data section, with the message properties the CFX SDK sets (CFX/Transport/AmqpUtilities.cs).
// RabbitMQ 4 routes by the per-message "to" address: /exchanges/cfx/<handle>.<MessageName>.
import rhea, { type Connection, type Sender } from "rhea";

export type CfxSend = (handle: string, name: string, body: object, ts?: number) => void;

// SEMI E10 states as CFX ResourceState codes, for the simulator's lamp colours.
export const CFX_STATE = { GREEN: 1100, YELLOW: 2200, RED: 5300, BLUE: 4500, WHITE: 6000, OFF: 6100 } as const;

// TimeSpan as .NET writes it: [d.]hh:mm:ss.fffffff
export const timeSpan = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  const d = Math.floor(s / 86400),
    h = Math.floor((s % 86400) / 3600),
    m = Math.floor((s % 3600) / 60),
    sec = s % 60;
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${d ? `${d}.` : ""}${p2(h)}:${p2(m)}:${p2(Math.floor(sec))}.${String(Math.round((sec % 1) * 1e7)).padStart(7, "0")}`;
};
const iso = (t: number) => new Date(t).toISOString().replace("Z", "+00:00");

export async function connectCfx(url: string, site: string): Promise<{ send: CfxSend; sent: () => number; close: () => void }> {
  const u = new URL(url);
  const container = rhea.create_container({ id: `cfx-endpoints-${site}` });
  const conn: Connection = container.connect({
    host: u.hostname,
    port: Number(u.port || 5672),
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    reconnect: true,
    initial_reconnect_delay: 1000,
    max_reconnect_delay: 5000,
  });
  // null target: each message names its own destination in "to"
  const sender: Sender = conn.open_sender({ target: {} });
  await new Promise<void>((r) => sender.once("sendable", () => r()));
  conn.on("disconnected", (c: any) => console.error("cfx broker:", c.error?.message ?? "disconnected"));
  let n = 0;
  const send: CfxSend = (handle, name, body, ts = Date.now()) => {
    const env = {
      MessageName: name,
      Version: "2.0",
      TimeStamp: iso(ts),
      UniqueID: crypto.randomUUID(),
      Source: handle,
      Target: null,
      RequestID: null,
      MessageBody: { $type: `${name}, CFX`, ...body },
    };
    const key = `${handle}.${name}`;
    sender.send({
      to: `/exchanges/cfx/${encodeURIComponent(key)}`,
      subject: key,
      message_id: env.UniqueID,
      content_type: 'application/json; charset="utf-8"',
      creation_time: new Date(ts),
      reply_to: handle,
      durable: true,
      application_properties: { "cfx-topic": name.slice(0, name.lastIndexOf(".")), "cfx-message": name, "cfx-handle": handle },
      body: rhea.message.data_section(Buffer.from(JSON.stringify(env))),
    });
    n++;
  };
  return { send, sent: () => n, close: () => conn.close() };
}
