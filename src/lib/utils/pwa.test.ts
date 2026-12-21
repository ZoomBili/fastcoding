import { describe, expect, it } from "vitest";
import { isIosUserAgent } from "./pwa.svelte";

describe("isIosUserAgent", () => {
  it("detects iPhone and iPad browsers", () => {
    expect(
      isIosUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
        "iPhone",
        5,
      ),
    ).toBe(true);
    expect(
      isIosUserAgent(
        "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
        "iPad",
        5,
      ),
    ).toBe(true);
  });

  it("treats iPadOS desktop-mode (Mac UA + touch) as iOS", () => {
    expect(
      isIosUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
        "MacIntel",
        5,
      ),
    ).toBe(true);
    // A real Mac has no touch points.
    expect(
      isIosUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
        "MacIntel",
        0,
      ),
    ).toBe(false);
  });

  it("does not flag Android or desktop browsers", () => {
    expect(
      isIosUserAgent(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36",
        "Linux armv8l",
        5,
      ),
    ).toBe(false);
    expect(
      isIosUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
        "Win32",
        0,
      ),
    ).toBe(false);
  });
});
