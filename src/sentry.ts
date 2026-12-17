import type { StackParser } from "@sentry/core";

/** Neither runtime lets the SDK infer private data from the host, request or dependency calls. */
export const sentryPrivacy = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
};

/** Normalize debug ID registration and exception frames to the same content-free bundle coordinates. */
export function bundleParser(parser: StackParser): StackParser {
  return (stack) =>
    parser(stack).flatMap(({ filename, lineno, colno }) => {
      if (!filename || !lineno || !colno) return [];
      const file = filename.match(/(?:^|\/)(index-[\w-]{8}\.js|server\.js|mcp-worker\.js)$/)?.[1];

      return file ? [{ filename: file, lineno, colno, in_app: true }] : [];
    });
}

/** Never send a raw stack, function, URL or exception text. */
export function codeLocations(parser: StackParser, error?: Error) {
  try {
    return parser(error?.stack ?? "");
  } catch {
    // An Error can have a throwing stack getter. The classified issue is still useful.
    return [];
  }
}
