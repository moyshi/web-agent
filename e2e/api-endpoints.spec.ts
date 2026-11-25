import { test, expect } from "@playwright/test";

test.describe("Web Agent - API Endpoints", () => {
  test("GET /api/health returns ok status and protocol information", async ({ request }) => {
    const res = await request.get("/api/health");
    expect(res.status()).toBe(200);

    const body = await res.json();
    expect(body).toHaveProperty("status", "ok");
    expect(body).toHaveProperty("protocolVersion");
    expect(body).toHaveProperty("securityProfile");
  });

  test("GET /api/sessions returns active sessions array", async ({ request }) => {
    const res = await request.get("/api/sessions");
    expect(res.status()).toBe(200);

    const body = await res.json();
    expect(body).toHaveProperty("sessions");
    expect(Array.isArray(body.sessions)).toBe(true);
  });

  test("POST /api/canvas/submit accepts canvas action payloads", async ({ request }) => {
    const res = await request.post("/api/canvas/submit", {
      data: {
        sessionId: "sess-playwright-api-test",
        action: "ping_test",
      },
    });

    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty("status", "accepted");
  });
});
