import { describe, expect, it } from "vitest";
import { REDACTED, createLogger, redact } from "../src/index.js";

describe("redact", () => {
  it("redacts secret-looking keys recursively", () => {
    const out = redact({
      deviceId: "d1",
      credential: "plain-secret-value",
      nested: { authorization: "Bearer abc.def.ghi", token: "t", harmless: 7 },
      list: [{ password: "hunter2" }],
    }) as Record<string, any>;
    expect(out.deviceId).toBe("d1");
    expect(out.credential).toBe(REDACTED);
    expect(out.nested.authorization).toBe(REDACTED);
    expect(out.nested.token).toBe(REDACTED);
    expect(out.nested.harmless).toBe(7);
    expect(out.list[0].password).toBe(REDACTED);
  });

  it("redacts secret patterns inside ordinary strings", () => {
    const out = redact(
      "Authorization: Bearer abcDEF123_- and key sk-abcdefghijklmnop and ccp_abcdefghijklmnopqrstuvwx and ghp_abcdefghijklmnopqrstuvwxyz0123",
    ) as string;
    expect(out).not.toContain("abcDEF123");
    expect(out).not.toContain("sk-abcdefghijklmnop");
    expect(out).not.toContain("ccp_abcdefghijklmnopqrstuvwx");
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(out).toContain(REDACTED);
  });

  it("bounds depth, key counts, string lengths and handles cycles", () => {
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 20; i++) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }
    const out = JSON.stringify(redact(deep));
    expect(out).toContain("[max-depth]");

    const big: Record<string, number> = {};
    for (let i = 0; i < 200; i++) big[`k${i}`] = i;
    const bigOut = redact(big) as Record<string, unknown>;
    expect(bigOut.__truncated__).toBe(true);
    expect(Object.keys(bigOut).length).toBeLessThan(110);

    expect((redact("x".repeat(5000)) as string).length).toBeLessThan(2100);

    const cyclic: Record<string, unknown> = { name: "c" };
    cyclic.self = cyclic;
    expect((redact(cyclic) as Record<string, unknown>).self).toBe("[circular]");
  });

  it("never throws on unusual values", () => {
    const cyclic: any[] = [];
    cyclic.push(cyclic);
    expect(() => redact(cyclic)).not.toThrow();
    expect(redact(10n)).toBe("10");
    expect(redact(new Error("Bearer supersecrettoken"))).toMatchObject({ name: "Error" });
    expect(JSON.stringify(redact(new Error("Bearer supersecrettoken")))).not.toContain(
      "supersecrettoken",
    );
  });
});

describe("createLogger", () => {
  it("writes JSON lines, applies levels, bases and redaction", () => {
    const lines: string[] = [];
    const logger = createLogger({
      name: "test",
      level: "info",
      sink: (line) => lines.push(line),
      base: { component: "unit" },
      clock: () => new Date("2026-01-02T03:04:05.000Z"),
    });
    logger.debug("ignored");
    logger.info("hello", { credential: "should-not-leak", count: 2 });
    logger.child({ sessionId: "s1" }).warn("child", { apiKey: "k" });

    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!);
    expect(first).toMatchObject({
      ts: "2026-01-02T03:04:05.000Z",
      level: "info",
      logger: "test",
      message: "hello",
      component: "unit",
      credential: REDACTED,
      count: 2,
    });
    expect(lines[0]).not.toContain("should-not-leak");
    const second = JSON.parse(lines[1]!);
    expect(second.sessionId).toBe("s1");
    expect(second.apiKey).toBe(REDACTED);
    expect(second.component).toBe("unit");
  });

  it("does not crash when the sink throws", () => {
    const logger = createLogger({
      name: "test",
      sink: () => {
        throw new Error("sink down");
      },
    });
    expect(() => logger.error("still safe", { nested: { a: 1 } })).not.toThrow();
  });
});
