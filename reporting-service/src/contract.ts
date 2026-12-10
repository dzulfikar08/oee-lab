// The only thing this service shares with the machines: the contract folder.
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { join } from "node:path";

export const CONTRACT_DIR = process.env.CONTRACT_DIR ?? join(import.meta.dir, "../../contract");

const ajv = new Ajv2020({ allErrors: false, strict: true });
addFormats(ajv);
const load = (f: string) => Bun.file(join(CONTRACT_DIR, "schemas", f)).json();
const validators = {
  state: ajv.compile(await load("lamp-state.v1.json")),
  count: ajv.compile(await load("part-count.v1.json")),
};

export type LampState = { schema: "oee.lamp-state/1"; machine: string; seq: number; ts: string; color: string; product?: string };
export type PartCount = { schema: "oee.part-count/1"; machine: string; seq: number; ts: string; product: string; window_s: number; good: number; reject: number };

export type Parsed =
  | { ok: true; kind: "state"; msg: LampState }
  | { ok: true; kind: "count"; msg: PartCount }
  | { ok: false; reason: string; detail: string };

// NATS subject as converted from the MQTT topic oee/v1/{site}/{area}/{line}/{machine}/{kind}
const SUBJECT = /^oee\.v1\.([a-z0-9-]+)\.([a-z0-9-]+)\.([a-z0-9-]+)\.([A-Z]{2,4}-[0-9]{3})\.(state|count)$/;
const MAX_FUTURE_MS = 5 * 60_000;

export function parseMessage(subject: string, data: Uint8Array, now = Date.now()): Parsed {
  const m = SUBJECT.exec(subject);
  if (!m) return { ok: false, reason: "bad_subject", detail: subject };
  const kind = m[5] as "state" | "count";
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(data));
  } catch {
    return { ok: false, reason: "bad_json", detail: "payload is not JSON" };
  }
  const v = validators[kind];
  if (!v(body)) {
    const e = v.errors?.[0];
    return { ok: false, reason: "schema", detail: `${e?.instancePath || "/"} ${e?.message}` };
  }
  const msg = body as { machine: string; ts: string };
  if (msg.machine !== m[4]) return { ok: false, reason: "topic_mismatch", detail: `topic ${m[4]}, payload ${msg.machine}` };
  if (Date.parse(msg.ts) > now + MAX_FUTURE_MS) return { ok: false, reason: "future_ts", detail: msg.ts };
  return kind === "state" ? { ok: true, kind, msg: body as LampState } : { ok: true, kind, msg: body as PartCount };
}
