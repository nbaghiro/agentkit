import { it, expect } from "vitest";
import { chromium } from "playwright";
import { demo, playground } from "@agentkit/sdk/playground";

it("reviews an order in a browser, inspects the trace and isolates speakers", async () => {
    const { origin, server } = await playground(demo());
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage();
        page.setDefaultTimeout(6000);
        await page.goto(origin);
        await page.getByText("Ready for a request from Maya.").waitFor();
        await page.getByRole("button", { name: "Send" }).click();
        await page.getByText("Approve post?").waitFor();
        await page.getByRole("button", { name: "Approve" }).click();
        await page.locator("#chat").getByText("Order 42 has shipped. Update posted.").waitFor();
        const prompt = page.locator("summary").filter({ hasText: "prompt" }).first();
        await prompt.click();
        expect(await page.locator("details[open]").innerText()).toContain("Check the order");
        await prompt.click();
        await page.locator("summary").last().click();
        expect(await page.locator("details[open]").innerText()).toContain("\"status\": \"done\"");
        await page.locator("#speaker").selectOption("Lee");
        await page.getByText("Ready for a request from Lee.").waitFor();
        expect(await page.locator("#chat").innerText()).not.toContain("posted");
        await page.getByRole("button", { name: "Send" }).click();
        await page.getByRole("button", { name: "Decline" }).click();
        await page.locator("#chat").getByText("Update declined. Nothing was posted.").waitFor();
        expect(
            (await fetch(origin + "/state", { headers: { origin: "https://untrusted.example" } }))
                .status,
        ).toBe(403);
    } finally {
        await browser.close();
        server.close();
    }
});
