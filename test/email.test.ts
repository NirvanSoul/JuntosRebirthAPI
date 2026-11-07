import { describe, expect, it, vi } from "vitest";
import { sendPasswordResetOtp, sendSpaceInvitation } from "../src/services/email";
import { emailAssetsRoute } from "../src/routes/email-assets";

const config = {
  apiKey: "k",
  from: "Juntos <no-reply@example.com>",
  appUrl: "juntoss://",
  assetBaseUrl: "https://api.example.com/",
};

describe("email templates", () => {
  it("includes the hosted PNG logo and keeps a plain-text part", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true });
    await sendPasswordResetOtp(config, { to: "a@b.com", otp: "123456" }, send);
    const message = send.mock.calls[0]![1];
    expect(message.html).toContain('src="https://api.example.com/email/logo.png"');
    expect(message.html).toContain("<!DOCTYPE html>");
    expect(message.html).toContain("123456");
    expect(message.text).toContain("123456");
  });

  it("falls back to a text wordmark without an https asset base", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true });
    await sendPasswordResetOtp({ ...config, assetBaseUrl: undefined }, { to: "a@b.com", otp: "1" }, send);
    expect(send.mock.calls[0]![1].html).not.toContain("<img");
  });

  it("escapes the space name in invitation HTML", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true });
    await sendSpaceInvitation(config, { to: "a@b.com", token: "t", spaceName: "<b>Casa</b>" }, send);
    const message = send.mock.calls[0]![1];
    expect(message.html).toContain("&lt;b&gt;Casa&lt;/b&gt;");
    expect(message.html).not.toContain("<b>Casa</b>");
  });
});

describe("email assets route", () => {
  it("serves the logo as a cacheable PNG", async () => {
    const response = await emailAssetsRoute.request("/email/logo.png");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});
