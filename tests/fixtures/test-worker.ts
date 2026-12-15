import { Miniflare, Response } from "miniflare";

/** A request body for `JSON.stringify`, which omits `undefined` members such as unset optional domain fields. */
export type JsonBody =
  | string
  | number
  | boolean
  | null
  | readonly JsonBody[]
  | { readonly [key: string]: JsonBody | undefined };

/** Copies a finite HTTP fixture body and its status/headers; streaming and WebSocket tests must use the original. */
export async function bufferResponse(response: Response) {
  return new Response(response.body === null ? null : await response.arrayBuffer(), response);
}

/** Finite HTTP fixtures only: consume Miniflare's borrowed body before another dispatch or GC. */
export class TestWorker extends Miniflare {
  constructor(options: ConstructorParameters<typeof Miniflare>[0]) {
    super(options);
    const dispatch = this.dispatchFetch;
    this.dispatchFetch = (input, init) => dispatch(input, init).then(bufferResponse);
  }
}
