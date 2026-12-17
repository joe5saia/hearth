import { parseEnvelope, type EnvelopeItem } from "@sentry/core";

/** Decode the actual SDK wire format intercepted by Miniflare; never send test data to Sentry. */
export function sentrySink() {
  const items: EnvelopeItem[] = [];

  return {
    receive(body: string) {
      items.push(...parseEnvelope(body)[1]);
    },
    payloads(type: EnvelopeItem[0]["type"]) {
      return items.flatMap(([header, payload]) => (header.type === type ? [payload] : []));
    },
  };
}
