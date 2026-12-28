import { it, expect } from "vitest";
import { openPage } from "../support/browser.ts";
import { demo, playground } from "@agentkit/sdk/playground";

it("reviews an order in a browser, inspects the trace and isolates speakers", async () => {
    const { runtime, agent } = demo();
    const { origin, server } = await playground({ runtime, agent });
    try {
        const page = await openPage();
        await page.goto(origin);
        await page.getByText("Ready for a request from Maya.").waitFor();
        const message = page.getByRole("textbox", { name: "Message" });
        await message.fill("Check order 108 for Maya");
        await message.press("Enter");
        await page.getByText("Approve post?").waitFor();
        await page.reload();
        await page.getByText("Approve post?").waitFor();
        expect(await page.locator("#waits").innerText()).toContain("108");
        await page.getByRole("button", { name: "Approve" }).click();
        await page.locator("#chat").getByText("Order 108 has shipped. Update posted.").waitFor();
        const prompt = page.locator("summary").filter({ hasText: "prompt" }).first();
        await prompt.click();
        expect(await page.locator("details[open]").innerText()).toContain("Check the order");
        await prompt.click();
        await page.locator("summary").last().click();
        expect(await page.locator("details[open]").innerText()).toContain("\"status\": \"done\"");
        const runs = page.getByRole("combobox", { name: "Run" });
        const earlier = await runs.inputValue();
        await message.fill("Post order 902");
        await page.getByRole("button", { name: "Send" }).click();
        await page.getByRole("button", { name: "Decline" }).click();
        await page.locator("#chat").getByText("Update declined. Nothing was posted.").waitFor();
        await expect.poll(() => runs.inputValue()).not.toBe(earlier);
        await runs.selectOption(earlier);
        await page.locator("summary").last().click();
        expect(await page.locator("details[open]").innerText()).toContain("Order 108");
        await message.fill("Unsent notes about Maya's order");
        await page.locator("#speaker").selectOption("Lee");
        await page.getByText("Ready for a request from Lee.").waitFor();
        expect(await page.locator("#chat").innerText()).not.toContain("posted");
        expect(await page.locator("#trace").innerText()).not.toContain("108");
        expect(await runs.inputValue()).toBe("");
        expect(await message.inputValue()).toBe("Check order 42 and post an update");
        await page.getByRole("button", { name: "Send" }).click();
        await page.getByRole("button", { name: "Decline" }).click();
        await page.locator("#chat").getByText("Update declined. Nothing was posted.").waitFor();
        expect(
            (await fetch(origin + "/state", { headers: { origin: "https://untrusted.example" } }))
                .status,
        ).toBe(403);
    } finally {
        server.close();
        await runtime.close();
    }
});
