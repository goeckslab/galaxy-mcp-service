import { expect, it } from "vitest";

import { browserMark, markBrowser, type Context } from "../../apps/broker/src/http.js";

it("marks a browser over HTTPS under a name that other hosts of the domain cannot set", () => {
  const jar = new Map<string, string>();
  const context = (secure: boolean) =>
    ({
      secure,
      cookies: {
        get: (name: string) => jar.get(name),
        set: (name: string, value: string, options: object) => {
          expect(options).toMatchObject({ secure, httpOnly: true, sameSite: "lax" });
          // The prefix requires a cookie without a domain, on the default path.
          expect(options).not.toHaveProperty("domain");
          expect(options).not.toHaveProperty("path");
          jar.set(name, value);
        },
      },
    }) as unknown as Context;

  jar.set("galaxy_sign_in", "planted");
  const mark = markBrowser(context(true));
  expect(mark).not.toBe("planted");
  expect(browserMark(context(true))).toBe(mark);
  expect([...jar.keys()]).toEqual(["galaxy_sign_in", "__Host-galaxy_sign_in"]);
  expect(markBrowser(context(true))).toBe(mark);
  // Plain HTTP, on loopback only, cannot use the prefix.
  expect(browserMark(context(false))).toBe("planted");
});
