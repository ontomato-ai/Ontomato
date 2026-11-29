import { describe, expect, it } from "vitest";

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
});
