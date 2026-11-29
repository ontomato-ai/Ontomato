import { describe, expect, it, vi } from "vitest";

describe("web vitest happy-dom environment setup", () => {
  it("keeps standard DOM Element.prototype.toString() instead of happy-dom outerHTML serialization", () => {
    const host = document.createElement("div");
    host.innerHTML = "<span>child</span>";
    expect(host.toString()).toBe("[object HTMLDivElement]");
    expect(host.toString()).not.toContain("<span>");
  });

  it("preserves standard HTMLAnchorElement.prototype.toString() returning href", () => {
    const link = document.createElement("a");
    link.href = "https://example.com/schedules";
    expect(link.toString()).toBe("https://example.com/schedules");
  });

  it("extends default vi.waitFor timeout past Vitest's 1s built-in default while preserving explicit overrides", async () => {
    const objectStart = Date.now();
    await expect(
      vi.waitFor(() => {
        if (Date.now() - objectStart < 1000) {
          throw new Error("explicit object timeout");
        }
        return "late";
      }, { timeout: 50, interval: 10 }),
    ).rejects.toThrow("explicit object timeout");

    const numericStart = Date.now();
    await expect(
      vi.waitFor(() => {
        if (Date.now() - numericStart < 1000) {
          throw new Error("explicit numeric timeout");
        }
        return "late";
      }, 50),
    ).rejects.toThrow("explicit numeric timeout");

    const defaultStart = Date.now();
    const resolved = await vi.waitFor(() => {
      if (Date.now() - defaultStart < 1100) {
        throw new Error("not ready yet");
      }
      return "ready";
    });
    expect(resolved).toBe("ready");
  });
});
